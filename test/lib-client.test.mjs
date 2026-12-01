/**
 * lib/lib-client.js 单元测试（全 mock fetch）
 * Unit tests for the KB client — mocked fetch, zero network.
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import { DEFAULT_LIB_BASE_URL, LibApiError, createLibClient } from "../lib/lib-client.js";

/**
 * 可编程 fetch：按「METHOD path」匹配路由，记录调用。
 * Programmable fetch keyed by "METHOD path-fragment".
 * @param {Record<string, any|{status:number, body?:any}>} routes
 * @param {object} [opts] 客户端覆盖项 / client overrides
 */
function mock(routes, opts = {}) {
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push({ url, options });
    const key = Object.keys(routes).find((k) => {
      const [verb, frag] = k.split(" ");
      return options.method === verb && url.includes(frag);
    });
    if (!key) throw new Error(`unmocked: ${options.method} ${url}`);
    const r = routes[key];
    if (r && typeof r === "object" && "status" in r && r.status !== 200) {
      return {
        ok: false,
        status: r.status,
        statusText: r.statusText ?? "error",
        // body:null 模拟非 JSON 响应体（resp.json() 会抛）。
        // body === null simulates a non-JSON payload (json() throws).
        async json() { if (r.body === null) throw new Error("not json"); return r.body ?? {}; },
      };
    }
    return { ok: true, status: 200, async json() { return r; } };
  };
  const client = createLibClient({
    getToken: async () => "LIB_TOKEN",
    fetchImpl,
    ...opts,
  });
  return { client, calls };
}

test("GET /namespaces：Bearer 头 + /api/v1 前缀 + 默认域名", async () => {
  const { client, calls } = mock({ "GET /namespaces": [{ id: 1, name: "kb1" }] });
  const list = await client.listNamespaces();
  assert.deepEqual(list, [{ id: 1, name: "kb1" }]);
  assert.equal(calls[0].url, `${DEFAULT_LIB_BASE_URL}/api/v1/namespaces`);
  assert.equal(calls[0].options.headers.authorization, "Bearer LIB_TOKEN");
});

test("retrieve：POST /retrieval/query，body 含 query/top_k/namespace", async () => {
  const { client, calls } = mock({ "POST /retrieval/query": { results: [] } });
  await client.retrieve({ query: "典枢是谁", namespace: "company", topK: 7 });
  assert.deepEqual(JSON.parse(calls[0].options.body), { query: "典枢是谁", top_k: 7, namespace: "company" });
});

test("retrieve：kbId 通道优先 namespace 缺席时", async () => {
  const { client, calls } = mock({ "POST /retrieval/query": { results: [] } });
  await client.retrieve({ query: "q", kbId: "KB9", topK: 5 });
  const body = JSON.parse(calls[0].options.body);
  assert.equal(body.kb_id, "KB9");
  assert.equal("namespace" in body, false);
});

test("retrievalHistory：page/page_size query 参数", async () => {
  const { client, calls } = mock({ "GET /namespaces/company/retrieval-history": { items: [] } });
  await client.retrievalHistory("company", { page: 2, pageSize: 30 });
  assert.ok(calls[0].url.includes("page=2"));
  assert.ok(calls[0].url.includes("page_size=30"));
});

test("mcpEndpoint：POST /mcp/endpoints 带 namespace", async () => {
  const { client, calls } = mock({ "POST /mcp/endpoints": { path: "/mcp/abc/xyz" } });
  const r = await client.mcpEndpoint({ namespace: "company" });
  assert.equal(r.path, "/mcp/abc/xyz");
  assert.deepEqual(JSON.parse(calls[0].options.body), { namespace: "company" });
});

test("401 → LibApiError(status=401) 且文案带 detail", async () => {
  const { client } = mock({ "GET /namespaces": { status: 401, body: { detail: "会话已过期" } } });
  await assert.rejects(
    () => client.listNamespaces(),
    (err) => err instanceof LibApiError && err.status === 401 && /会话已过期/.test(err.message),
  );
});

test("非 200 且 body 非 JSON：用 statusText 兜底", async () => {
  const { client } = mock({ "GET /usage": { status: 500, body: null, statusText: "boom" } });
  await assert.rejects(() => client.usage(), /HTTP 500 boom/);
});

test("无 token：不发 authorization 头（公开端点可匿名）", async () => {
  const { client, calls } = mock({ "GET /namespaces/public": [] }, { getToken: async () => "" });
  await client.listPublicNamespaces();
  assert.equal("authorization" in calls[0].options.headers, false);
});

test("外部 signal 已取消：不发请求直接抛已取消", async () => {
  const { client, calls } = mock({ "GET /namespaces": [] });
  const ctrl = new AbortController();
  ctrl.abort();
  await assert.rejects(() => client.listNamespaces(ctrl.signal), /已取消/);
  assert.equal(calls.length, 0);
});
