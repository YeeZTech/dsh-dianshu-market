/**
 * 典枢数据平台 HTTP 客户端（Node 版）
 * Dianshu data-platform HTTP client (Node port).
 *
 * 逐端点封装站点线上协议：请求头、请求体、错误判定都严格按
 * 服务端实际行为实现，并有真实字节级回归测试兜底。
 * Endpoint-by-endpoint wrapper of the live site protocol: headers,
 * bodies and error semantics follow the server's actual behaviour,
 * backed by byte-level regression fixtures.
 *
 * 注意 / Note:
 * - 本模块不 import 任何 DSH 宿主包，纯 Node（可在宿主外用 node:test 直测）。
 *   No DSH host imports here — pure Node, unit-testable outside the app.
 * - 认证只需要一个 token（网站 localStorage 里的 token 值），以
 *   `token: <值>` 请求头发送（部分子网关另要求 Cookie 携带，见 gatewayAuth）。
 *   Auth needs only the site token, sent as the `token` header
 *   (the data-api gateway additionally carries it as a Cookie).
 */

import { activeEnv, siteBase } from "./env.js";

// ── 常量 / Constants ─────────────────────────────────────────────

/**
 * 生产主 API 域名（仅作兼容常量；运行期默认值走 activeEnv().api）。
 * Production API base kept for backwards-compatible imports — the live default
 * now comes from the active environment preset.
 */
export const DEFAULT_API_BASE = "https://api.dianshudata.com";

/**
 * 生产数据 API 子网关（兼容常量，同样以 activeEnv() 为准）。
 * Production data-API gateway, kept as a compatible constant.
 */
export const DATA_API_GATEWAY = "https://data-api.dianshudata.com";

/**
 * 统一 User-Agent。站点固定为 macOS Chrome UA，服务端部分接口会做
 * UA / Referer 校验，移植时保持原值以避免行为漂移。
 * Fixed browser UA — the platform validates UA/Referer on some routes,
 * so we keep the exact official UA value to avoid behavioral drift.
 */
export const USER_AGENT =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36";

/** 单个请求默认超时（毫秒）/ Default per-request timeout in ms. */
export const DEFAULT_TIMEOUT_MS = 30_000;

// ── 错误类型 / Error type ────────────────────────────────────────

/**
 * 典枢 API 错误：统一携带 HTTP 状态码与业务 resultCode，
 * 上层（tools.js）据此区分「登录过期」与「普通业务失败」。
 * Dianshu API error carrying HTTP status + business resultCode so the
 * tool layer can distinguish "session expired" from plain failures.
 */
export class DianshuApiError extends Error {
  /**
   * @param {string} message 错误信息（面向模型的中文提示）/ error message
   * @param {object} [meta] 附加信息 / optional metadata
   * @param {number} [meta.status]   HTTP 状态码 / HTTP status code
   * @param {number} [meta.code] 业务 resultCode（非 100 即失败）/ business code
   */
  constructor(message, meta = {}) {
    super(message);
    this.name = "DianshuApiError";
    this.status = meta.status; // HTTP 状态码 / HTTP status
    this.code = meta.code; // 业务码 / business resultCode
  }
}

// ── 客户端工厂 / Client factory ─────────────────────────────────

/**
 * 创建典枢客户端。所有依赖都以函数注入（而不是固定值），
 * 这样配置热更新（volatile 字段）与单元测试都能自然工作。
 * Create a Dianshu client. Every dependency is injected as a getter so
 * live config updates (volatile fields) and unit tests both work.
 *
 * @param {object} opts
 * @param {() => string} [opts.getApiBase] 返回当前主 API 域名 / live API base
 * @param {() => Promise<string>|string} opts.getToken 返回当前 token / live token
 * @param {typeof globalThis.fetch} [opts.fetchImpl] 注入 fetch（测试用）/ injectable fetch
 * @param {() => number} [opts.getTimeoutMs] 返回当前超时 / live timeout
 * @param {(msg: string) => void} [opts.log] 调试日志回调 / debug logger
 * @returns {DianshuClient}
 */
export function createClient(opts) {
  const {
    getApiBase = () => activeEnv().api,
    getToken,
    fetchImpl = (...a) => globalThis.fetch(...a),
    getTimeoutMs = () => DEFAULT_TIMEOUT_MS,
    log = () => {},
  } = opts;

  /**
   * 组装公共请求头（站点线上实测口径）。
   * Build common request headers.
   * token 头由调用方在拿到异步凭据后补上（见 request 内）。
   * The token header is appended by the caller once the (async)
   * credential has been read — see request() below.
   * @returns {Record<string,string>}
   */
  function buildHeaders() {
    return {
      // 全站接口都按 JSON 处理 / every endpoint speaks JSON
      "Content-Type": "application/json",
      "User-Agent": USER_AGENT,
      // Origin/Referer 是站点校验项，跟着当前环境走（测试环境必须换成 test 站点）
      Origin: siteBase(),
      Referer: `${siteBase()}/`,
      Accept: "application/json, text/plain, */*",
    };
  }

  /**
   * 底层请求：POST JSON → 解析信封 → resultCode!==100 抛业务错误。
   * Low-level request: POST JSON → parse envelope → throw unless resultCode 100.
   *
   * @param {string} url 完整 URL / absolute URL
   * @param {object|null} body 请求体（null 表示空 body）/ JSON body or null
   * @param {object} [options]
   * @param {boolean} [options.auth=true] 是否带认证 / send token?
   * @param {AbortSignal} [options.signal] 外部取消信号 / caller abort signal
   * @param {string} [options.errPrefix="请求失败"] 业务错误前缀 / error message prefix
   * @param {boolean} [options.gatewayAuth=false] data-api 子网关鉴权形态：
   * 同时发【token: <真值> 头】+【Cookie: token=<值>】双通道。
   * 官方客户端在该网关传空 header + 完整浏览器 cookie 集，
   * 但插件只持有 localStorage 的 token、没有全套 cookie——线上实测
   *   「空头+单 cookie」被网关 401，「真值 token 头」通道可用（与主站同款
   * 鉴权）。故取两通道的超集，任一被识别即通过。
   *   Gateway auth = real `token` header PLUS Cookie fallback (superset of
   *   the official empty-header + full-cookie-set, which needs cookies we don't hold).
   * @returns {Promise<any>} 已拆信封的 data（graphql 例外，见下）/ unwrapped data
   */
  async function request(url, body, options = {}) {
    const { auth = true, signal, errPrefix = "请求失败", gatewayAuth = false } = options;

    // getToken 可能是 async（凭据存储读取）——统一先落值。
    // getToken may be async (credential store read) — await it once here.
    const token = auth ? await maybePromise(getToken()) : "";
    const headers = buildHeaders();
    if (gatewayAuth) {
      if (token) {
        headers.token = token;
        headers.Cookie = `token=${token}`;
      }
    } else if (auth && token) {
      // 关键：典枢主站认证走自定义 token 头（不是 Authorization）。
      // Key: the main site authenticates via a custom `token` header.
      headers.token = token;
    }

    // 超时与外部取消合并：任一触发即中断 fetch。
    // Merge timeout + caller cancellation: either one aborts the fetch.
    const timeout = getTimeoutMs() || DEFAULT_TIMEOUT_MS;
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(new Error("timeout")), timeout);
    const onAbort = () => ac.abort(signal?.reason);
    if (signal) {
      if (signal.aborted) {
        clearTimeout(timer);
        throw new DianshuApiError("请求已取消 / request cancelled");
      }
      signal.addEventListener("abort", onAbort, { once: true });
    }

    let resp;
    try {
      // body 为 null 时发送空请求体（服务端接受空 JSON 体的口径）。
      // When body is null send no payload — matches the server's nil-body semantics.
      resp = await fetchImpl(url, {
        method: "POST",
        headers,
        body: body === null || body === undefined ? undefined : JSON.stringify(body),
        signal: ac.signal,
      });

      // 严格 200 判定；
      // 204/3xx 即便 resp.ok 也按错误处理（服务端实际语义）。
      // Strict status!=200 check, strict (resp.ok would accept 204/206).
      if (resp.status !== 200) {
        throw new DianshuApiError(
          `${errPrefix}: HTTP ${resp.status}`,
          { status: resp.status },
        );
      }

      // 超时覆盖到响应体解析（v0.6.0 修复：旧版在 fetch 返回即撤表，
      // 慢速 body 可能无限挂起）。Timer now spans body parsing too, so a slow
      // stream can't outlive the timeout budget.
      let json;
      try {
        json = await resp.json();
      } catch (err) {
        if (err?.name === "AbortError") {
          throw new DianshuApiError(`${errPrefix}: 请求超时（${timeout}ms）/ timed out`);
        }
        throw new DianshuApiError(`${errPrefix}: 响应不是合法 JSON / invalid JSON body`);
      }
      return json;
    } catch (err) {
      if (err instanceof DianshuApiError) throw err;
      // 网络层失败 / fetch 被中断：统一包装成业务可读错误。
      // Network-level failure or abort — wrap into a readable error.
      if (err?.name === "AbortError") {
        throw new DianshuApiError(`${errPrefix}: 请求超时（${timeout}ms）/ timed out`);
      }
      throw new DianshuApiError(`${errPrefix}: ${err?.message ?? String(err)}`);
    } finally {
      clearTimeout(timer);
      if (signal) signal.removeEventListener("abort", onAbort);
    }
  }

  /**
   * 拆标准信封：{resultCode, resultDesc, data, page?}。
   * Unwrap the standard envelope: {resultCode, resultDesc, data, page?}.
   *
   * @param {any} json 原始响应 / raw json
   * @param {string} errPrefix 业务错误前缀 / error prefix
   * @returns {{data:any, page:object|undefined}}
   */
  function unwrap(json, errPrefix) {
    if (json?.resultCode !== 100) {
      throw new DianshuApiError(
        `${errPrefix}: ${json?.resultDesc ?? "未知错误"}`,
        { code: json?.resultCode },
      );
    }
    return { data: json.data, page: json.page };
  }

  // ── 具体端点 / Endpoints ──

  return /** @lends DianshuClient */ {
    /**
     * 当前用户信息（登录态探针）。
     * Current user info — doubles as the login-state probe.
     * POST {base}/login/getUserInfo，空 body。
     * @param {AbortSignal} [signal]
     * @returns {Promise<object>} UserInfo 原始对象 / raw UserInfo
     */
    async getUserInfo(signal) {
      const json = await request(`${apiBase()}/login/getUserInfo`, null, {
        signal,
        errPrefix: "获取用户信息失败",
      });
      return unwrap(json, "获取用户信息失败").data ?? null;
    },

    /**
     * 钱包余额。POST {base}/system/wallet/balance，空 body。
     * Wallet balance.
     * @param {AbortSignal} [signal]
     * @returns {Promise<object|null>} {available,frozen,profit,withDrawable}
     */
    async getWalletBalance(signal) {
      const json = await request(`${apiBase()}/system/wallet/balance`, null, {
        signal,
        errPrefix: "获取钱包余额失败",
      });
      return unwrap(json, "获取钱包余额失败").data ?? null;
    },

    /**
     * 钱包交易明细（分页）。
     * Wallet transaction history (paged).
     * POST {base}/system/wallet/order_list {pageNo,pageSize}
     * 注意：该接口的 data 直接是数组，page 在信封顶层。
     * Note: data is the array itself; page info sits on the envelope root.
     * @param {{pageNo:number,pageSize:number}} p
     * @param {AbortSignal} [signal]
     * @returns {Promise<{data:object[],page:object}>}
     */
    async listWalletTransactions({ pageNo, pageSize }, signal) {
      const json = await request(
        `${apiBase()}/system/wallet/order_list`,
        { pageNo, pageSize },
        { signal, errPrefix: "获取钱包交易明细失败" },
      );
      const { data, page } = unwrap(json, "获取交易明细失败");
      return { data: data ?? [], page: page ?? {} };
    },

    /**
     * 已购任务列表（订单 / 下载共用同一后端接口）。
     * Purchased task list (shared by orders & downloads views).
     * POST {base}/system/task/taskList {pageNo,pageSize[,orderCode]}
     * @param {{pageNo:number,pageSize:number,orderCode?:string}} p
     * @param {AbortSignal} [signal]
     * @returns {Promise<object[]>} TaskItem[]
     */
    async listTasks({ pageNo, pageSize, orderCode }, signal) {
      const body = { pageNo, pageSize };
      // orderCode 有值才带上（服务端按字段存在与否过滤）。
      // Only attach orderCode when set — same key as the task-code query.
      if (orderCode) body.orderCode = orderCode;
      const json = await request(`${apiBase()}/system/task/taskList`, body, {
        signal,
        errPrefix: "查询任务列表失败",
      });
      return unwrap(json, "查询任务列表失败").data ?? [];
    },

    /**
     * 我发布的数据集列表（含上架/下架状态）。
     * Datasets published by the current user, including listing status.
     *
     * POST {base}/system/dataset/datasetList {pageNo,pageSize,datasetStatus?,name?}
     * 不传 moderationFlag 才是站点「我的数据」的全量视图——带上它只看得到
     * 已过审的数据，下架/审核中/被拒的都会消失，上下架状态也就无从展示。
     * 每项含 datasetStatus（1 已上架 / 2 已下架 / 3 待审核 / 4 审核不通过）、
     * delistReason（下架原因）、auditReason（审核意见）。
     *
     * @param {{pageNo:number,pageSize:number,status?:number|string,name?:string}} p
     * @param {AbortSignal} [signal]
     * @returns {Promise<{data:object[],page:object}>}
     */
    async listMyDatasets({ pageNo, pageSize, status, name }, signal) {
      const body = { pageNo, pageSize };
      // 站点用 datasetStatus 过滤；空值不传，交给服务端返回全量
      if (status !== undefined && status !== null && status !== "") {
        body.datasetStatus = Number(status);
      }
      if (name) body.name = String(name);
      const json = await request(
        `${apiBase()}/system/dataset/datasetList`,
        body,
        { signal, errPrefix: "查询数据集列表失败" },
      );
      const { data, page } = unwrap(json, "获取我的数据集失败");
      return { data: data ?? [], page: page ?? {} };
    },

    /**
     * 数据集市场搜索。
     * Marketplace dataset search.
     * POST {base}/dataset/datasetListRight {name,order:"",orderBy:"",pageNo,pageSize}
     * @param {{keyword:string,pageNo:number,pageSize:number}} p
     * @param {AbortSignal} [signal]
     * @returns {Promise<{data:object[],page:object}>}
     */
    async searchDatasets({ keyword, pageNo, pageSize }, signal) {
      const json = await request(
        `${apiBase()}/dataset/datasetListRight`,
        { name: keyword ?? "", order: "", orderBy: "", pageNo, pageSize },
        { signal, errPrefix: "搜索数据集失败" },
      );
      const { data, page } = unwrap(json, "搜索数据集失败");
      return { data: data ?? [], page: page ?? {} };
    },

    /**
     * 数据集详情。
     * Dataset detail.
     * POST {base}/dataset/datasetDetail {datasetId,deleted:0,_t:毫秒时间戳}
     * _t 是站点的时间戳防缓存参数，必须携带。
     * @param {number} datasetId
     * @param {AbortSignal} [signal]
     * @returns {Promise<object|null>} DatasetDetail
     */
    async getDatasetDetail(datasetId, signal) {
      const json = await request(
        `${apiBase()}/dataset/datasetDetail`,
        { datasetId, deleted: 0, _t: Date.now() },
        { signal, errPrefix: "获取数据集详情失败" },
      );
      return unwrap(json, "获取数据集详情失败").data ?? null;
    },

    /**
     * 首页推荐（GraphQL，公开接口，无需 token）。
     * Homepage recommendations (GraphQL, public — no auth).
     * POST {base}/graphql queryRecommend{typeList:[1,2,3,4],limit:9}
     * 返回的不是标准信封，而是 data.queryRecommend 子信封；
     * 这里直接返回其内部对象（含 resultCode/data 两块）。
     * The GraphQL payload nests a second envelope under
     * data.queryRecommend; we return that inner object as-is.
     * @param {AbortSignal} [signal]
     * @returns {Promise<object>} {resultCode,resultDesc,data:[blocks]}
     */
    async getHomepageRecommend(signal) {
      const json = await request(
        `${apiBase()}/graphql`,
        {
          query:
            "query QueryRecommend($typeList: [Int!]!, $limit: Int) { queryRecommend(dto: { typeList: $typeList, limit: $limit }) { resultCode resultDesc data { id type name details { id name description imageBgUrl imageFrontUrl hrefUrl datasetId datasetName price pattern securityLevel } } } }",
          variables: { typeList: [1, 2, 3, 4], limit: 9 },
        },
        { signal, auth: false, errPrefix: "获取首页推荐失败" },
      );
      return json?.data?.queryRecommend ?? {};
    },

    /**
     * 已购数据 API 列表（走 data-api 子网关）。
     * Purchased data-API products (via the data-api gateway host).
     * POST {gateway}/api/getBuyerApi {pageNo,pageSize}
     * @param {{pageNo:number,pageSize:number}} p
     * @param {AbortSignal} [signal]
     * @returns {Promise<{data:object[],page:object}>}
     */
    async listPurchasedApis({ pageNo, pageSize }, signal) {
      const json = await request(
        `${activeEnv().dataApi}/api/getBuyerApi`,
        { pageNo, pageSize },
        { signal, errPrefix: "查询已购买 API 列表失败", gatewayAuth: true },
      );
      const { data, page } = unwrap(json, "查询已购买 API 列表失败");
      return { data: data ?? [], page: page ?? {} };
    },

    /**
     * 数据 API 详情（走 data-api 子网关）。
     * Data-API product detail (via the data-api gateway host).
     * POST {gateway}/api/detail {apiId,deleted:0}
     * @param {number} apiId
     * @param {AbortSignal} [signal]
     * @returns {Promise<object|null>} APIDetail
     */
    async getApiDetail(apiId, signal) {
      const json = await request(
        `${activeEnv().dataApi}/api/detail`,
        { apiId, deleted: 0 },
        { signal, errPrefix: "查询 API 详情失败", gatewayAuth: true },
      );
      return unwrap(json, "查询 API 详情失败").data ?? null;
    },

    /**
     * 任务封装私钥（下载管线用）。
     * Task sealed private key (used by the download pipeline).
     * POST {base}/system/task/privateKey {taskId}。
     * @param {number} taskId
     * @param {AbortSignal} [signal]
     * @returns {Promise<{privateKey:string, publishStatus:number}|null>}
     */
    async getTaskPrivateKey(taskId, signal) {
      const json = await request(`${apiBase()}/system/task/privateKey`, { taskId }, {
        signal,
        errPrefix: "获取任务私钥失败",
      });
      // resultCode!=100 → 抛错；成功才 unwrap data
      return unwrap(json, "获取任务私钥失败").data ?? null;
    },

    /** 读取当前登录 token（管线/SDK 复用）/ current token accessor */
    getToken: () => getToken(),
  };

  // ── 小工具 / internal helpers（闭包内） ──────────────────────

  /** 读取当前主 API 域名 / live API base with safe fallback. */
  function apiBase() {
    const v = getApiBase();
    return v || activeEnv().api;
  }
}

/** await 包装：对同步值零额外开销，对 Promise 正常等待。
 *  Await wrapper: zero overhead for plain values, awaits promises. */
async function maybePromise(v) {
  return v;
}

/**
 * @typedef {ReturnType<typeof createClient>} DianshuClient
 */
