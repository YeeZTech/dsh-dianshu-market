/**
 * 数据安全柜（DSBox）后端 HTTP 客户端 / DSBox backend HTTP client。
 *
 * 契约来源：/Users/zhyyao/java/domain/domain-backend-service 源码调研
 * （2026-12-01，LoginInterceptor / CommonServiceImpl / Result 信封）。
 * 要点：
 *  - 鉴权只有一个自定义头 `token: <Casdoor access_token JWT>`——与典枢
 * 主站同一 Casdoor 应用（client-id fcdfeb6531b13151851f, org dianshu），
 * 所以复用市场组件存的 token 即可（首次调用建议实测验证）。
 *  - 信封成功码是 **200**（注意：典枢主站是 100，别搞混）。
 *    resultCode=401 会话失效 / 403 无权限或 2 秒防重放 / 602 欠费停服。
 *  - 所有业务接口都是 POST + JSON body；例外：/bill/download 返回 PDF
 * 二进制流（成功时无信封）。
 *  - 分页入参 pageNo/pageSize（pageSize<=0 或 -1 = 不分页），响应顶层
 *    page {pageNo,pageSize,count,totalPage}。
 *  - @DuplicateSubmit：同 IP|URI|body 摘要 2 秒内重复请求会被 403「请勿
 * 重复请求！」——重试必须换 body（加时间戳字段）或等 >2s。
 *
 * Contract source: domain-backend-service source survey (2026-12-01).
 * Success code is 200 here (the market API uses 100 — do not mix them).
 */

import { DEFAULT_TIMEOUT_MS } from "./client.js";

import { activeEnv, activeEnvName } from "./env.js";

export const DEFAULT_DSBOX_BASE_URL = "https://dsbox-api.dianshudata.com";
export const DSBOX_CONTENT_TYPE = "application/json; charset=utf-8";

/** DSBox 业务错误：带 resultCode（200 之外的信封码）。 / envelope error */
export class DsboxApiError extends Error {
  /**
   * @param {string} message 文案 / message
   * @param {{code?: number, status?: number}} [info]
   */
  constructor(message, info = {}) {
    super(message);
    this.name = "DsboxApiError";
    if (info.code !== undefined) this.code = info.code;
    if (info.status !== undefined) this.status = info.status;
  }
}

/**
 * 创建 DSBox 客户端。 / Create the DSBox client.
 *
 * @param {object} deps
 * @param {() => string} deps.getBaseURL 返回 API 根（不含 /api 后缀也可，内部会归一）
 * @param {() => Promise<string>} deps.getToken 典枢账户 token（与市场共用）
 * @param {(input: any, init?: any) => Promise<any>} [deps.fetchImpl]
 * @param {() => number} [deps.getTimeoutMs]
 * @param {(msg: string) => void} [deps.log]
 */
export function createDsboxClient({
  getBaseURL = () => activeEnv().dsbox,
  getToken,
  fetchImpl = globalThis.fetch,
  getTimeoutMs = () => DEFAULT_TIMEOUT_MS,
  log = () => {},
}) {
  /**
   * 归一：去掉结尾斜杠，保证恰好一个 /api 前缀。
   * 当前环境没有安全柜地址时明确报错——绝不静默回落到生产地址。
   * normalize base; fail loudly when the active env has no safe-box host.
   */
  const apiRoot = () => {
    let base = String(getBaseURL() || "").trim().replace(/\/+$/, "");
    if (!base) {
      throw new Error(`安全柜服务地址未配置（当前环境 ${activeEnvName()}）：请在 dianshu_config 里填 dsboxApiUrl，或切回 production`);
    }
    if (!base.endsWith("/api")) base += "/api";
    return base;
  };

  /**
   * 核心请求：POST JSON + token 头 + 信封解包。
   * Core request: POST JSON with token header, unwrap envelope.
   *
   * @param {string} path 形如 "/user/balance" / e.g. "/user/balance"
   * @param {object} [body] JSON body（无 body 的接口传 {}）
   * @param {{auth?: boolean, signal?: AbortSignal, antiRepeat?: boolean}} [opts]
   *   auth=false 走免登录接口（/order/query）；antiRepeat 给防重放接口
   * 附加一次性 _t 字段（后端忽略多余字段，能改变 body 摘要）。
   */
  async function request(path, body = {}, opts = {}) {
    const url = `${apiRoot()}${path}`;
    const headers = { "Content-Type": DSBOX_CONTENT_TYPE };
    if (opts.auth !== false) {
      const token = await getToken();
      if (token) headers.token = token;
    }
    let payload = body && Object.keys(body).length > 0 ? { ...body } : {};
    if (opts.antiRepeat) payload._t = Date.now(); // 防 2 秒重放摘要撞车

    const timeoutMs = Number(getTimeoutMs?.()) > 0 ? Number(getTimeoutMs()) : DEFAULT_TIMEOUT_MS;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(new Error("dsbox request timed out")), timeoutMs);
    const external = opts.signal;
    const onExternalAbort = () => ctrl.abort(external?.reason);
    if (external) {
      if (external.aborted) {
        clearTimeout(timer);
        throw external.reason ?? new Error("aborted");
      }
      external.addEventListener("abort", onExternalAbort, { once: true });
    }
    try {
      const resp = await fetchImpl(url, {
        method: "POST",
        headers,
        body: JSON.stringify(payload),
        signal: ctrl.signal,
      });
      if (resp.status !== 200) {
        throw new DsboxApiError(`HTTP ${resp.status}`, { status: resp.status });
      }
      const json = await resp.json();
      // 信封：resultCode 200=成功；其余全部按业务错误抛出。
      if (json?.resultCode !== 200) {
        const desc = json?.resultDesc || `resultCode=${json?.resultCode}`;
        throw new DsboxApiError(desc, { code: json?.resultCode, status: 200 });
      }
      return json; // 顶层保留 page（列表接口要用）
    } finally {
      clearTimeout(timer);
      if (external) external.removeEventListener("abort", onExternalAbort);
    }
  }

  return {
    /** 信封成功码是 200（主站是 100）——集中一处声明，防手滑。 */
    SUCCESS_CODE: 200,

    /** 余额（无 body）。 / account balance */
    async balance(signal) {
      const json = await request("/user/balance", {}, { signal, antiRepeat: false });
      return json.data ?? null;
    },

    /** 欠费/信用/停服总览。 / arrears overview */
    async arrearsOverview(signal) {
      const json = await request("/user/arrears/overview", {}, { signal });
      return json.data ?? null;
    },

    /** 账户信息（用户名/手机/邮箱等）。 / user info */
    async userInfo(signal) {
      const json = await request("/user/info", {}, { signal });
      return json.data ?? null;
    },

    /**
     * 账户流水（PAY+BILL 混排，无服务端过滤，本地筛）。
     * Paged record list; the backend has NO recordType filter.
     */
    async accountRecords({ pageNo = 1, pageSize = 10, lastSyncTime } = {}, signal) {
      const body = { pageNo, pageSize };
      if (lastSyncTime) body.lastSyncTime = lastSyncTime;
      const json = await request("/account/records/list", body, { signal, antiRepeat: true });
      return { data: Array.isArray(json.data) ? json.data : [], page: json.page ?? null };
    },

    /** 单笔支付详情（payCode 来自流水行）。 / one payment detail */
    async payDetail(payCode, signal) {
      const json = await request("/pay/detail", { payCode }, { signal });
      return json.data ?? null;
    },

    /** 充值/安全域订单按单号查（免登录接口，无归属校验）。 / order query */
    async orderQuery(orderCode, signal) {
      const json = await request("/order/query", { orderCode }, { signal, auth: false });
      return json.data ?? null;
    },

    /**
     * 月度账单 PDF（成功返回二进制流，无信封；失败仍是 HTTP 200+信封？
     * 调研结论：下载类用 HTTP 404/500 + text/plain —— 两种都要防）。
     * Returns {pdf: Uint8Array} on success; throws DsboxApiError otherwise.
     */
    async billDownload(billingMonth, signal) {
      const url = `${apiRoot()}/bill/download`;
      const token = await getToken();
      const timeoutMs = Number(getTimeoutMs?.()) > 0 ? Number(getTimeoutMs()) : DEFAULT_TIMEOUT_MS;
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(new Error("dsbox bill download timed out")), timeoutMs);
      const external = signal;
      if (external) {
        if (external.aborted) {
          clearTimeout(timer);
          throw external.reason ?? new Error("aborted");
        }
        external.addEventListener("abort", () => ctrl.abort(external.reason), { once: true });
      }
      try {
        const resp = await fetchImpl(url, {
          method: "POST",
          headers: { "Content-Type": DSBOX_CONTENT_TYPE, token },
          body: JSON.stringify({ billingMonth }),
          signal: ctrl.signal,
        });
        const ct = String(resp.headers?.get?.("content-type") ?? "");
        if (!resp.ok || !ct.includes("pdf")) {
          // 失败分支：text/plain 或信封 JSON，都转成业务错误。
          // 真机实测：无账单月份 = HTTP 404 + 空 body（2026-12-01 冒烟）。
          // Live probe: a month without a bill answers 404 with an empty body.
          let msg = `HTTP ${resp.status}`;
          try {
            const text = await resp.text();
            try {
              const j = JSON.parse(text);
              msg = j?.resultDesc || msg;
            } catch {
              msg = text.slice(0, 200) || (resp.status === 404 ? "该月无账单 / no bill for this month" : msg);
            }
          } catch {}
          throw new DsboxApiError(`下载账单失败: ${msg}`, { status: resp.status });
        }
        return { pdf: new Uint8Array(await resp.arrayBuffer()) };
      } finally {
        clearTimeout(timer);
      }
    },

    /**
     * 导出申请的文件清单（只读审计用；文件本体在 dv 客户端出域）。
     * Apply-file inventory — the actual export happens through `dv`.
     */
    async applyFiles(applyCode, signal) {
      const json = await request("/instanceApply/files", { applyCode }, { signal });
      return Array.isArray(json.data) ? json.data : [];
    },
  };
}
