/**
 * dsh-dianshu-market — 全自动浏览器登录（playwright-core，站点 token 优先）
 * Fully-automated browser login (playwright-core), SITE TOKEN FIRST.
 *
 * 为什么站点 token 优先（v0.6.0 修正）：
 * KMS/Vault 只认站点自己签发的 JWT（localStorage 先读、同名 cookie 覆盖——
 * 后写赢，即 cookie 权威；轮询同样 cookie 优先）。Casdoor OAuth 兑换出来的 access_token 是另一种凭据，
 * 业务 API 可能认、Vault 不认（实测报 "compact JWS format must have three
 * parts" 一类错误）。所以捕获顺序为：
 *   1) 浏览器 cookie 里 name==="token"（权威）
 *   2) 站点 localStorage 的 token
 *   3) 授权码（?code= 或 cliCallback 页面展示）——只在超时前没等到
 * 站点 token 时，才作为最后手段兑换（PKCE 免密钥，官方 CLI 同款）。
 * Site-token capture is authoritative (cookie last-write-wins); the OAuth
 * auth-code exchange is only a last-resort fallback, because the exchanged
 * Casdoor token is NOT what KMS/Vault expects.
 *
 * 流程：开真实窗口 → 打开站点首页（未登录自动跳登录页）→ 用户正常登录
 * （扫码/密码均可）→ 轮询上述三条链路 → 拿到即关窗回传。零手动复制。
 * Open a visible browser at the site entry, let the user sign in normally,
 * poll cookie → localStorage → (fallback) auth code, return whichever lands.
 *
 * 安全姿态：token/code 只经返回值传出，绝不写日志；窗口是全新的临时
 * profile，不读取也不污染用户日常浏览器数据。
 * The token never touches logs; the window uses a throwaway temp profile.
 */

import { BrowserLoginError } from "./browser-login.js";
import { siteBase } from "./env.js";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { buildAuthorizeUrl, exchangeCode, extractCode } from "./oauth.js";

/** 站点首页（未登录会自动跳登录页）/ site entry; redirects to sign-in. */

/** 当前环境的站点基址 / site base for the active env. */
export function siteUrl() {
  return siteBase();
}

/** 默认等待上限：5 分钟足够扫码 + 手机确认 / default wait budget. */
export const DEFAULT_TIMEOUT_MS = 5 * 60 * 1000;

/** 轮询间隔 / poll interval. */
const POLL_MS = 1000;

/** 依次尝试的浏览器通道 / browser channels to try, in order. */
const CHANNELS = ["chrome", "msedge"];

/**
 * 页面正文取值函数（导出让测试可按引用区分各类 evaluate）。
 * Page-text probe, exported so test stubs can tell the evaluate kinds apart.
 */
export const PAGE_TEXT_FN = () => (document.body && document.body.innerText) || "";

/** localStorage token 取值函数 / site-token probe. */
export const PAGE_TOKEN_FN = () => localStorage.getItem("token");

/**
 * 知识库（knowhere）会话 token 取值函数——test-lib 站的 localStorage 键
 * 是 knowhere_session_token（Bearer 用），且没有主站那种 token cookie，
 * 所以 lib 实例传 pageTokenFn=PAGE_LIB_TOKEN_FN + authorizeImpl:()=>null
 * （KB 的 SSO 不走我们这套 Casdoor PKCE 兜底）。
 * KB session-token probe; the lib flow passes this + disables the OAuth tab.
 */
export const PAGE_LIB_TOKEN_FN = () => localStorage.getItem("knowhere_session_token");

/**
 * 从模块命名空间里取 chromium（兼容 CJS interop 的各种形态）。
 * Pick chromium out of a module namespace, whatever interop shape it has.
 * @param {any} mod
 * @returns {any|null}
 */
export function pickChromium(mod) {
  return mod?.chromium ?? mod?.default?.chromium ?? mod?.default ?? null;
}

/**
 * 列出可能装着 playwright-core 的根目录，按优先级排列。
 *
 * 为什么不能只写 `import("playwright-core")`：
 * 插件是用 `link:` 装进 profile 的（profile/node_modules/dsh-dianshu-market
 * 是指向开发目录的符号链接），而宿主可能带 `--preserve-symlinks`、用自定义
 * 转译加载器，或者模块解析基准落在 profile 目录——这些都让「裸包名 import」
 * 有可能解析不到插件自己的 node_modules。所以这里退一步：显式拿几个绝对
 * 目录当解析基准，用 Node 自己的 resolve 去找到入口文件，再按 file URL import。
 *
 * @returns {string[]} 存在的候选根目录
 */
export function playwrightRoots() {
  const roots = [];
  try {
    // 本文件所在位置（真实路径）→ 插件根目录
    roots.push(path.resolve(path.dirname(fileURLToPath(import.meta.url)), ".."));
  } catch {
    /* import.meta.url 在某些转译环境不可用，忽略 */
  }
  if (process.env.DSH_PLUGIN_ROOT) roots.push(process.env.DSH_PLUGIN_ROOT);
  const home = os.homedir();
  for (const name of ["desktop", "cli", "web"]) {
    // profile 根（它的 node_modules 里可能装着 playwright-core）
    roots.push(path.join(home, ".dsh", "profiles", name));
  }
  roots.push(path.join(home, "nodejs", "dsh-dianshu-market"));
  // 全局 npm 安装位置：`npm i -g playwright-core` 后落在 <prefix>/lib/node_modules。
  // Global npm prefixes; the package lands in <prefix>/lib/node_modules.
  for (const lib of [
    path.join(home, ".local", "lib"),
    path.join(home, ".npm-global", "lib"),
    "/opt/homebrew/lib",
    "/usr/local/lib",
  ]) {
    roots.push(lib);
  }
  // NODE_PATH 里显式声明的目录（有人会手动指到别处）。
  for (const entry of (process.env.NODE_PATH ?? "").split(path.delimiter)) {
    if (entry) roots.push(entry);
  }
  // 去重 + 只留真实存在的目录
  return [...new Set(roots)].filter((r) => {
    try {
      return fs.statSync(r).isDirectory();
    } catch {
      return false;
    }
  });
}

/**
 * 动态加载 playwright-core（可被测试替身覆盖）。
 * Lazily load playwright-core; injectable for tests.
 *
 * 加载顺序：裸 import（正常安装时最快）→ 按候选根 resolve 后 import。
 * 全失败时把**每个候选的真实错误**带进提示，方便一眼看出是「没装」还是
 * 「装了但解析不到 / 版本不兼容」。
 *
 * @returns {Promise<any>} chromium 对象
 */
async function defaultImportPlaywright() {
  const tried = [];
  try {
    const mod = await import("playwright-core");
    const chromium = pickChromium(mod);
    if (chromium) return chromium;
    tried.push("裸 import 成功但没有 chromium 导出");
  } catch (err) {
    tried.push(`裸 import: ${err?.code ?? ""} ${err?.message ?? err}`);
  }

  for (const root of playwrightRoots()) {
    try {
      // createRequire 以候选目录为基准：沿 node_modules 向上找，
      // 并按 package.json 的 exports 条件解析（比手拼 index.js 稳）。
      const req = createRequire(path.join(root, "package.json"));
      const entry = req.resolve("playwright-core");
      const mod = await import(pathToFileURL(entry).href);
      const chromium = pickChromium(mod);
      if (chromium) return chromium;
      tried.push(`${root}: 入口无 chromium 导出`);
    } catch (err) {
      tried.push(`${root}: ${err?.code ?? ""} ${String(err?.message ?? err).split("\n")[0]}`);
    }
  }

  throw new BrowserLoginError(
    "playwright-missing",
    `无法加载 playwright-core（${tried.slice(0, 3).join("；")}）。` +
      "可先手动登录：`dianshu_login bind <token>`（浏览器登录 test 站点后，从 localStorage 复制 token）",
  );
}

/**
 * 供测试/诊断使用：直接走默认加载器，验证 playwright-core 能否解析。
 * Exposed for tests and diagnostics only.
 */
export { defaultImportPlaywright as loadPlaywrightCoreForTest };

/**
 * 从浏览器上下文读 token cookie。
 * Read the authoritative "token" cookie from the page's browser context.
 * @param {any} page
 * @returns {Promise<string>} 命中返回 trim 后值，否则空串
 */
async function readCookieToken(page) {
  try {
    const context = typeof page.context === "function" ? page.context() : null;
    if (!context || typeof context.cookies !== "function") return "";
    const cookies = await context.cookies();
    if (!Array.isArray(cookies)) return "";
    let found = "";
    for (const c of cookies) {
      // 后写赢：取最后一个同名 cookie。
      // Last match wins, mirroring the map-overwrite capture order.
      if (c && c.name === "token" && typeof c.value === "string" && c.value.trim()) {
        found = c.value.trim();
      }
    }
    return found;
  } catch {
    return "";
  }
}

/**
 * 打开真实浏览器等待用户登录，成功返回站点 token（兜底 OAuth token）。
 * Open a visible browser, wait for sign-in, return the SITE token
 * (cookie first, then localStorage; OAuth exchange only as fallback).
 *
 * @param {object} [opts]
 * @param {string} [opts.siteUrl] 站点地址（主打开页）
 * @param {number} [opts.timeoutMs] 等待上限
 * @param {AbortSignal} [opts.signal] 取消信号
 * @param {(msg:string)=>void} [opts.log] 事件日志（不含 token/code）
 * @param {()=>Promise<any>} [opts.importImpl] playwright-core 加载替身
 * @param {number} [opts.pollMs] 轮询间隔（测试可调小）
 * @param {()=>{url:string,verifier:string}} [opts.authorizeImpl]
 *        authorize URL 构造替身（兜底授权码链路用）
 * @param {(p:{code:string,verifier:string,signal?:AbortSignal})=>Promise<string>} [opts.oauthImpl]
 * 授权码兑换替身（默认 exchangeCode）
 * @param {(page:any)=>Promise<string>} [opts.cookieTokenImpl]
 *        cookie 读取替身（默认 readCookieToken）
 * @param {number} [opts.authorizeAfterMs] 站点凭证等待多久后补开授权码页签（默认 60s）
 * @param {()=>string} [opts.pageTokenFn] localStorage 取值函数（lib 站传
 *        PAGE_LIB_TOKEN_FN）/ which localStorage key counts as the token
 * @returns {Promise<string>} 站点 token（或兜底 SSO access_token）
 */
export async function playwrightLogin(opts = {}) {
  const {
    siteUrl = siteBase(),
    timeoutMs = DEFAULT_TIMEOUT_MS,
    signal,
    log = () => {},
    importImpl = defaultImportPlaywright,
    pollMs = POLL_MS,
    authorizeImpl = buildAuthorizeUrl,
    oauthImpl = exchangeCode,
    cookieTokenImpl = readCookieToken,
    authorizeAfterMs = 60_000,
    pageTokenFn = PAGE_TOKEN_FN,
  } = opts;

  if (signal?.aborted) throw new BrowserLoginError("aborted", "登录已取消");

  const chromium = await importImpl();

  // 依次试 chrome → msedge；都失败 = 机器上没有可用 Chromium 系浏览器。
  // Try each channel; all failing means no usable browser installed.
  let browser = null;
  let lastErr = null;
  for (const channel of CHANNELS) {
    try {
      // --lang 显式钉死中文：SSO（Casdoor）按 navigator.language 选文案，
      // 系统区域常报成 zh-Hans-CN / zh-Hans 这类带修饰的写法，匹配不到它的
      // 语言条目就静默回退英文（用户实测登录页是英文）。这里直接给 zh-CN，
      // 同时用 --accept-lang 覆盖请求头，双保险。
      // Pin the UI language to zh-CN: Casdoor picks copy from
      // navigator.language, and locale strings like `zh-Hans-CN` fall through
      // to English. --accept-lang covers the header side as well.
      browser = await chromium.launch({
        channel,
        headless: false,
        args: ["--lang=zh-CN", "--accept-lang=zh-CN,zh;q=0.9"],
      });
      break;
    } catch (err) {
      lastErr = err;
      log(`dianshu playwright-login: channel ${channel} unavailable: ${err?.message ?? err}`);
    }
  }
  if (!browser) {
    throw new BrowserLoginError(
      "no-browser",
      `本机没有可用的 Chrome/Edge（${lastErr?.message ?? "launch failed"}），` +
        "请安装 Chrome 后重试，或手动复制 token 绑定",
    );
  }

  // deadline 统一控制：超时与取消都收敛到同一个竞速。
  // One deadline drives both timeout and external abort.
  const abortCtrl = new AbortController();
  const onAbort = () => abortCtrl.abort();
  signal?.addEventListener("abort", onAbort, { once: true });
  const timer = setTimeout(() => abortCtrl.abort(), timeoutMs);
  const sleep = (ms) =>
    new Promise((resolve) => {
      const t = setTimeout(resolve, ms);
      abortCtrl.signal.addEventListener("abort", () => { clearTimeout(t); resolve(); }, { once: true });
    });

  try {
    const page = await browser.newPage();
    // 主链路打开站点首页：正常登录回站后 cookie/localStorage 才会被写入。
    // authorize 页签不在此打开——站点凭证迟迟不出现时才补开（见轮询内），
    // 常态下用户只看到一个窗口。
    // The site entry is the ONLY window up front (a real site login
    // populates the token cookie/localStorage). The authorize tab is
    // opened later, only if the fallback is actually needed.
    let authorize = null;
    try {
      authorize = authorizeImpl();
    } catch (err) {
      log(`dianshu playwright-login: authorize url build failed: ${err?.message ?? err}`);
    }
    const pages = [page];
    try {
      await page.goto(siteUrl, { timeout: 30_000 });
    } catch (err) {
      log(`dianshu playwright-login: goto warning: ${err?.message ?? err}`);
    }
    // authorize 页签【延迟打开】：正常登录几秒内就会写 cookie/localStorage，
    // 用户只该看到一个窗口。只有站点凭证迟迟没出现（超过 authorizeAfterMs）
    // 才补开授权码页制造兜底捕获机会——同一浏览器上下文，届时登录态还在，
    // 打开即出码。
    // The authorize tab is opened lazily: only if no site credential showed
    // up after authorizeAfterMs. Users normally see exactly ONE window.
    let authorizeOpened = false;
    log("dianshu playwright-login: window opened, waiting for user sign-in");

    // 兜底授权码只记第一个（单次使用）/ remember the first code for fallback only.
    let pendingCode = "";
    const started = Date.now();
    while (Date.now() - started < timeoutMs && !abortCtrl.signal.aborted) {
      // 链路 1：token cookie（权威）。/ Path 1: authoritative cookie.
      for (const p of pages) {
        const cookieToken = await cookieTokenImpl(p);
        if (cookieToken) {
          log("dianshu playwright-login: token cookie captured, closing window");
          return cookieToken;
        }
      }
      // 链路 2：站点 localStorage。/ Path 2: site localStorage token.
      for (const p of pages) {
        let token = null;
        try {
          token = await p.evaluate(pageTokenFn);
        } catch {
          /* 导航中 evaluate 短暂失败 / blip during navigation */
        }
        if (typeof token === "string" && token.trim()) {
          log("dianshu playwright-login: localStorage token captured, closing window");
          return token.trim();
        }
      }
      // 兜底页签按需补开 / open the fallback tab only once it's warranted
      if (!authorizeOpened && authorize?.url && Date.now() - started >= authorizeAfterMs) {
        authorizeOpened = true;
        try {
          const codePage = await browser.newPage();
          await codePage.goto(authorize.url, { timeout: 30_000 });
          pages.push(codePage);
          log("dianshu playwright-login: no site credential yet, opened authorize tab for code fallback");
        } catch (err) {
          log(`dianshu playwright-login: authorize goto warning: ${err?.message ?? err}`);
        }
      }
      // 链路 3（仅记录，不立即兑换）：授权码。/ Path 3: note the code, don't spend it yet.
      if (!pendingCode) {
        for (const p of pages) {
          let url = "";
          try {
            url = typeof p.url === "function" ? String(p.url() ?? "") : "";
          } catch {
            /* ignore */
          }
          let code = extractCode({ url });
          if (!code) {
            let text = "";
            try {
              text = String((await p.evaluate(PAGE_TEXT_FN)) ?? "");
            } catch {
              /* ignore */
            }
            code = extractCode({ text });
          }
          if (code) {
            pendingCode = code;
            log("dianshu playwright-login: auth code noted (fallback), keep polling for site token");
            break;
          }
        }
      }
      await sleep(pollMs);
    }
    if (signal?.aborted) throw new BrowserLoginError("aborted", "登录已取消");

    // 最后手段：站点 token 始终没等到，才兑换授权码（官方 CLI 同款 PKCE）。
    // Last resort only: spend the auth code if the site token never landed.
    if (pendingCode && authorize?.verifier) {
      try {
        const exchanged = await oauthImpl({ code: pendingCode, verifier: authorize.verifier, signal });
        if (typeof exchanged === "string" && exchanged.trim()) {
          log("dianshu playwright-login: fallback auth-code exchange succeeded");
          return exchanged.trim();
        }
        log("dianshu playwright-login: exchange returned empty token");
      } catch (err) {
        log(`dianshu playwright-login: code exchange failed: ${err?.message ?? err}`);
      }
    }
    throw new BrowserLoginError(
      "timeout",
      pendingCode
        ? "等待站点 token 超时，授权码兜底兑换也未成功（请重试或手动绑定 localStorage token）"
        : "等待浏览器登录完成超时",
    );
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
    // 关窗失败不影响结果（token 已拿到时尤其）。
    try { await browser.close(); } catch { /* ignore */ }
  }
}
