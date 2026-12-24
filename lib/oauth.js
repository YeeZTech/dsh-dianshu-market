/**
 * 典枢 SSO 授权码登录（Casdoor OAuth2 + PKCE）
 * Dianshu SSO sign-in via the OAuth2 authorization-code flow with PKCE.
 *
 * 背景 / Why this exists:
 * 典枢的单点登录是 Casdoor（sso.dianshudata.com，应用 admin/dianshu）。
 * 官方 CLI 走的就是授权码流程：浏览器打开 authorize 链接（state 指向
 * cliCallback 时页面直接展示「授权码」），CLI 拿码换 token。
 * 我们复现同一条链路，但用 PKCE 免掉 client_secret（插件不可能内置
 * 平台密钥）：
 *   1) 生成 code_verifier（随机 43 字符 base64url）
 *   2) authorize URL 追加 code_challenge=S256(verifier)
 *   3) 用户在窗口里正常登录 → 页面出现授权码（或回调 URL 带 ?code=）
 *   4) POST /api/login/oauth/access_token {code, code_verifier,...}
 *   5) 拿 access_token 交给上层验证绑定（能否过典枢 API 由 bind 决定）
 *
 * Dianshu SSO is Casdoor. The official CLI uses the auth-code flow; we
 * reproduce it with PKCE so no client_secret is needed (a plugin must
 * never embed a platform secret). The exchanged token still has to pass
 * the real API verification in the caller — if the backend rejects it,
 * the bind layer rolls back and the localStorage capture path remains.
 */

import { siteBase, activeEnv } from "./env.js";
import { createHash, randomBytes } from "node:crypto";

/**
 * SSO 端点全部按当前环境现读（2026-12-24 修复）：这些值原先写成模块级
 * 常量、只有生产一套，导致 env=test 时浏览器登录仍打生产 SSO、拿回生产
 * token（用户实测现象：「浏览器登录总是生产环境」）。生产/测试是两套
 * 独立 Casdoor（域名与 client_id 都不同），端点必须跟随 env。
 * All SSO endpoints now read the ACTIVE environment at call time: they
 * used to be production-only constants, so an env=test login still hit
 * the production SSO and minted a production token. Production and test
 * are two separate Casdoor apps (different hosts AND client ids).
 */

/** 当前环境的 Casdoor authorize 端点 / authorize endpoint for the active env. */
export function ssoAuthorizeUrl() {
  return `${activeEnv().sso}/login/oauth/authorize`;
}

/** 当前环境的 Casdoor token 端点（实测：JSON body 可解析，错误形状为 OAuth 标准）/ token endpoint. */
export function ssoTokenUrl() {
  return `${activeEnv().sso}/api/login/oauth/access_token`;
}

/** 当前环境的 SSO 应用 client_id（公开值，授权页可见）/ public client id for the active env. */
export function ssoClientId() {
  return activeEnv().ssoClientId;
}

/** 当前环境授权完成回跳地址（必须与 Casdoor 应用配置一致）/ redirect_uri. */
export function ssoRedirectUri() {
  return activeEnv().ssoAccountCallback;
}

/**
 * 当前环境的 CLI 回调地址（state 参数用）。
 * Casdoor 检测到 state 以 /cliCallback 结尾时不再 302 回跳，而是把授权码
 * 直接渲染在页面上——正适合无回跳端口的插件从页面读取（两环境同规则，
 * 生产实测有效；测试环境同域名模式）。
 * The cliCallback state makes Casdoor DISPLAY the code on the page
 * instead of redirecting — exactly what a port-less plugin can read.
 * @returns {string}
 */
export function ssoStateCli() {
  return `${siteBase()}/cliCallback`;
}

/** 页面授权码文案的正则（兼容中英文冒号）/ matches the on-page code, CN or EN colon. */
const CODE_TEXT_RE = /授权码\s*[:：]\s*([A-Za-z0-9_-]{16,64})/;

/**
 * 生成 PKCE code_verifier（RFC 7636：43–128 字符 base64url）。
 * Generate a PKCE code_verifier (43 chars, base64url).
 * @returns {string}
 */
export function randomVerifier() {
  return randomBytes(32).toString("base64url");
}

/**
 * S256: challenge = base64url(sha256(verifier))。
 * @param {string} verifier
 * @returns {string}
 */
export function challengeFor(verifier) {
  return createHash("sha256").update(verifier).digest("base64url");
}

/**
 * 拼出带 PKCE 挑战的 authorize URL。
 * Build the authorize URL carrying the S256 challenge.
 * @param {object} [opts]
 * @param {string} [opts.verifier] 省略则内部生成（连同 challenge 一起返回）/ auto-generated when omitted
 * @param {string} [opts.authorizeUrl] 覆盖端点（测试用）/ endpoint override
 * @param {string} [opts.clientId]
 * @param {string} [opts.redirectUri]
 * @param {string} [opts.state]
 * @returns {{url:string, verifier:string, challenge:string}}
 */
export function buildAuthorizeUrl(opts = {}) {
  const verifier = opts.verifier ?? randomVerifier();
  const challenge = challengeFor(verifier);
  const url = new URL(opts.authorizeUrl ?? ssoAuthorizeUrl());
  url.searchParams.set("client_id", opts.clientId ?? ssoClientId());
  url.searchParams.set("response_type", "code");
  url.searchParams.set("redirect_uri", opts.redirectUri ?? ssoRedirectUri());
  url.searchParams.set("scope", "read");
  url.searchParams.set("state", opts.state ?? ssoStateCli());
  url.searchParams.set("code_challenge", challenge);
  url.searchParams.set("code_challenge_method", "S256");
  return { url: url.toString(), verifier, challenge };
}

/**
 * 从回调 URL 或页面文本里提取授权码；取不到返回空串。
 * Extract the authorization code from a redirect URL or page text.
 * @param {{url?:string, text?:string}} src
 * @returns {string}
 */
export function extractCode(src) {
  if (src.url) {
    try {
      const code = new URL(src.url).searchParams.get("code");
      if (code && /^[A-Za-z0-9_-]{16,64}$/.test(code)) return code;
    } catch {
      /* 非法 URL 忽略 / ignore malformed */
    }
  }
  if (src.text) {
    const m = CODE_TEXT_RE.exec(src.text);
    if (m) return m[1];
  }
  return "";
}

/** 换 token 失败的统一错误形状 / normalized exchange error. */
export class OAuthExchangeError extends Error {
  /** @param {string} code @param {string} message */
  constructor(code, message) {
    super(message);
    this.name = "OAuthExchangeError";
    this.code = code;
  }
}

/**
 * 授权码 + verifier 换 access_token。
 * Exchange the code (with the verifier) for an access token.
 *
 * @param {object} opts
 * @param {string} opts.code 授权码 / authorization code
 * @param {string} opts.verifier PKCE verifier / code_verifier
 * @param {typeof globalThis.fetch} [opts.fetchImpl] 注入网络 / injectable fetch
 * @param {string} [opts.tokenUrl] 端点覆盖（测试用）/ endpoint override
 * @param {string} [opts.clientId]
 * @param {string} [opts.redirectUri]
 * @param {AbortSignal} [opts.signal]
 * @returns {Promise<string>} access_token
 */
export async function exchangeCode(opts) {
  const fetchImpl = opts.fetchImpl ?? globalThis.fetch;
  const res = await fetchImpl(opts.tokenUrl ?? ssoTokenUrl(), {
    method: "POST",
    signal: opts.signal,
    headers: {
      "Content-Type": "application/json",
      // Casdoor 对 Origin/Referer 不敏感，但保持与站点一致的口径。
      Origin: siteBase(),
      Referer: `${siteBase()}/`,
    },
    body: JSON.stringify({
      grant_type: "authorization_code",
      client_id: opts.clientId ?? ssoClientId(),
      code: opts.code,
      redirect_uri: opts.redirectUri ?? ssoRedirectUri(),
      code_verifier: opts.verifier,
    }),
  });
  let json;
  try {
    json = await res.json();
  } catch {
    throw new OAuthExchangeError("bad-response", `token 端点返回非 JSON（HTTP ${res.status}）`);
  }
  // Casdoor 错误形状：{error, error_description}；HTTP 状态恒 200，必须看 body。
  // Casdoor answers errors with HTTP 200 + {error,...} — trust the body only.
  if (json?.error) {
    throw new OAuthExchangeError(
      json.error,
      `授权码交换失败：${json.error_description ?? json.error}`,
    );
  }
  const token = typeof json?.access_token === "string" ? json.access_token.trim() : "";
  if (!token) throw new OAuthExchangeError("no-token", "token 响应里没有 access_token");
  return token;
}
