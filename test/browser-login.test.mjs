/**
 * lib/browser-login.js 单元测试——本地假「站点协助页」闭环验证。
 * Tests for the browser hand-off flow against a fake site helper page.
 *
 * 不真的开浏览器：openImpl 注入空转替身；站点页用 127.0.0.1 上的
 * 假 HTTP 服务模拟（收到请求后按 ?port&state 回调插件回环服务）。
 * No real browser is launched; the site page is a local fake that
 * POSTs the token back exactly like the planned /dsh-login helper.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";

import { browserLogin, BrowserLoginError } from "../lib/browser-login.js";

/**
 * 起一个假站点协助页。
 * Boot a fake site helper page.
 * @param {object} o
 * @param {number} [o.status]      GET 返回码 / page status
 * @param {boolean} [o.postBack] 是否回调 token / whether to POST back
 * @param {boolean} [o.wrongState] 回调带错 state / tampered state
 * @param {string} [o.token] 回调的 token / token to send back
 * @returns {Promise<{srv:http.Server,url:string}>}
 */
function fakeSite(o = {}) {
  const { status = 200, postBack = true, wrongState = false, token = "tok-site-1" } = o;
  return new Promise((resolve) => {
    const srv = http.createServer((req, res) => {
      const u = new URL(req.url, "http://fake");
      if (u.pathname !== "/dsh-login") {
        res.writeHead(404);
        return res.end("nope");
      }
      res.writeHead(status, { "Content-Type": "text/html" });
      res.end("<html>fake login helper</html>");
      // 只有带 ?port&state 的「浏览器打开」才触发页内回调；
      // 插件的探测 GET 不带参数，模拟页 JS 未执行的场景。
      // Only the param-carrying open triggers the page's POST-back.
      if (postBack && status === 200 && u.searchParams.get("port")) {
        // 模拟页内 JS：把 localStorage.token POST 回插件端口。
        // Mimic page JS posting the token back to the plugin port.
        const body = JSON.stringify({
          state: wrongState ? "0".repeat(32) : u.searchParams.get("state"),
          token,
        });
        const rq = http.request(
          {
            host: "127.0.0.1",
            port: Number(u.searchParams.get("port")),
            path: "/callback",
            method: "POST",
          },
          (rr) => rr.resume(),
        );
        rq.on("error", () => {});
        rq.end(body);
      }
    });
    srv.listen(0, "127.0.0.1", () =>
      resolve({ srv, url: `http://127.0.0.1:${srv.address().port}/dsh-login` }),
    );
  });
}

/** 假浏览器：GET 协助页（带 query），让页内回调逻辑执行。
 *  A stand-in browser: fetching the helper page runs its POST-back. */
function fakeOpener(sink = []) {
  return async (u) => {
    sink.push(u);
    try {
      const r = await fetch(u);
      await r.text();
    } catch { /* 页面自身错误由断言侧观察 */ }
  };
}

test("browserLogin(helperPage) 成功：探测→开页→收回调→返回 token", async (t) => {
  const { srv, url } = await fakeSite();
  t.after(() => srv.close());
  const opened = [];
  const tok = await browserLogin({ helperPage: true,
    siteLoginUrl: url,
    openImpl: fakeOpener(opened),
    timeoutMs: 4000,
  });
  assert.equal(tok, "tok-site-1");
  // 打开的 URL 必须带 port 与 state 参数。
  // The handed-off URL carries port + state.
  assert.equal(opened.length, 1);
  const q = new URL(opened[0]).searchParams;
  assert.match(q.get("port"), /^\d+$/);
  assert.equal(q.get("state").length, 32);
});

test("browserLogin 协助页未上线：自动降级 playwright 兜底", async (t) => {
  const { srv, url } = await fakeSite({ status: 404 });
  t.after(() => srv.close());
  let opened = 0;
  let pwCalls = 0;
  const token = await browserLogin({ helperPage: true,
    siteLoginUrl: url,
    openImpl: () => opened++,
    timeoutMs: 2000,
    playwrightImpl: async () => {
      pwCalls += 1;
      return "pw-token";
    },
  });
  assert.equal(token, "pw-token", "兜底应返回 playwright 拿到的 token");
  assert.equal(pwCalls, 1);
  assert.equal(opened, 0, "探测失败不应开回环协助页");
});

test("browserLogin fallback:false：保留 page-missing 硬错误（测试/排错用）", async (t) => {
  const { srv, url } = await fakeSite({ status: 404 });
  t.after(() => srv.close());
  await assert.rejects(
    browserLogin({ helperPage: true, siteLoginUrl: url, openImpl: () => {}, timeoutMs: 2000, fallback: false }),
    (err) => err instanceof BrowserLoginError && err.code === "page-missing",
  );
});

test("browserLogin state 不符：拒绝回调并超时", async (t) => {
  const { srv, url } = await fakeSite({ wrongState: true });
  t.after(() => srv.close());
  await assert.rejects(
    browserLogin({ helperPage: true, siteLoginUrl: url, openImpl: fakeOpener(), timeoutMs: 400 }),
    (err) => err.code === "timeout",
  );
});

test("browserLogin 开浏览器失败：open-failed", async (t) => {
  const { srv, url } = await fakeSite({ postBack: false });
  t.after(() => srv.close());
  await assert.rejects(
    browserLogin({ helperPage: true,
      siteLoginUrl: url,
      openImpl: () => {
        throw new Error("no browser");
      },
      timeoutMs: 2000,
    }),
    (err) => err.code === "open-failed",
  );
});

test("browserLogin 预取消：aborted，不碰网络", async () => {
  const ctrl = new AbortController();
  ctrl.abort();
  await assert.rejects(
    browserLogin({ helperPage: true, signal: ctrl.signal, openImpl: () => {} }),
    (err) => err.code === "aborted",
  );
});

test("browserLogin 完成后端口释放：可连续跑两次", async (t) => {
  const { srv, url } = await fakeSite();
  t.after(() => srv.close());
  const a = await browserLogin({ helperPage: true, siteLoginUrl: url, openImpl: fakeOpener(), timeoutMs: 4000 });
  const b = await browserLogin({ helperPage: true, siteLoginUrl: url, openImpl: fakeOpener(), timeoutMs: 4000 });
  assert.equal(a, b);
});

test("browserLogin 默认（helperPage 关）：不探测不开回环，直接本机浏览器窗口", async () => {
  let pw = 0;
  const ctrl = new AbortController();
  const token = await browserLogin({
    signal: ctrl.signal,
    fetchImpl: () => {
      throw new Error("默认路径不得探测站点");
    },
    openImpl: () => {
      throw new Error("默认路径不得开系统浏览器");
    },
    playwrightImpl: async ({ signal }) => {
      pw += 1;
      assert.ok(signal, "兜底链路要继承取消信号");
      return "window-token";
    },
  });
  assert.equal(token, "window-token");
  assert.equal(pw, 1);
});
