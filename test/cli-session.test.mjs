/**
 * CLI 登录态守卫测试 / cli-session guard unit tests.
 * Covers: whoami parsers (JSON + text + both CLIs), loose account match,
 * ensureCliLogin decision tree (healthy / expired / mismatch → re-login
 * kickoff; probe transport error rethrown).
 */
import test from "node:test";
import assert from "node:assert/strict";
import { parseDvWhoami, parseDianshuWhoami, accountMatches, ensureCliLogin, reloginGuidance } from "../lib/cli-session.js";

test("parseDvWhoami：文本形态 已过期", () => {
  const p = parseDvWhoami(`认证用户名: demo-user\n认证用户ID: 0123456789ABCDEF0123456789ABCDEF\n所属组织: dianshu\n登录时间: 2026-01-01 08:00:00\n登录状态: 已过期\n\n错误: 登录已过期，请使用 'dv auth login' 重新登录。`);
  assert.equal(p.loggedIn, false);
  assert.equal(p.user, "demo-user");
});

test("parseDvWhoami：JSON 形态健康", () => {
  const p = parseDvWhoami(JSON.stringify({ username: "u-7", loginStatus: "有效" }));
  assert.equal(p.loggedIn, true);
  assert.equal(p.user, "u-7");
});

test("parseDianshuWhoami：失败,用户未登录或登录失效", () => {
  const p = parseDianshuWhoami("✗ 失败,用户未登录或登录失效");
  assert.equal(p.loggedIn, false);
});

test("parseDianshuWhoami：正常账号信息", () => {
  const p = parseDianshuWhoami("用户名: zhy-yao\n组织: dianshu");
  assert.equal(p.loggedIn, true);
  assert.equal(p.user, "zhy-yao");
});

test("accountMatches：宽松匹配 / 缺信息放行", () => {
  assert.equal(accountMatches({ dsUserNo: "zhyyao-4622" }, "zhyyao-4622"), true);
  assert.equal(accountMatches({ dsUserNo: "zhyyao-4622" }, "someone-else"), false);
  assert.equal(accountMatches({ dsUserNo: "zhyyao-4622" }, ""), true); // CLI 没报名字 → 不判不一致
  assert.equal(accountMatches({}, "demo-user"), true); // 主站没资料 → 放行
});

function fakeSsh({ whoamiOut = "用户名: ok", whoamiCode = 0, execErr = null, loginRet = { sessionId: "S1", url: "https://sso/x", output: "open this" } } = {}) {
  const calls = [];
  return {
    calls,
    exec: async (cmd, opts) => {
      calls.push({ cmd, opts });
      if (execErr) throw execErr;
      return { code: whoamiCode, stdout: whoamiOut, stderr: "", truncated: false };
    },
    execOk: async (cmd, opts) => { calls.push({ cmd, opts }); return { stdout: "ok", stderr: "", code: 0 }; },
    loginStart: async (cmd, opts) => { calls.push({ loginCmd: cmd, opts }); return loginRet; },
    loginSubmit: async () => ({}),
  };
}

test("ensureCliLogin：健康态返回 null，不发起登录", async () => {
  const ssh = fakeSsh({ whoamiOut: "用户名: zhyyao-4622" });
  const r = await ensureCliLogin({ ssh, host: "203.0.113.10", which: "dianshu", getAccount: async () => ({ dsUserNo: "zhyyao-4622" }) });
  assert.equal(r, null);
  assert.ok(!ssh.calls.some((c) => c.loginCmd), "不应发起 login");
});

test("ensureCliLogin：过期 → 自动 loginStart 并回指引数据", async () => {
  const ssh = fakeSsh({ whoamiOut: "✗ 失败,用户未登录或登录失效" });
  const r = await ensureCliLogin({ ssh, host: "h", which: "dianshu" });
  assert.match(r.reason, /未登录或登录已过期/);
  assert.equal(r.sessionId, "S1");
  assert.ok(ssh.calls.some((c) => c.loginCmd === "dianshu login"));
});

test("ensureCliLogin：账户不一致 → 触发重登（dv 走 dv auth login）", async () => {
  const ssh = fakeSsh({ whoamiOut: JSON.stringify({ username: "demo-user", loginStatus: "有效" }) });
  const r = await ensureCliLogin({ ssh, host: "h", which: "dv", getAccount: async () => ({ dsUserNo: "zhyyao-4622" }) });
  assert.match(r.reason, /不一致/);
  assert.ok(ssh.calls.some((c) => c.loginCmd === "dv auth login"));
});

test("ensureCliLogin：探测传输错误原样上抛", async () => {
  const ssh = fakeSsh({ execErr: new Error("ssh connect timeout") });
  await assert.rejects(() => ensureCliLogin({ ssh, host: "h", which: "dianshu" }), /ssh connect timeout/);
});

test("reloginGuidance：包含链接与 sessionId", () => {
  const t = reloginGuidance({ reason: "r", url: "https://sso/x", sessionId: "S9", output: "" }, "dv");
  assert.match(t, /https:\/\/sso\/x/);
  assert.match(t, /sessionId=S9/);
});
