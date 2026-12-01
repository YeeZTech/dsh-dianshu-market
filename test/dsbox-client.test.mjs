/**
 * lib/dsbox-client.js 单测：信封 200 语义、token 头、防重放 _t、账单二进制。
 * Unit tests for the DSBox API client (envelope code 200, token header).
 */
import test from "node:test";
import assert from "node:assert/strict";
import { createDsboxClient, DEFAULT_DSBOX_BASE_URL, DsboxApiError } from "../lib/dsbox-client.js";

/** fetch 桩：记录请求，按 replies 队列返回。 */
function harness(replies, opts = {}) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    const r = replies.shift() ?? { status: 200, json: { resultCode: 200, data: null } };
    if (r.throw) throw r.throw;
    const headers = { get: (k) => r.headers?.[k] ?? "application/json" };
    return {
      status: r.status ?? 200,
      statusText: r.statusText ?? "OK",
      ok: (r.status ?? 200) >= 200 && (r.status ?? 200) < 400,
      headers,
      url,
      json: async () => r.json,
      arrayBuffer: async () => r.buffer ?? new Uint8Array(),
      text: async () => JSON.stringify(r.json),
    };
  };
  const client = createDsboxClient({
    getBaseURL: () => opts.baseURL ?? DEFAULT_DSBOX_BASE_URL,
    getToken: async () => opts.token ?? "JWT-T",
    fetchImpl,
    log: () => {},
  });
  return { client, calls };
}

test("balance：POST /user/balance + token 头 + 信封 data", async () => {
  const { client, calls } = harness([{ json: { resultCode: 200, data: { balance: "12.50" } } }], { token: "JWT-T" });
  const d = await client.balance();
  assert.deepEqual(d, { balance: "12.50" });
  assert.match(calls[0].url, /\/user\/balance$/);
  assert.equal(calls[0].init.method, "POST");
  assert.equal(calls[0].init.headers.token, "JWT-T");
});

test("无 token：不带 token 头照常发请求（后端信封报错）", async () => {
  const { client, calls } = harness([{ json: { resultCode: 401, resultDesc: "失败,用户未登录或登录失效" } }], { token: "" });
  await assert.rejects(() => client.balance(), /未登录/);
  assert.equal(calls.length, 1);
  assert.ok(!("token" in calls[0].init.headers), "空 token 不应带头");
});

test("信封 resultCode=401 → DsboxApiError（会话失效）", async () => {
  const { client } = harness([{ json: { resultCode: 401, resultDesc: "会话已过期" } }]);
  await assert.rejects(() => client.userInfo(), (err) => {
    assert.ok(err instanceof DsboxApiError);
    assert.equal(err.code, 401);
    assert.match(err.message, /会话已过期/);
    return true;
  });
});

test("信封 resultCode=602 欠费停服：错误码透传", async () => {
  const { client } = harness([{ json: { resultCode: 602, resultDesc: "欠费已停服" } }]);
  await assert.rejects(() => client.arrearsOverview(), (err) => err.code === 602);
});

test("HTTP 非 200 → DsboxApiError（带状态码）", async () => {
  const { client } = harness([{ status: 500, statusText: "Server Error", json: {} }]);
  await assert.rejects(() => client.balance(), /HTTP 500/);
});

test("accountRecords：分页 body + 防重放 _t + {data,page} 形状", async () => {
  const { client, calls } = harness([{ json: { resultCode: 200, data: [{ payCode: "P1" }], page: { pageNo: 2, count: 30 } } }]);
  const r = await client.accountRecords({ pageNo: 2, pageSize: 10 });
  assert.equal(r.data.length, 1);
  assert.equal(r.page.count, 30);
  const body = JSON.parse(calls[0].init.body);
  assert.equal(body.pageNo, 2);
  assert.ok(body._t, "防重放 _t 必须存在");
});

test("billDownload：返回 pdf 二进制 + 内容类型校验", async () => {
  const bytes = new Uint8Array([0x25, 0x50, 0x44, 0x46]);
  const { client } = harness([{ json: null, buffer: bytes, headers: { "content-type": "application/pdf" } }]);
  const r = await client.billDownload("2026-11");
  assert.equal(r.pdf.length, 4);
});

test("billDownload：JSON 错误响应 → 下载账单失败", async () => {
  const { client } = harness([{ status: 200, json: { resultCode: 500, resultDesc: "账单未生成" }, headers: { "content-type": "application/json" } }]);
  await assert.rejects(() => client.billDownload("2026-11"));
});

test("orderQuery：auth:false 也可用（免登录订单核验）", async () => {
  const { client, calls } = harness([{ json: { resultCode: 200, data: { orderCode: "O1" } } }], { token: "" });
  const d = await client.orderQuery("O1");
  assert.deepEqual(d, { orderCode: "O1" });
  assert.ok(!calls[0].init.headers.token || calls[0].init.headers.token === "", "无 token 不应带头");
});

test("billDownload：404 空 body → 「该月无账单」（真机冒烟形状）", async () => {
  // 真机形状：HTTP 404、无 content-type、body 为空——不走 harness 的 JSON 桩。
  const client = createDsboxClient({
    getToken: async () => "JWT-T",
    fetchImpl: async () => ({
      ok: false, status: 404, statusText: "Not Found",
      headers: { get: () => "" }, text: async () => "", arrayBuffer: async () => new Uint8Array(),
    }),
  });
  await assert.rejects(() => client.billDownload("2026-11"), /该月无账单/);
});
