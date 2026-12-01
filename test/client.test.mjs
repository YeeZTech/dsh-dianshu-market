/**
 * lib/client.js 单元测试（全 mock fetch，不发真实请求）
 * Unit tests for lib/client.js — fully mocked fetch, zero network.
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import {
  DATA_API_GATEWAY,
  DEFAULT_API_BASE,
  DianshuApiError,
  USER_AGENT,
  createClient,
} from "../lib/client.js";

/**
 * 构造一个「可编程 fetch」：按 URL 片段匹配返回信封 JSON，
 * 同时记录每次调用的 url/options 供断言。
 * Build a programmable fetch: reply per URL substring, record calls.
 * @param {Record<string, object|{status:number}>} routes
 * @returns {{client:any, calls:Array<{url:string,options:any}>}}
 */
function mock(routes) {
  /** @type {Array<{url:string,options:any}>} */
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push({ url, options });
    // 找到第一个 URL 包含匹配的路由 / first matching route wins
    const key = Object.keys(routes).find((k) => url.includes(k));
    if (!key) throw new Error(`unmocked url: ${url}`);
    const r = routes[key];
    if (r && typeof r.status === "number" && r.status >= 400) {
      return { ok: false, status: r.status, async json() { return {}; } };
    }
    return { ok: true, status: 200, async json() { return r; } };
  };
  const client = createClient({
    getToken: async () => "TEST_TOKEN",
    fetchImpl,
  });
  return { client, calls };
}

/** 标准成功信封 / standard success envelope */
const ok = (data, page) => ({ resultCode: 100, resultDesc: "ok", data, ...(page ? { page } : {}) });

test("getUserInfo：POST 空 body + token 头 + 拆信封", async () => {
  const { client, calls } = mock({ "/login/getUserInfo": ok({ userName: "鱼", userNo: "U1" }) });
  const u = await client.getUserInfo();
  assert.deepEqual(u, { userName: "鱼", userNo: "U1" });
  assert.equal(calls[0].url, `${DEFAULT_API_BASE}/login/getUserInfo`);
  assert.equal(calls[0].options.method, "POST");
  assert.equal(calls[0].options.body, undefined); // 空 body 不发载荷
  assert.equal(calls[0].options.headers.token, "TEST_TOKEN");
  assert.equal(calls[0].options.headers["User-Agent"], USER_AGENT);
  assert.equal(calls[0].options.headers.Origin, "https://dianshudata.com");
});

test("auth=false 的请求不带 token 头（graphql 公开）", async () => {
  const { client, calls } = mock({ "/graphql": { data: { queryRecommend: ok([{ id: 1 }]) } } });
  await client.getHomepageRecommend();
  assert.equal(calls[0].options.headers.token, undefined);
  assert.ok(JSON.parse(calls[0].options.body).query.includes("queryRecommend"));
});

test("resultCode!==100 → DianshuApiError 带业务码", async () => {
  const { client } = mock({ "/system/wallet/balance": { resultCode: 400, resultDesc: "签名错误" } });
  await assert.rejects(
    () => client.getWalletBalance(),
    (err) => err instanceof DianshuApiError && err.code === 400 && /签名错误/.test(err.message),
  );
});

test("HTTP 401 → DianshuApiError 带 status（登录过期判定依据）", async () => {
  const { client } = mock({ "/login/getUserInfo": { status: 401 } });
  await assert.rejects(
    () => client.getUserInfo(),
    (err) => err instanceof DianshuApiError && err.status === 401 && /HTTP 401/.test(err.message),
  );
});

test("分页端点回传 {data,page}，缺字段兜空", async () => {
  const { client } = mock({
    "/system/wallet/order_list": ok([{ type: "消费" }], { pageNo: 1, total: 1 }),
    "/dataset/datasetListRight": ok(null, null),
  });
  const tx = await client.listWalletTransactions({ pageNo: 1, pageSize: 10 });
  assert.deepEqual(tx, { data: [{ type: "消费" }], page: { pageNo: 1, total: 1 } });
  const empty = await client.searchDatasets({ keyword: "x", pageNo: 1, pageSize: 20 });
  assert.deepEqual(empty, { data: [], page: {} });
});

test("listTasks 仅在有 orderCode 时带上该字段", async () => {
  const { client, calls } = mock({ "/system/task/taskList": ok([]) });
  await client.listTasks({ pageNo: 1, pageSize: 50 });
  assert.deepEqual(JSON.parse(calls[0].options.body), { pageNo: 1, pageSize: 50 });
  await client.listTasks({ pageNo: 1, pageSize: 50, orderCode: "O1" });
  assert.deepEqual(JSON.parse(calls[1].options.body), { pageNo: 1, pageSize: 50, orderCode: "O1" });
});

test("数据 API 走 data-api 子网关域名", async () => {
  const { client, calls } = mock({ "/api/getBuyerApi": ok([]), "/api/detail": ok({ apiId: 7 }) });
  await client.listPurchasedApis({ pageNo: 1, pageSize: 50 });
  assert.ok(calls[0].url.startsWith(DATA_API_GATEWAY));
  await client.getApiDetail(7);
  assert.equal(calls[1].url, `${DATA_API_GATEWAY}/api/detail`);
  assert.deepEqual(JSON.parse(calls[1].options.body), { apiId: 7, deleted: 0 });
});

test("datasetDetail 请求体含防缓存 _t 与 deleted:0", async () => {
  const { client, calls } = mock({ "/dataset/datasetDetail": ok({ id: 9 }) });
  await client.getDatasetDetail(9);
  const body = JSON.parse(calls[0].options.body);
  assert.equal(body.datasetId, 9);
  assert.equal(body.deleted, 0);
  assert.ok(Number.isInteger(body._t) && body._t > 0);
});

test("外部 signal 已触发 → 直接抛「已取消」，不发请求", async () => {
  const { client, calls } = mock({});
  const ac = new AbortController();
  ac.abort();
  await assert.rejects(() => client.getUserInfo(ac.signal), /已取消/);
  assert.equal(calls.length, 0);
});

test("网络层异常包装为 DianshuApiError 并保留原因", async () => {
  const client = createClient({
    getToken: async () => "T",
    fetchImpl: async () => { throw new Error("ECONNREFUSED"); },
  });
  await assert.rejects(
    () => client.getUserInfo(),
    (err) => err instanceof DianshuApiError && /ECONNREFUSED/.test(err.message),
  );
});

test("getApiBase 可覆盖（内网/测试环境）", async () => {
  /** @type {string} */ let seen = "";
  const client = createClient({
    getApiBase: () => "https://api.staging.example",
    getToken: async () => "T",
    fetchImpl: async (url) => { seen = url; return { ok: true, status: 200, async json() { return ok({}); } }; },
  });
  await client.getUserInfo();
  assert.equal(seen, "https://api.staging.example/login/getUserInfo");
});

test("数据 API 网关鉴权形态：真值 token 头 + Cookie 双通道（空头单 cookie 线上实测 401）", async () => {
  const { client, calls } = mock({ "/api/getBuyerApi": ok([]) });
  await client.listPurchasedApis({ pageNo: 1, pageSize: 50 });
  const h = calls[0].options.headers;
  assert.equal(h.token, "TEST_TOKEN");
  assert.equal(h.Cookie, "token=TEST_TOKEN");
});

test("严格 200：204 即便 ok 也按 HTTP 错误", async () => {
  const fetchImpl = async () => ({ ok: true, status: 204, async json() { return {}; } });
  const client = createClient({ getToken: async () => "T", fetchImpl });
  await assert.rejects(() => client.getUserInfo(), /HTTP 204/);
});

test("超时覆盖响应体解析：慢 json 也会被撤表中断", async () => {
  const client = createClient({
    getToken: async () => "T",
    getTimeoutMs: () => 30,
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      json: () => new Promise((_, rej) => setTimeout(() => rej(Object.assign(new Error("AbortError"), { name: "AbortError" })), 5)),
    }),
  });
  await assert.rejects(() => client.getUserInfo(), /timed out|超时/);
});
