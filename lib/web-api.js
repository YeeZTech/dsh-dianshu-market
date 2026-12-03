/**
 * dsh-dianshu-market — 设置页登录卡片的服务端桥（bridge routes）
 * Server-side bridge for the in-page sign-in card.
 *
 * 背景：DSH 的插件配置页（浏览器侧）不能直接碰 Node 侧的
 * credentials/网络栈，官方先例（dsh-free-search）是插件在宿主
 * webServer 上注册一组 `/api/<ns>-*` 精确路由，页面用 fetch 调。
 * Context: the plugin settings page (browser side) cannot reach Node-side
 * credentials or network; the precedent is a set of exact `/api/...`
 * routes registered on the host webServer, called via fetch from the page.
 *
 * 本文件保持【零宿主依赖】：只依赖传入的 tokens/client 抽象，
 * 因此可以完全脱离 DSH 独立单测（node --test）。
 * Host-free by design — takes tokens/client abstractions so it is fully
 * unit-testable outside DSH.
 *
 * 安全姿态（对齐 free-search 的精简版）：
 *  - 仅接受 POST（防浏览器表单/预检意外触发；status 也走 POST 体为空）
 *  - 拒绝跨站请求（sec-fetch-site: cross-site）
 *  - Origin 头存在时必须与 Host 一致（防 confused deputy）
 *  - Host 为回环地址时，来源 socket 也必须是回环地址
 * Security posture (trimmed from the free-search precedent): POST only,
 * cross-site rejected, Origin must match Host, loopback hosts require
 * loopback peers.
 */
import { makeConfigHandler } from "./config-api.js";

/** 主站桥路由前缀 / market bridge route prefix. */
export const BRIDGE_PREFIX = "/api/dianshu-bridge";

/** 知识库桥路由前缀 / KB bridge route prefix. */
export const LIB_BRIDGE_PREFIX = "/api/dianshu-lib-bridge";

/** JSON 请求体上限：token 粘贴场景 64KB 足够 / request body cap. */
const MAX_JSON_BODY_BYTES = 64 * 1024;

/**
 * 写 JSON 响应 / write a JSON response.
 * @param {{writeHead:(code:number,headers:object)=>void,end:(s:string)=>void}} res Node ServerResponse（或测试替身）
 * @param {number} code HTTP 状态码 / status code
 * @param {unknown} body 可 JSON 化的响应体 / JSON-able payload
 */
export function writeJson(res, code, body) {
  const payload = JSON.stringify(body);
  res.writeHead(code, {
    "content-type": "application/json; charset=utf-8",
    "referrer-policy": "no-referrer",
  });
  res.end(payload);
}

/**
 * 读取并解析 JSON 请求体；超限或非法返回 undefined。
 * Read + parse the JSON body; oversized/malformed → undefined.
 * @param {AsyncIterable<Buffer|string>} req 请求流 / readable stream
 * @returns {Promise<unknown|undefined>}
 */
export async function readJsonBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    const buffer = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
    size += buffer.length;
    if (size > MAX_JSON_BODY_BYTES) return undefined;
    chunks.push(buffer);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    return undefined;
  }
}

/** 回环主机名集合 / loopback hostnames. */
function isLoopbackHostname(hostname) {
  const h = String(hostname || "").toLowerCase();
  return h === "localhost" || h === "127.0.0.1" || h === "::1" || h.startsWith("127.");
}

/** 回环来源地址判定（含 IPv4-mapped IPv6）/ loopback peer check. */
function isLoopbackAddress(address) {
  const a = String(address || "");
  return a === "::1" || a.startsWith("127.") || a.startsWith("::ffff:127.");
}

/**
 * 请求是否允许通过（本地桥接安全闸）。
 * Whether the bridge request is allowed.
 * @param {{headers:Record<string,string|undefined>,socket?:{remoteAddress?:string}}} req
 * @returns {boolean}
 */
export function isBridgeRequestAllowed(req) {
  // 跨站发起一律拒绝（防 CSRF 式误用）/ reject cross-site fetches.
  if (req.headers?.["sec-fetch-site"] === "cross-site") return false;
  const host = req.headers?.host;
  if (typeof host !== "string" || host.length === 0) return false;
  const origin = req.headers?.origin;
  if (origin !== undefined) {
    try {
      // Origin 的 host 部分必须与请求 Host 一致 / origin authority must match host.
      if (new URL(origin).host !== host) return false;
    } catch {
      return false;
    }
  }
  // Host 形如 127.0.0.1:port / localhost:port 时取主机名比对回环。
  // Extract hostname (strip :port) for the loopback checks.
  const hostName = host.replace(/^\[[^\]]+\]$/, (m) => m.slice(1, -1)).replace(/:\d+$/, "");
  if (isLoopbackHostname(hostName)) {
    return isLoopbackAddress(req.socket?.remoteAddress);
  }
  // 非回环（局域网直连）：Origin 与 Host 一致即放行；无 Origin 头
  // （非浏览器直连）也放行——webServer 本身只监听本机/受控网络。
  // Non-loopback host: same-origin (or header-less direct) requests pass.
  return true;
}

/**
 * 生成四条桥接路由：status / bind / logout / browser-login。
 * Build the four bridge routes: status / bind / logout / browser-login.
 *
 * @param {object} deps 依赖注入 / injected dependencies
 * @param {{status:()=>Promise<{configured:boolean}>,read:()=>Promise<string|undefined>,set:(t:string)=>Promise<unknown>,clear:()=>Promise<unknown>,mask:(t:string)=>string}} deps.tokens
 *   token 存储（lib/token-store.js 形状）/ token store
 * @param {{getUserInfo:(signal?:AbortSignal)=>Promise<any>}} deps.client
 * 典枢 API 客户端（lib/client.js 形状）/ Dianshu API client
 * @param {(msg:string)=>void} [deps.log] 日志器 / logger
 * @param {(opts:{signal?:AbortSignal,log?:(m:string)=>void})=>Promise<string>} [deps.browserLoginImpl]
 * 全自动登录实现（lib/browser-login.js 的 browserLogin）；缺省则路由报 unsupported。
 *   Fully-automated login implementation; route reports unsupported without it.
 * @param {Array<{rowId:string,schema:any}>} [deps.configRows]
 * 组件配置行（各行的 Config schema）；提供则挂 /config 路由。
 *   Component rows for the /config endpoint; route absent without it.
 * @param {()=>any} [deps.getConfigEditor] 惰性取 configEditor 缝 / lazy configEditor seam
 * @returns {Array<{kind:"exact",path:string,handler:(req:any,res:any)=>Promise<void>}>} webServer 路由表
 */
export function makeBridgeRoutes({ tokens, client, log = () => {}, browserLoginImpl = null, configRows = null, getConfigEditor = null }) {
  return buildBridge({
    prefix: BRIDGE_PREFIX,
    tokens,
    log,
    browserLoginImpl,
    configRows,
    getConfigEditor,
    // 主站校验 = getUserInfo；昵称取 userName，账号取 dsUserNo/userNo。
    // Market verify: getUserInfo envelope.
    verify: async () => {
      const info = await client.getUserInfo();
      return { nickname: info?.userName ?? null, userNo: info?.dsUserNo ?? info?.userNo ?? null };
    },
  });
}

/**
 * 知识库桥接路由（/api/dianshu-lib-bridge/*）——同一套骨架，
 * 校验函数换成 lib 的 session()，展示字段取会话主体名字。
 * KB bridge routes: same skeleton, session()-based verification.
 *
 * @param {object} deps
 * @param {any} deps.tokens 知识库 token 存储（lib-token 键）/ KB token store
 * @param {{session:(signal?:AbortSignal)=>Promise<any>}} deps.client 知识库客户端
 * @param {(msg:string)=>void} [deps.log]
 * @param {(opts?:any)=>Promise<string>} [deps.browserLoginImpl]
 * @returns {Array<object>} webServer 路由表 / route table
 */
export function makeLibBridgeRoutes({ tokens, client, log = () => {}, browserLoginImpl = null }) {
  return buildBridge({
    prefix: LIB_BRIDGE_PREFIX,
    tokens,
    log,
    browserLoginImpl,
    // 知识库校验 = GET /sso/casdoor/session；名字字段形态未知，
    // 候选键轮询（防御式，与 lib-tools 同一姿态）。
    // KB verify: session probe; name key shape is undocumented, probe.
    verify: async () => {
      const sess = await client.session();
      const src = (sess && typeof sess.data === "object" && sess.data) || sess || {};
      const nickname =
        src.nickname ?? src.name ?? src.username ?? src.user ?? src.display_name ?? null;
      return { nickname, userNo: src.id ?? src.user_id ?? null };
    },
  });
}

/**
 * 桥接路由通用工厂：守卫 + 四个端点 + 浏览器登录单例流程。
 * Shared bridge factory: guards, four endpoints, login-flow singleton.
 * @param {object} cfg
 * @param {string} cfg.prefix 路由前缀 / route prefix
 * @param {any} cfg.tokens
 * @param {(msg:string)=>void} cfg.log
 * @param {(()=>Promise<{nickname:any,userNo:any}>)|null} cfg.verify 远端校验 / remote probe
 * @param {any} cfg.browserLoginImpl
 * @returns {Array<object>}
 */
function buildBridge({ prefix, tokens, log, browserLoginImpl, verify, configRows = null, getConfigEditor = null }) {
  /** 统一守卫：POST + 本地闸 / shared guard: POST + local-origin gate. */
  const guard = (req, res) => {
    if (!isBridgeRequestAllowed(req)) {
      writeJson(res, 403, { ok: false, code: "origin-rejected", message: "requests must come from the local host" });
      return false;
    }
    if (req.method !== "POST") {
      writeJson(res, 405, { ok: false, code: "method-not-allowed", message: `method not allowed: ${req.method ?? ""}` });
      return false;
    }
    return true;
  };

  /**
   * 登录态查询：configured=false，或 configured=true + 昵称（校验失败标 stale）。
   * Status: not-configured, or configured + nickname (stale=true if verify fails).
   */
  async function status() {
    const s = await tokens.status();
    if (!s?.configured) return { ok: true, value: { configured: false } };
    try {
      const who = await verify();
      return {
        ok: true,
        value: {
          configured: true,
          stale: false,
          nickname: who?.nickname ?? null,
          userNo: who?.userNo ?? null,
          tokenMask: tokens.mask(await tokens.read()),
        },
      };
    } catch (err) {
      log(`bridge status verify failed: ${err?.message ?? err}`);
      // token 存在但已失效：卡片提示重新绑定，不清除（用户可能只是断网）。
      // Token present but unverifiable: flag stale, keep it (may be offline).
      return { ok: true, value: { configured: true, stale: true, nickname: null, tokenMask: tokens.mask(await tokens.read()) } };
    }
  }

  /**
   * 绑定：写入 → 远端校验 → 失败回滚（与 dianshu_login bind 同一姿态）。
   * Bind: store → verify → rollback on failure (same posture as the tool).
   */
  async function bind(body) {
    const token = typeof body?.token === "string" ? body.token.trim() : "";
    if (!token) return { ok: false, code: "token-required", message: "token 不能为空 / token is required" };
    try {
      await tokens.set(token);
    } catch (err) {
      return { ok: false, code: "store-failed", message: err?.message ?? String(err) };
    }
    try {
      return { ok: true, value: await verify() };
    } catch (err) {
      // 校验失败回滚，避免留下坏 token / rollback so a bad token never sticks.
      await tokens.clear().catch(() => {});
      return {
        ok: false,
        code: "verify-failed",
        message: `token 校验失败，已撤销：${err?.message ?? err} / verification failed, rolled back`,
      };
    }
  }

  /** 退出：清除本地 token / sign out: clear local token. */
  async function logout() {
    await tokens.clear();
    return { ok: true, value: { cleared: true } };
  }

  // ---- 全自动浏览器登录：单例后台流程，页面按钮 start 后轮询 status。
  // ---- Fully-automated browser login: one background flow singleton;
  // the card button starts it, then polls status until done/failed.
  let flow = { state: "idle", message: null, code: null };
  let flowCtrl = null;

  /** 后台执行：browserLogin → bind(校验+回滚)。绝不并发；cancel 后迟到结果丢弃。
   * Runs the flow once; a late token after cancel is discarded. */
  async function runFlow() {
    flow = { state: "running", message: null, code: null };
    const myCtrl = new AbortController();
    flowCtrl = myCtrl;
    try {
      const token = await browserLoginImpl({ signal: myCtrl.signal, log });
      // cancel/新流程已接管：迟到的 token 不写库。
      // Cancelled or superseded: drop the late token, never store it.
      if (flowCtrl !== myCtrl || myCtrl.signal.aborted) return;
      const result = await bind({ token });
      if (flowCtrl !== myCtrl || myCtrl.signal.aborted) return;
      flow = result.ok
        ? { state: "done", message: result.value?.nickname ?? null, code: null }
        : { state: "failed", message: result.message ?? "bind failed", code: result.code ?? null };
    } catch (err) {
      if (flowCtrl !== myCtrl) return; // 已被 cancel 重置 / cancel already reset state
      flow = {
        state: "failed",
        message: err?.message ?? String(err),
        code: err?.code ?? null,
      };
      log(`bridge browser-login failed (${err?.code ?? "?"}): ${err?.message ?? err}`);
    } finally {
      if (flowCtrl === myCtrl) flowCtrl = null;
    }
  }

  /** 路由动作分发 / action dispatch for /browser-login. */
  function browserLoginAction(action) {
    if (!browserLoginImpl) {
      return { ok: false, code: "unsupported", message: "browser login not wired" };
    }
    if (action === "start") {
      // 已在跑就幂等返回 running，不开第二个窗口。 Idempotent while running.
      if (flow.state === "running") return { ok: true, state: "running" };
      runFlow().catch(() => {}); // fire-and-forget；状态经 status 观测
      return { ok: true, state: "running" };
    }
    if (action === "status") {
      return { ok: true, state: flow.state, message: flow.message, code: flow.code };
    }
    if (action === "cancel") {
      if (flow.state === "running") {
        flowCtrl?.abort();
        flow = { state: "idle", message: null, code: null };
      }
      return { ok: true, state: "idle" };
    }
    return { ok: false, code: "bad-action", message: `unknown action: ${String(action)}` };
  }

  const routes = [
    {
      kind: "exact",
      path: `${prefix}/status`,
      handler: async (req, res) => {
        if (!guard(req, res)) return;
        writeJson(res, 200, await status());
      },
    },
    {
      kind: "exact",
      path: `${prefix}/bind`,
      handler: async (req, res) => {
        if (!guard(req, res)) return;
        const body = await readJsonBody(req);
        if (body === undefined) {
          writeJson(res, 400, { ok: false, code: "bad-request", message: "malformed or oversized JSON body" });
          return;
        }
        writeJson(res, 200, await bind(body));
      },
    },
    {
      kind: "exact",
      path: `${prefix}/logout`,
      handler: async (req, res) => {
        if (!guard(req, res)) return;
        writeJson(res, 200, await logout());
      },
    },
    {
      kind: "exact",
      path: `${prefix}/browser-login`,
      handler: async (req, res) => {
        if (!guard(req, res)) return;
        const body = await readJsonBody(req);
        if (body === undefined) {
          writeJson(res, 400, { ok: false, code: "bad-request", message: "malformed or oversized JSON body" });
          return;
        }
        writeJson(res, 200, browserLoginAction(body?.action));
      },
    },
  ];

  // 组件配置桥（仅市场行挂载，服务全部三行）；未接线时路由不存在。
  // Component-config bridge (mounted on the market row only, serving all
  // rows); the route simply does not exist without wiring.
  if (Array.isArray(configRows) && configRows.length > 0) {
    const handleConfig = makeConfigHandler({ rows: configRows, getConfigEditor, log });
    routes.push({
      kind: "exact",
      path: `${prefix}/config`,
      handler: async (req, res) => {
        if (!guard(req, res)) return;
        const body = await readJsonBody(req);
        if (body === undefined) {
          writeJson(res, 400, { ok: false, code: "bad-request", message: "malformed or oversized JSON body" });
          return;
        }
        writeJson(res, 200, await handleConfig(body));
      },
    });
  }

  return routes;
}
