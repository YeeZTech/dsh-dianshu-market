/**
 * 浏览器跳转登录 / browser hand-off login.
 *
 * 流程（OAuth 式回环回调，loopback callback）：
 * 1. 本机起一个只监听 127.0.0.1 的随机端口 HTTP 服务，带一次性随机 state；
 * 2. 探测站点协助页是否存在，存在才打开系统默认浏览器跳到
 *    https://dianshudata.com/dsh-login?port=…&state=…；
 * 3. 协助页（用户已登录的浏览器里）把 localStorage.token POST 回
 *    http://127.0.0.1:<port>/callback；
 * 4. 校验 state 后把 token 交回调用方，全程不落日志、不回显明文。
 *
 * A loopback flow: bind an ephemeral 127.0.0.1 server, open the site's
 * helper page in the default browser, receive the token back over
 * localhost once the user is signed in there.
 *
 * 注意：需要典枢网页端提供一个 ~30 行的 /dsh-login 协助页（见 README 文档）。
 * 页面未上线时本模块快速失败并回退到手动绑定指引。
 */

import http from "node:http";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
// 循环依赖是安全的：playwright-login.js 只在【函数体内】用 BrowserLoginError，
// 模块求值期不触碰；本文件也只在调用期取默认参数 playwrightLogin。
// The cycle is safe: playwright-login.js references BrowserLoginError only at
// call time, and this file uses playwrightLogin only as a default parameter.
import { siteBase } from "./env.js";
import { playwrightLogin } from "./playwright-login.js";

/** 当前环境的协助登录页 / helper login page for the active env. */
export function loginPageUrl() {
  return `${siteBase()}/dsh-login`;
}

/** 等待用户在浏览器里完成登录的默认上限 / default wait budget */
export const DEFAULT_TIMEOUT_MS = 5 * 60 * 1000;

/** 回调整体请求体上限，防恶意大包 / max callback body bytes */
const MAX_BODY_BYTES = 64 * 1024;

/**
 * 带错误码的登录异常 / error carrying a machine-readable code.
 * code: page-missing | open-failed | timeout | aborted
 */
export class BrowserLoginError extends Error {
  /**
   * @param {string} code 机器可读错误码 / machine code
   * @param {string} message 面向模型的中文说明 / model-facing message
   */
  constructor(code, message) {
    super(message);
    this.name = "BrowserLoginError";
    this.code = code;
  }
}

/**
 * 用系统默认方式打开 URL（三平台）。
 * Open a URL with the platform default browser.
 * @param {string} url
 */
export function defaultOpen(url) {
  const [cmd, args] =
    process.platform === "darwin"
      ? ["open", [url]]
      : process.platform === "win32"
        ? ["rundll32", ["url.dll,FileProtocolHandler", url]]
        : ["xdg-open", [url]];
  const child = spawn(cmd, args, { detached: true, stdio: "ignore" });
  // spawn 同步失败（命令不存在）会走 error 事件；未注册会崩进程——兜住。
  child.on("error", () => {});
  child.unref();
}

/**
 * 执行一次浏览器跳转登录，成功返回站点 token。
 * Run one browser hand-off; resolves with the site token.
 *
 * @param {object} [opts]
 * @param {(url:string)=>void|Promise<void>} [opts.openImpl] 打开浏览器的替身（测试注入）
 * @param {typeof fetch} [opts.fetchImpl] fetch 替身 / injectable fetch
 * @param {string} [opts.siteLoginUrl] 协助页地址（测试可指到本地假页）
 * @param {number} [opts.timeoutMs] 等待上限
 * @param {AbortSignal} [opts.signal] 取消信号 / cancellation
 * @param {(msg:string)=>void} [opts.log] 调试日志（只记事件不记 token）
 * @returns {Promise<string>} token
 */
export async function browserLogin(opts = {}) {
  const {
    openImpl = defaultOpen,
    fetchImpl = fetch,
    siteLoginUrl = loginPageUrl(),
    timeoutMs = DEFAULT_TIMEOUT_MS,
    signal,
    log = () => {},
    // 协助页未上线时的全自动兜底（playwright 驱动本机浏览器）。
    // Fully-automated fallback when the helper page is not deployed.
    playwrightImpl = playwrightLogin,
    fallback = true,
    // 站点协助页（/dsh-login）回环流程开关。默认关：典枢是 SPA，
    // 任意路径都返回 200 壳页，探测分不出「真上线」和「客户端 404」，
    // 曾把用户带进 404 死页。站点部署真协助页后再打开。
    // Loopback helper-page flow switch, OFF by default: the site is an SPA
    // that serves HTTP 200 for every path, so the probe cannot tell the
    // helper page from the client-side 404 view (it once opened a literal
    // 404 page on the user). Enable once /dsh-login actually ships.
    helperPage = false,
  } = opts;

  if (signal?.aborted) throw new BrowserLoginError("aborted", "登录已取消");

  // 默认路径：本机浏览器窗口全自动登录（playwright 链路）。
  // Default: fully automated local-browser capture, no site cooperation.
  if (!helperPage) {
    log("dianshu browser-login: helper page disabled (SPA probe unreliable), using local browser window");
    return await playwrightImpl({ timeoutMs, signal, log });
  }

  const state = crypto.randomBytes(16).toString("hex");

  // 一次性 promise：回调成功 / 失败都在这里 settle。
  // One-shot promise settled by the callback handler.
  let settle;
  const tokenPromise = new Promise((resolve, reject) => {
    settle = { resolve, reject };
  });
  // 无人等待 rejection 时（提前抛错路径）吞掉，避免 unhandled rejection。
  tokenPromise.catch(() => {});

  const server = http.createServer((req, res) => {
    const finish = (code, body) => {
      res.writeHead(code, {
        "Content-Type": "application/json; charset=utf-8",
        // 站点页跨域 POST 回环：显式放行 127.0.0.1 来源。
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Headers": "Content-Type",
        "Access-Control-Allow-Methods": "POST, OPTIONS",
      });
      res.end(body);
      return code;
    };
    if (req.method === "OPTIONS") return finish(204, "");
    if (req.method !== "POST" || !req.url?.startsWith("/callback")) {
      return finish(404, JSON.stringify({ ok: false }));
    }
    let size = 0;
    const chunks = [];
    req.on("data", (c) => {
      size += c.length;
      if (size > MAX_BODY_BYTES) {
        // 大包直接掐断：回调只该有几百字节。
        req.destroy();
        settle?.reject(new BrowserLoginError("aborted", "回调数据异常"));
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => {
      try {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        // state 必须完全一致：挡掉同端口上的迟到/伪造回调。
        if (typeof body.state !== "string" || !safeEqual(body.state, state)) {
          log("dianshu browser-login: state mismatch, ignored");
          return finish(403, JSON.stringify({ ok: false, error: "bad state" }));
        }
        const token = typeof body.token === "string" ? body.token.trim() : "";
        if (!token) return finish(400, JSON.stringify({ ok: false, error: "no token" }));
        finish(200, JSON.stringify({ ok: true }));
        settle?.resolve(token);
      } catch {
        finish(400, JSON.stringify({ ok: false, error: "bad json" }));
      }
    });
    return undefined;
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const port = server.address().port;
  log(`dianshu browser-login: listening on 127.0.0.1:${port}`);

  const cleanup = () => {
    server.close();
    server.closeAllConnections?.();
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
  };
  const timer = setTimeout(() => {
    settle?.reject(new BrowserLoginError("timeout", "等待浏览器登录完成超时"));
  }, timeoutMs);
  const onAbort = () => settle?.reject(new BrowserLoginError("aborted", "登录已取消"));
  signal?.addEventListener("abort", onAbort, { once: true });

  try {
    const target = `${siteLoginUrl}?port=${port}&state=${state}`;

    // 先探测协助页是否已上线——没上线就别开 404 空页面。
    // Probe the helper page first; do not open a 404 tab.
    let pageMissing = null;
    try {
      const head = await fetchImpl(siteLoginUrl, { signal: timeoutSignal(signal, 8000) });
      if (!head.ok) throw new BrowserLoginError("page-missing", "站点登录协助页尚未上线");
      head.body?.cancel?.().catch?.(() => {});
    } catch (err) {
      if (!(err instanceof BrowserLoginError)) {
        throw new BrowserLoginError("page-missing", `无法访问站点登录协助页：${err?.message ?? err}`);
      }
      pageMissing = err;
    }
    if (pageMissing) {
      // 协助页没上线不再把锅甩给用户：自动降级为 playwright 全自动登录。
      // Helper page absent ≠ dead end: degrade to fully-automated login.
      if (!fallback) throw pageMissing;
      log("dianshu browser-login: helper page missing, falling back to playwright");
      return await playwrightImpl({ timeoutMs, signal, log });
    }

    // 打开浏览器（open 失败不致命——用户也可手动访问上面的地址，
    // 但体验降级，报 open-failed 让工具给出复制指引）。
    // Launch the browser; failure is reported, not swallowed.
    try {
      await openImpl(target);
    } catch (err) {
      throw new BrowserLoginError("open-failed", `打开浏览器失败：${err?.message ?? err}`);
    }
    log("dianshu browser-login: browser opened, waiting for callback");

    // 回调 promise 与超时/取消竞速（都已挂在 settle 上）。
    return await tokenPromise;
  } finally {
    cleanup();
  }
}

/** 常数时间比较（state 用，防旁路猜测）/ timing-safe equals */
function safeEqual(a, b) {
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  return ba.length === bb.length && crypto.timingSafeEqual(ba, bb);
}

/** 外部 signal 与内部短超时合并 / merge external abort with a sub-timeout */
function timeoutSignal(signal, ms) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), ms);
  const onAbort = () => ctrl.abort();
  signal?.addEventListener("abort", onAbort, { once: true });
  ctrl.signal.addEventListener("abort", () => {
    clearTimeout(t);
    signal?.removeEventListener("abort", onAbort);
  }, { once: true });
  return ctrl.signal;
}
