/**
 * dsh-dianshu-market — 知识库（knowhere / test-lib）API 客户端
 * API client for the Dianshu knowledge-base product ("knowhere").
 *
 * 逆向依据（2026-11-30 实测，前端包 assets/index-DkPBbGH4.js）：
 * Reverse-engineered from the deployed SPA bundle (verified live):
 *  - Base：`${site}/api/v1`（同源）
 *  - 鉴权：`Authorization: Bearer <knowhere_session_token>`
 *    ——localStorage 键 knowhere_session_token，与主站 token 是【两套凭据】
 *  - 检索：POST /retrieval/query {query, namespace|kb_id, top_k}
 *  - 会话校验：GET /sso/casdoor/session
 *  - MCP 接入配置：POST /mcp/endpoints {namespace|kb_id} → {path}
 * Base is same-origin `/api/v1`; auth is a Bearer session token that is
 * separate from the main-site token; retrieval hits are what gets billed.
 *
 * 本文件保持零宿主依赖（可独立单测）；fetch/超时注入形态与
 * lib/client.js 一致，方便测试复用同一套替身习惯。
 * Host-free module; injectable fetch mirrors lib/client.js conventions.
 */

import { DEFAULT_TIMEOUT_MS } from "./client.js";

/** 知识库测试环境默认站点 / default KB site (test environment). */
export const DEFAULT_LIB_BASE_URL = "https://test-lib.dianshudata.com";

/**
 * 知识库 API 错误：带 HTTP 状态码，401/403 会被工具层翻译成
 * 「请重新登录知识库」。上游错误体常见 {detail|message|error}。
 * KB API error carrying the HTTP status for auth mapping.
 */
export class LibApiError extends Error {
  /**
   * @param {string} message 文案 / message
   * @param {number} [status] HTTP 状态码 / status code
   * @param {number} [code] 响应体里的业务码（若有）/ body code
   */
  constructor(message, status, code) {
    super(message);
    this.name = "LibApiError";
    this.status = status;
    this.code = code;
  }
}

/**
 * 从错误响应体里尽力抠一句人话（detail/message/error/msg 轮询）。
 * Extract a human message from an error body, best effort.
 * @param {unknown} body 解析后的 JSON 或文本 / parsed json or raw text
 * @returns {string}
 */
function bodyMessage(body) {
  if (body === null || body === undefined) return "";
  if (typeof body === "string") return body.slice(0, 300);
  if (typeof body === "object") {
    for (const k of ["detail", "message", "error", "msg", "error_description"]) {
      const v = body[k];
      if (typeof v === "string" && v) return v.slice(0, 300);
    }
    try {
      return JSON.stringify(body).slice(0, 300);
    } catch {
      return "";
    }
  }
  return String(body).slice(0, 300);
}

/**
 * 创建知识库客户端。
 * Create the KB client.
 *
 * @param {object} deps
 * @param {() => string} [deps.getBaseURL] 站点地址（volatile 配置现读）
 * @param {() => Promise<string>} deps.getToken 会话 token（异步！调用方必须 await）
 * @param {typeof globalThis.fetch} [deps.fetchImpl] fetch 替身 / injectable fetch
 * @param {() => number} [deps.getTimeoutMs] 单请求超时 / per-request timeout
 * @param {(msg:string)=>void} [deps.log] 日志（绝不落 token）/ logger, never logs tokens
 * @returns {Record<string, (...a:any[]) => Promise<any>>}
 */
export function createLibClient({
  getBaseURL = () => DEFAULT_LIB_BASE_URL,
  getToken,
  fetchImpl = globalThis.fetch,
  getTimeoutMs = () => DEFAULT_TIMEOUT_MS,
  log = () => {},
}) {
  /**
   * 统一请求：Bearer 头 + JSON + 超时（覆盖 body 解析，对齐主站客户端教训）。
   * One request path: Bearer header, JSON, timeout spanning body parse.
   * @param {string} method HTTP 方法 / verb
   * @param {string} path /api/v1 之下的路径 / path under /api/v1
   * @param {object} [opts]
   * @param {unknown} [opts.body] JSON 请求体 / JSON body
   * @param {Record<string,string>} [opts.query] 查询参数 / query params
   * @param {AbortSignal} [opts.signal] 外部取消 / external abort
   * @param {string} [opts.errPrefix] 错误前缀 / error message prefix
   * @returns {Promise<any>} 解析后的 JSON / parsed JSON
   */
  async function request(method, path, { body, query, signal, errPrefix = "知识库请求失败" } = {}) {
    const token = await getToken();
    const url = new URL(`/api/v1${path}`, getBaseURL());
    for (const [k, v] of Object.entries(query ?? {})) {
      if (v !== undefined && v !== null && v !== "") url.searchParams.set(k, String(v));
    }
    const headers = {
      accept: "application/json",
      "content-type": "application/json",
    };
    // 知识库用 Bearer（主站用自定义 token 头）——两套凭据互不通用。
    // KB auth is Bearer session token, NOT the main-site `token:` header.
    if (token) headers.authorization = `Bearer ${token}`;

    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), Number(getTimeoutMs()) || DEFAULT_TIMEOUT_MS);
    const onOuterAbort = () => ctrl.abort();
    if (signal) {
      if (signal.aborted) {
        clearTimeout(timer);
        throw new Error(`${errPrefix}: 已取消`);
      }
      signal.addEventListener("abort", onOuterAbort, { once: true });
    }
    try {
      const resp = await fetchImpl(url.toString(), {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: ctrl.signal,
      });
      let json = null;
      try {
        json = await resp.json();
      } catch {
        json = null;
      }
      if (resp.status !== 200) {
        // 401/403 带 code，工具层据此提示重新登录；其余原样抛出。
        // 401/403 keep the status for the auth mapping in lib-tools.
        throw new LibApiError(
          `${errPrefix}: HTTP ${resp.status} ${bodyMessage(json ?? resp.statusText)}`.trim(),
          resp.status,
          json?.code,
        );
      }
      return json;
    } catch (err) {
      if (err instanceof LibApiError) throw err;
      if (err?.name === "AbortError") throw new Error(`${errPrefix}: 请求超时`);
      throw new Error(`${errPrefix}: ${err?.message ?? err}`);
    } finally {
      clearTimeout(timer);
      if (signal) signal.removeEventListener("abort", onOuterAbort);
    }
  }

  return {
    /** 会话校验（登录态/绑定时用）；未登录时上游多半 401。
     * Session probe — the authoritative "is the KB token alive" check. */
    session: (signal) => request("GET", "/sso/casdoor/session", { signal, errPrefix: "获取知识库会话失败" }),

    /** 我的知识库列表 / my namespaces */
    listNamespaces: (signal) => request("GET", "/namespaces", { signal, errPrefix: "获取知识库列表失败" }),

    /** 公开知识库列表 / public namespaces */
    listPublicNamespaces: (signal) =>
      request("GET", "/namespaces/public", { signal, errPrefix: "获取公开知识库列表失败" }),

    /** 单库统计（文档数/词元数/检索命中/计费）/ per-KB stats */
    namespaceStats: (ns, signal) =>
      request("GET", `/namespaces/${encodeURIComponent(ns)}/stats`, { signal, errPrefix: `获取知识库「${ns}」统计失败` }),

    /** 单库检索趋势（默认 30 天）/ stats trend */
    retrievalTrend: (ns, days = 30, signal) =>
      request("GET", `/namespaces/${encodeURIComponent(ns)}/retrieval-stats-trend`, {
        query: { days },
        signal,
        errPrefix: `获取知识库「${ns}」趋势失败`,
      }),

    /** 单库检索历史（计费明细）/ retrieval history (billing rows) */
    retrievalHistory: (ns, { page = 1, pageSize = 20, signal } = {}) =>
      request("GET", `/namespaces/${encodeURIComponent(ns)}/retrieval-history`, {
        query: { page, page_size: pageSize },
        signal,
        errPrefix: `获取知识库「${ns}」检索历史失败`,
      }),

    /** 账号级用量汇总 / account-level usage */
    usage: (signal) => request("GET", "/namespaces/usage", { signal, errPrefix: "获取知识库用量失败" }),

    /** 账号级检索流水 / account-level retrieval records */
    usageRetrievals: ({ page = 1, pageSize = 20, signal } = {}) =>
      request("GET", "/namespaces/usage/retrievals", {
        query: { page, page_size: pageSize },
        signal,
        errPrefix: "获取知识库检索流水失败",
      }),

    /** 公开库文档列表 / documents of a public KB */
    publicDocuments: (ns, { page = 1, pageSize = 20, signal } = {}) =>
      request("GET", `/namespaces/public/${encodeURIComponent(ns)}/documents`, {
        query: { page, page_size: pageSize },
        signal,
        errPrefix: `获取公开知识库「${ns}」文档列表失败`,
      }),

    /** 公开库单文档 / one public document */
    publicDocument: (ns, docId, signal) =>
      request("GET", `/namespaces/public/${encodeURIComponent(ns)}/documents/${encodeURIComponent(docId)}`, {
        signal,
        errPrefix: `获取文档 ${docId} 失败`,
      }),

    /** 公开库文档词元（chunks）/ document chunks */
    publicDocumentChunks: (ns, docId, { page = 1, pageSize = 20, signal } = {}) =>
      request("GET", `/namespaces/public/${encodeURIComponent(ns)}/documents/${encodeURIComponent(docId)}/chunks`, {
        query: { page, page_size: pageSize },
        signal,
        errPrefix: `获取文档 ${docId} 词元失败`,
      }),

    /** 我的库文档列表 / documents of my own KB (auth: owner session) */
    documents: ({ namespace, kbId, page = 1, pageSize = 20, signal } = {}) =>
      request("GET", "/documents", {
        query: { namespace, kb_id: kbId, page, page_size: pageSize },
        signal,
        errPrefix: "获取文档列表失败",
      }),

    /**
     * 检索（命中才计费）——Agent 的主使用路径。
     * Retrieval query: only HIT tokens are billed (product doctrine).
     * @param {{query:string, namespace?:string, kbId?:string, topK?:number, signal?:AbortSignal}} p
     */
    retrieve: ({ query, namespace, kbId, topK = 5, signal }) =>
      request("POST", "/retrieval/query", {
        body: { query, top_k: topK, ...(namespace ? { namespace } : {}), ...(kbId ? { kb_id: kbId } : {}) },
        signal,
        errPrefix: "知识库检索失败",
      }),

    /**
     * 生成该库的 MCP 接入配置（地址自带凭据，前半段定位库、
     * 后半段定位计费账号——展示时提醒用户别外传）。
     * Mint the MCP endpoint for a KB; the URL embeds credentials.
     * @param {{namespace?:string, kbId?:string, signal?:AbortSignal}} p
     */
    mcpEndpoint: ({ namespace, kbId, signal }) =>
      request("POST", "/mcp/endpoints", {
        body: namespace ? { namespace } : { kb_id: kbId },
        signal,
        errPrefix: "获取知识库 MCP 配置失败",
      }),
  };
}
