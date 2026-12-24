/**
 * dsh-dianshu-market — SSO 授权码（PKCE）模块单测
 * Unit tests for the Casdoor auth-code / PKCE helpers.
 *
 * 网络全部注入替身；真实端点形状按实测：Casdoor 错误也回 HTTP 200，
 * 必须看 body 的 error 字段。
 * All fetch is stubbed. Real endpoint shape (verified live): Casdoor
 * returns HTTP 200 even on errors — the body's `error` is the truth.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  randomVerifier,
  challengeFor,
  buildAuthorizeUrl,
  extractCode,
  exchangeCode,
  OAuthExchangeError,
  ssoAuthorizeUrl,
  ssoTokenUrl,
  ssoClientId,
  ssoRedirectUri,
  ssoStateCli,
} from "../lib/oauth.js";
import { setActiveEnv } from "../lib/env.js";

test("randomVerifier：43 字符 base64url，两次不同", () => {
  const v1 = randomVerifier();
  const v2 = randomVerifier();
  assert.match(v1, /^[A-Za-z0-9_-]{43}$/);
  assert.notEqual(v1, v2);
});

test("challengeFor：S256 = base64url(sha256(verifier))", () => {
  const v = "x".repeat(43);
  const expect = createHash("sha256").update(v).digest("base64url");
  assert.equal(challengeFor(v), expect);
  assert.doesNotMatch(challengeFor(v), /[=+/]/, "base64url 不带填充与特殊字符");
});

test("buildAuthorizeUrl：PKCE 参数齐全（生产环境默认）", () => {
  setActiveEnv("production");
  const { url, verifier, challenge } = buildAuthorizeUrl();
  const u = new URL(url);
  assert.equal(u.origin + u.pathname, "https://sso.dianshudata.com/login/oauth/authorize");
  assert.equal(u.searchParams.get("client_id"), ssoClientId());
  assert.equal(u.searchParams.get("response_type"), "code");
  assert.equal(u.searchParams.get("redirect_uri"), "https://account.dianshudata.com/callback/");
  assert.equal(u.searchParams.get("scope"), "read");
  assert.equal(u.searchParams.get("state"), "https://dianshudata.com/cliCallback");
  assert.equal(u.searchParams.get("code_challenge_method"), "S256");
  assert.equal(u.searchParams.get("code_challenge"), challenge);
  assert.equal(challenge, challengeFor(verifier));
});

test("buildAuthorizeUrl：env=test 时整套 SSO 端点跟随测试环境（登录不再打生产）", () => {
  setActiveEnv("test");
  try {
    assert.equal(ssoAuthorizeUrl(), "https://test-sso.dianshudata.com/login/oauth/authorize");
    assert.equal(ssoTokenUrl(), "https://test-sso.dianshudata.com/api/login/oauth/access_token");
    assert.equal(ssoClientId(), "2ca9e76c06266f8be002");
    assert.equal(ssoRedirectUri(), "https://test-account.dianshudata.com/callback/");
    assert.equal(ssoStateCli(), "https://test.dianshudata.com/cliCallback");
    const { url } = buildAuthorizeUrl();
    const u = new URL(url);
    assert.equal(u.origin, "https://test-sso.dianshudata.com");
    assert.equal(u.searchParams.get("client_id"), "2ca9e76c06266f8be002");
    assert.equal(u.searchParams.get("redirect_uri"), "https://test-account.dianshudata.com/callback/");
    assert.equal(u.searchParams.get("state"), "https://test.dianshudata.com/cliCallback");
  } finally {
    setActiveEnv("production");
  }
});

test("exchangeCode：默认端点与 Origin 跟随当前环境", async () => {
  setActiveEnv("test");
  try {
    const seen = [];
    await exchangeCode({
      code: "C1",
      verifier: "V1",
      fetchImpl: async (url, init) => {
        seen.push({ url, headers: init.headers });
        return { status: 200, json: async () => ({ access_token: "t" }) };
      },
    });
    assert.equal(seen[0].url, "https://test-sso.dianshudata.com/api/login/oauth/access_token");
    assert.equal(seen[0].headers.Origin, "https://test.dianshudata.com");
    assert.equal(seen[0].headers.Referer, "https://test.dianshudata.com/");
  } finally {
    setActiveEnv("production");
  }
});

test("buildAuthorizeUrl：可注入固定 verifier（测试确定性）", () => {
  const v = "a".repeat(43);
  const { verifier, challenge } = buildAuthorizeUrl({ verifier: v });
  assert.equal(verifier, v);
  assert.equal(challenge, challengeFor(v));
});

test("extractCode：回调 URL 里的 code", () => {
  const code = "a426714e0e70406ba55e0109834eafc1";
  assert.equal(extractCode({ url: `https://account.dianshudata.com/callback/?code=${code}&state=x` }), code);
});

test("extractCode：页面正文「授权码: …」，兼容中英文冒号与空白", () => {
  const code = "a426714e0e70406ba55e0109834eafc1";
  assert.equal(extractCode({ text: `输入授权码:  \n授权码：${code}\n` }), code);
  assert.equal(extractCode({ text: "授权码:short" }), "", "太短的码不认");
  assert.equal(extractCode({ text: "没有码" }), "");
});

test("extractCode：非法 URL 不炸", () => {
  assert.equal(extractCode({ url: "not a url" }), "");
  assert.equal(extractCode({}), "");
});

test("exchangeCode：成功取 access_token，请求体带 verifier", async () => {
  const seen = [];
  const token = await exchangeCode({
    code: "C1",
    verifier: "V1",
    tokenUrl: "https://sso.test/token",
    fetchImpl: async (url, init) => {
      seen.push({ url, body: JSON.parse(init.body) });
      return { status: 200, json: async () => ({ access_token: " at-1 ", token_type: "bearer" }) };
    },
  });
  assert.equal(token, "at-1", "应 trim");
  assert.equal(seen[0].url, "https://sso.test/token");
  assert.equal(seen[0].body.code, "C1");
  assert.equal(seen[0].body.code_verifier, "V1");
  assert.equal(seen[0].body.grant_type, "authorization_code");
});

test("exchangeCode：HTTP 200 的 error body 也要抛（Casdoor 实测形状）", async () => {
  await assert.rejects(
    exchangeCode({
      code: "C1",
      verifier: "V1",
      tokenUrl: "https://sso.test/token",
      fetchImpl: async () => ({
        status: 200,
        json: async () => ({ error: "invalid_grant", error_description: "code has been used" }),
      }),
    }),
    (err) =>
      err instanceof OAuthExchangeError &&
      err.code === "invalid_grant" &&
      /code has been used/.test(err.message),
  );
});

test("exchangeCode：无 access_token / 非 JSON 各自报错", async () => {
  await assert.rejects(
    exchangeCode({
      code: "C",
      verifier: "V",
      tokenUrl: "https://sso.test/t",
      fetchImpl: async () => ({ status: 200, json: async () => ({ token_type: "bearer" }) }),
    }),
    (err) => err.code === "no-token",
  );
  await assert.rejects(
    exchangeCode({
      code: "C",
      verifier: "V",
      tokenUrl: "https://sso.test/t",
      fetchImpl: async () => ({ status: 500, json: async () => { throw new Error("not json"); } }),
    }),
    (err) => err.code === "bad-response",
  );
});
