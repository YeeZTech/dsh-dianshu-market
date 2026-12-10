/**
 * dsh-dianshu-market — playwright 全自动登录单测（v0.6.0 站点 token 优先契约）
 * Unit tests for the fully-automated browser login (SITE-TOKEN-FIRST flow).
 *
 * 契约要点：
 *   ① 第一导航是站点首页，authorize 只在第二页签（兜底码来源）；
 *   ② 捕获顺序 cookie token → localStorage token → 授权码（仅超时后才兑换）；
 *   ③ token/code 绝不进日志；超时/取消/无浏览器/通道降级照旧。
 * Key contract: site entry is the primary navigation; capture order is
 * cookie → localStorage → (last-resort, after timeout) auth-code exchange.
 */
import { siteBase } from "../lib/env.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {
  playwrightLogin,
  PAGE_TEXT_FN,
  PAGE_TOKEN_FN,
  PAGE_LIB_TOKEN_FN,
} from "../lib/playwright-login.js";

/** 合法形状的测试授权码（32 hex，满足 16–64 [A-Za-z0-9_-]）/ valid-shaped code. */
const CODE = "a426714e0e70406ba55e0109834eafc1";
const CODE_URL = `https://account.dianshudata.com/callback/?code=${CODE}&state=x`;

/**
 * 造一个假 playwright：
 *  - 第一个 newPage = 站点页，按 rounds 轮回放（token 探测推进轮次）；
 *  - 之后的 newPage = authorize 页，固定回放 codeSpec（url/text/token，不推轮）；
 *  - cookies 可为数组或 (page)=>array，模拟 cookie 捕获链路。
 * Fake chromium: first page replays `rounds` (round advances on the token
 * probe), later pages replay a fixed `codeSpec`; `cookies` drives path 1.
 */
function fakeChromium(spec = {}) {
  const { rounds = [{}], codeSpec = {}, cookies = null, onLaunch, onGoto } = spec;
  const events = [];
  let round = 0;
  let pageIndex = 0;
  const current = () => rounds[Math.min(round, rounds.length - 1)];

  const makePage = () => {
    const isSite = pageIndex === 0;
    pageIndex += 1;
    const page = {
      async goto(url, opts) {
        events.push(["goto", url, opts?.timeout]);
        if (onGoto) onGoto(url, isSite);
      },
      url() {
        return isSite ? current().url ?? "" : codeSpec.url ?? "";
      },
      context() {
        if (!cookies) throw new Error("no cookies seam"); // 读失败=空，链路跳过
        return { cookies: async () => (typeof cookies === "function" ? cookies(page) : cookies) };
      },
      async evaluate(fn) {
        if (isSite) {
          const r = current();
          if (fn === PAGE_TEXT_FN) {
            if (r.textErr) throw r.textErr;
            return r.text ?? "";
          }
          if (fn === PAGE_TOKEN_FN || fn === PAGE_LIB_TOKEN_FN) {
            try {
              if (r.tokenErr) throw r.tokenErr;
              return r.token ?? null;
            } finally {
              round += 1; // 站点页 token 探测 = 一轮结束
            }
          }
          return null;
        }
        // authorize 页：固定内容，不推进轮次 / code page: static content
        if (fn === PAGE_TEXT_FN) return codeSpec.text ?? "";
        if (fn === PAGE_TOKEN_FN) return codeSpec.token ?? null;
        return null;
      },
    };
    return page;
  };

  const browser = {
    async newPage() {
      events.push(["newPage"]);
      return makePage();
    },
    async close() {
      events.push(["close"]);
    },
  };
  const chromium = {
    async launch(opts) {
      events.push(["launch", opts?.channel, opts?.headless]);
      if (onLaunch) return onLaunch(opts, events);
      return browser;
    },
  };
  return { chromium: () => Promise.resolve(chromium), events };
}

/** 固定 authorize 替身（避免随机 verifier/challenge 干扰断言）。 */
const AUTH_URL = "https://sso.test/authorize?code_challenge=CH";
const authorizeImpl = () => ({ url: AUTH_URL, verifier: "TEST-VERIFIER" });

test("playwrightLogin：站点首页优先导航，localStorage token 捕获即关窗", async () => {
  const fake = fakeChromium({ rounds: [{ token: null }, { token: null }, { token: "  tok-abc  " }] });
  const token = await playwrightLogin({
    importImpl: fake.chromium,
    authorizeImpl,
    pollMs: 5,
    timeoutMs: 2000,
  });
  assert.equal(token, "tok-abc", "应 trim 后返回");
  const gotos = fake.events.filter((e) => e[0] === "goto").map((e) => e[1]);
  assert.deepEqual(gotos, [siteBase()], "常态只开站点窗口，authorize 不预开");
  assert.ok(fake.events.some((e) => e[0] === "close"), "必须关窗");
  assert.equal(fake.events.find((e) => e[0] === "launch")[1], "chrome", "默认先试 chrome");
});

test("playwrightLogin：token cookie 权威，优先于 localStorage", async () => {
  const fake = fakeChromium({
    rounds: [{ token: "ls-should-lose" }],
    cookies: [{ name: "sid", value: "x" }, { name: "token", value: " cookie-wins " }],
  });
  const logs = [];
  const token = await playwrightLogin({
    importImpl: fake.chromium,
    authorizeImpl,
    pollMs: 5,
    timeoutMs: 2000,
    log: (m) => logs.push(m),
  });
  assert.equal(token, "cookie-wins", "cookie 后写赢 + trim");
  assert.ok(logs.some((m) => m.includes("token cookie captured")));
});

test("playwrightLogin：授权码只记录不立烧，超时后才兑换兜底", async () => {
  const fake = fakeChromium({ rounds: [{ token: null }], codeSpec: { url: CODE_URL } });
  const seen = [];
  const token = await playwrightLogin({
    importImpl: fake.chromium,
    authorizeImpl,
    authorizeAfterMs: 0,
    pollMs: 5,
    timeoutMs: 60,
    oauthImpl: async ({ code, verifier }) => {
      seen.push({ code, verifier });
      return "oauth-token-1";
    },
  });
  assert.equal(token, "oauth-token-1", "站点 token 没等到 → 超时后兑换兜底成功");
  assert.deepEqual(seen, [{ code: CODE, verifier: "TEST-VERIFIER" }], "一次性码只烧一次");
  assert.ok(fake.events.some((e) => e[0] === "close"), "兜底成功也要关窗");
});

test("playwrightLogin：页面展示授权码（cliCallback）也能记录并兜底", async () => {
  const fake = fakeChromium({
    rounds: [{ token: null }],
    codeSpec: { text: `请在浏览器打开以下链接完成登录\n输入授权码:\n授权码：${CODE}` },
  });
  let got = "";
  await playwrightLogin({
    importImpl: fake.chromium,
    authorizeImpl,
    authorizeAfterMs: 0,
    pollMs: 5,
    timeoutMs: 60,
    oauthImpl: async ({ code }) => {
      got = code;
      return "page-code-token";
    },
  });
  assert.equal(got, CODE, "正文里的码也要能捕获");
});

test("playwrightLogin：兜底兑换失败 → timeout，且码不进日志", async () => {
  const fake = fakeChromium({ rounds: [{ token: null }], codeSpec: { url: CODE_URL } });
  const logs = [];
  await assert.rejects(
    playwrightLogin({
      importImpl: fake.chromium,
      authorizeImpl,
      authorizeAfterMs: 0,
      pollMs: 5,
      timeoutMs: 60,
      log: (m) => logs.push(m),
      oauthImpl: async () => {
        throw new Error("exchange boom");
      },
    }),
    (err) => err.code === "timeout" && /授权码兜底/.test(err.message),
  );
  const all = logs.join("\n");
  assert.ok(all.includes("code exchange failed"), "兑换失败要留日志");
  assert.ok(!all.includes(CODE), "授权码绝不进日志");
  assert.ok(fake.events.some((e) => e[0] === "close"), "失败也要关窗");
});

test("playwrightLogin：纯超时（无码）→ 等待浏览器登录完成超时", async () => {
  const fake = fakeChromium({ rounds: [{ token: null }] });
  await assert.rejects(
    playwrightLogin({ importImpl: fake.chromium, authorizeImpl, pollMs: 10, timeoutMs: 60 }),
    (err) => err.code === "timeout" && /等待浏览器登录完成超时/.test(err.message),
  );
  assert.ok(fake.events.some((e) => e[0] === "close"), "超时也要关窗");
});

test("playwrightLogin：chrome 失败降级 msedge", async () => {
  const fake = fakeChromium({
    onLaunch: (opts) => {
      if (opts.channel === "chrome") throw new Error("chrome missing");
      return {
        async newPage() {
          return {
            async goto() {},
            url: () => "",
            context: () => ({ cookies: async () => [] }),
            async evaluate(fn) {
              return fn === PAGE_TOKEN_FN ? "tok" : "";
            },
          };
        },
        async close() {},
      };
    },
  });
  const token = await playwrightLogin({ importImpl: fake.chromium, authorizeImpl, pollMs: 5, timeoutMs: 1000 });
  assert.equal(token, "tok");
  const channels = fake.events.filter((e) => e[0] === "launch").map((e) => e[1]);
  assert.deepEqual(channels, ["chrome", "msedge"], "两通道依次尝试");
});

test("playwrightLogin：所有通道失败 → no-browser", async () => {
  const fake = fakeChromium({
    onLaunch: () => {
      throw new Error("no chromium");
    },
  });
  await assert.rejects(
    playwrightLogin({ importImpl: fake.chromium, authorizeImpl, pollMs: 5, timeoutMs: 500 }),
    (err) => err.code === "no-browser" && /Chrome/.test(err.message),
  );
});

test("playwrightLogin：外部 signal 取消 → aborted", async () => {
  const ctrl = new AbortController();
  const fake = fakeChromium({ rounds: [{ token: null }] });
  const p = playwrightLogin({
    importImpl: fake.chromium,
    authorizeImpl,
    pollMs: 10,
    timeoutMs: 5000,
    signal: ctrl.signal,
  });
  setTimeout(() => ctrl.abort(), 30);
  await assert.rejects(p, (err) => err.code === "aborted");
});

test("playwrightLogin：已 abort 的 signal 直接拒绝，不开窗", async () => {
  const ctrl = new AbortController();
  ctrl.abort();
  const fake = fakeChromium({ rounds: [{ token: "tok" }] });
  await assert.rejects(
    playwrightLogin({ importImpl: fake.chromium, authorizeImpl, signal: ctrl.signal }),
    (err) => err.code === "aborted",
  );
  assert.equal(fake.events.length, 0, "不得有任何浏览器动作");
});

test("playwrightLogin：站点 goto 失败不致命，捕获链路照跑", async () => {
  const fake = fakeChromium({
    rounds: [{ token: "tok" }],
    onGoto: (url) => {
      if (url === siteBase()) throw new Error("net blip");
    },
  });
  const logs = [];
  const token = await playwrightLogin({
    importImpl: fake.chromium,
    authorizeImpl,
    pollMs: 5,
    timeoutMs: 1000,
    log: (m) => logs.push(m),
  });
  assert.equal(token, "tok");
  assert.ok(logs.some((m) => m.includes("goto warning")), "goto 失败要留日志");
  const gotos = fake.events.filter((e) => e[0] === "goto").map((e) => e[1]);
  assert.deepEqual(gotos, [siteBase()], "goto 失败也不预开 authorize 页签");
});

test("playwrightLogin：站点凭证迟迟不出现 → 到点补开 authorize 页签兜底", async () => {
  const fake = fakeChromium({ rounds: [{ token: null }], codeSpec: { url: CODE_URL } });
  const logs = [];
  const token = await playwrightLogin({
    importImpl: fake.chromium,
    authorizeImpl,
    authorizeAfterMs: 15,
    pollMs: 5,
    timeoutMs: 120,
    log: (m) => logs.push(m),
    oauthImpl: async () => "lazy-token",
  });
  assert.equal(token, "lazy-token");
  const gotos = fake.events.filter((e) => e[0] === "goto").map((e) => e[1]);
  assert.deepEqual(gotos, [siteBase(), AUTH_URL], "到点才补开第二页签");
  assert.ok(logs.some((m) => m.includes("opened authorize tab")), "补开要留日志");
});

test("playwrightLogin：evaluate 抛错轮次忽略，下一轮成功", async () => {
  const fake = fakeChromium({
    rounds: [{ textErr: new Error("navigation in flight"), tokenErr: new Error("in flight") }, { token: "tok2" }],
  });
  const token = await playwrightLogin({
    importImpl: fake.chromium,
    authorizeImpl,
    pollMs: 5,
    timeoutMs: 1000,
  });
  assert.equal(token, "tok2");
});

test("playwrightLogin：authorize 构造失败也不崩，站点链路独走", async () => {
  const fake = fakeChromium({ rounds: [{ token: null }, { token: "solo-tok" }] });
  const logs = [];
  const token = await playwrightLogin({
    importImpl: fake.chromium,
    authorizeImpl: () => {
      throw new Error("oauth module offline");
    },
    pollMs: 5,
    timeoutMs: 1000,
    log: (m) => logs.push(m),
  });
  assert.equal(token, "solo-tok");
  assert.ok(logs.some((m) => m.includes("authorize url build failed")));
  const gotos = fake.events.filter((e) => e[0] === "goto").map((e) => e[1]);
  assert.deepEqual(gotos, [siteBase()], "没有 authorize 就只开站点页");
});

test("playwrightLogin：token 绝不进日志", async () => {
  const fake = fakeChromium({ rounds: [{ token: "SEKRET-TOKEN" }] });
  const logs = [];
  await playwrightLogin({
    importImpl: fake.chromium,
    authorizeImpl,
    pollMs: 5,
    timeoutMs: 1000,
    log: (m) => logs.push(m),
  });
  assert.ok(!logs.join("\n").includes("SEKRET"), "日志不得含 token 值");
});

// ── v0.7.0 知识库变体 / KB (knowhere) variant ────────────────────────

test("playwrightLogin(lib)：PAGE_LIB_TOKEN_FN 捕获 knowhere 会话 token", async () => {
  const fake = fakeChromium({ rounds: [{ token: null }, { token: " KW-SESSION " }] });
  const logs = [];
  const token = await playwrightLogin({
    importImpl: fake.chromium,
    authorizeImpl: () => null, // lib 流：无 OAuth 支线
    pageTokenFn: PAGE_LIB_TOKEN_FN,
    pollMs: 5,
    timeoutMs: 2000,
    siteUrl: "https://test-lib.dianshudata.com",
    log: (m) => logs.push(m),
  });
  assert.equal(token, "KW-SESSION");
  const gotos = fake.events.filter((e) => e[0] === "goto").map((e) => e[1]);
  assert.deepEqual(gotos, ["https://test-lib.dianshudata.com"], "lib 流绝不打开授权页");
});

test("playwrightLogin(lib)：authorizeImpl 为 null 时超时也不兑换授权码", async () => {
  let oauthCalls = 0;
  await assert.rejects(
    () => playwrightLogin({
      importImpl: fakeChromium({ rounds: [{ token: null }] }).chromium,
      authorizeImpl: () => null,
      pageTokenFn: PAGE_LIB_TOKEN_FN,
      oauthImpl: async () => { oauthCalls += 1; return "x"; },
      pollMs: 5,
      timeoutMs: 30,
      siteUrl: "https://test-lib.dianshudata.com",
    }),
    /超时/,
  );
  assert.equal(oauthCalls, 0, "lib 站点没有授权码可兜底");
});

test("playwright 加载器：裸包名解析失败时按绝对候选目录兜底（CJS/ESM interop 都认得）", async (t) => {
  const { pickChromium, playwrightRoots, loadPlaywrightCoreForTest } = await import("../lib/playwright-login.js");

  // 三种 interop 形态都要能取到 chromium
  assert.equal(pickChromium({ chromium: { a: 1 } }).a, 1);
  assert.equal(pickChromium({ default: { chromium: { a: 2 } } }).a, 2);
  assert.equal(pickChromium({ default: { b: 3 } }).b, 3);
  assert.equal(pickChromium({}), null);
  assert.equal(pickChromium(null), null);

  // 候选根里必须包含插件自己（否则兜底无从谈起）
  const roots = playwrightRoots();
  assert.ok(roots.length >= 1, "至少要有一个候选根");
  assert.ok(roots.some((r) => r.endsWith("dsh-dianshu-market")), "候选根应包含插件目录");

  // 真实加载：本机没装 playwright-core 时跳过，装了就必须拿到 chromium
  const installed = roots.some((r) => {
    try {
      return fs.existsSync(path.join(r, "node_modules", "playwright-core", "package.json"));
    } catch {
      return false;
    }
  });
  if (!installed) {
    t.skip("本机未安装 playwright-core，跳过真实加载");
    return;
  }
  const chromium = await loadPlaywrightCoreForTest();
  assert.equal(typeof chromium.launch, "function", "chromium.launch 必须可用");
});
