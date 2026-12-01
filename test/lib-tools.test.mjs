/**
 * lib/lib-tools.js 单元测试：6 个知识库工具的注册形态 + 行为契约。
 * Unit tests for the KB tool specs: registration shape & behavior.
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import { LibApiError } from "../lib/lib-client.js";
import {
  buildLibToolSpecs,
  formatLibNamespaces,
  formatLibRetrieve,
  formatLibMcpConfig,
  isLibAuthError,
} from "../lib/lib-tools.js";

/**
 * 假 token 存储 / fake token store
 * @param {string} token 预置 token（""=未登录）/ preset
 */
function fakeTokens(token = "LIB_TOKEN") {
  const state = { token, setCalls: [], clearCalls: 0 };
  return {
    state,
    async read() { return state.token; },
    async set(t) { state.token = t; state.setCalls.push(t); },
    async clear() { state.token = ""; state.clearCalls++; },
    async status() { return { configured: !!state.token, source: "record" }; },
    mask(t) { return t ? `${t.slice(0, 4)}…` : "(无)"; },
  };
}

/**
 * 组装被测工具表：client 全部打桩。
 * Assemble specs with a fully stubbed client.
 * @param {Record<string, any>} replies 方法名→返回值（Error 则抛出）
 * @param {object} [opts] 覆盖项 / overrides
 */
function harness(replies = {}, opts = {}) {
  const client = {};
  for (const [name, val] of Object.entries(replies)) {
    client[name] = async () => {
      if (val instanceof Error || val instanceof LibApiError) throw val;
      return val;
    };
  }
  // 未打桩方法默认抛「unstubbed」，防误通过。
  // Unstubbed methods fail loudly.
  const names = ["session", "listNamespaces", "listPublicNamespaces", "namespaceStats",
    "retrievalTrend", "retrievalHistory", "usage", "usageRetrievals", "publicDocuments",
    "publicDocument", "publicDocumentChunks", "documents", "retrieve", "mcpEndpoint"];
  for (const n of names) if (!(n in client)) client[n] = async () => { throw new Error(`unstubbed ${n}`); };
  const tokens = opts.tokens ?? fakeTokens();
  const specs = buildLibToolSpecs({
    client,
    tokens,
    log: () => {},
    browserLoginImpl: opts.browserLoginImpl ?? null,
    getBaseUrl: () => "https://test-lib.dianshudata.com",
  });
  const byName = Object.fromEntries(specs.map((s) => [s.name, s]));
  return { specs, byName, client, tokens };
}

const TOOL_NAMES = [
  "dianshu_lib_login", "dianshu_lib_namespaces", "dianshu_lib_search",
  "dianshu_lib_documents", "dianshu_lib_usage", "dianshu_lib_mcp_config",
];

test("注册形态：6 个工具、名字与顺序契约锁定", () => {
  const { specs } = harness();
  assert.deepEqual(specs.map((s) => s.name), TOOL_NAMES);
  for (const s of specs) {
    assert.ok(s.description.length > 20, `${s.name} 需要描述`);
    assert.equal(s.output.schema.type, "string");
    const blocks = s.output.render({}, "x");
    assert.ok(Array.isArray(blocks) && blocks[0].type === "text", "render 必须回 ContentBlock[]");
  }
});

test("lib_search：未登录抛错带引导", async () => {
  const { byName } = harness({}, { tokens: fakeTokens("") });
  await assert.rejects(
    () => byName.dianshu_lib_search.execute({ query: "q", namespace: "kb" }, {}),
    /知识库检索失败: .*dianshu_lib_login/,
  );
});

test("lib_search：缺 namespace 与 kbId 报错", async () => {
  const { byName } = harness({ retrieve: { results: [] } });
  await assert.rejects(
    () => byName.dianshu_lib_search.execute({ query: "q" }, {}),
    /需要 namespace 或 kbId/,
  );
});

test("lib_search：命中格式化 + topK 上限 50", async () => {
  let seenBody = null;
  const tokens = fakeTokens();
  const client = {
    retrieve: async ({ query, namespace, topK }) => {
      seenBody = { query, namespace, topK };
      return {
        results: [
          { document: "公司简介.pdf", chunk_id: "c01", score: 0.91, text: "典枢是数据流通平台" },
          { document: "公司简介.pdf", chunk_id: "c02", score: 0.83, text: "成立于 2021 年" },
        ],
        billed_tokens: 2,
      };
    },
  };
  const specs = buildLibToolSpecs({ client, tokens, log: () => {}, getBaseUrl: () => "" });
  const search = specs.find((s) => s.name === "dianshu_lib_search");
  const out = await search.execute({ query: "典枢", namespace: "company", topK: 999 }, {});
  assert.equal(seenBody.topK, 50, "topK 必须钳到 50");
  assert.match(out, /命中 2 个词元/);
  assert.match(out, /公司简介\.pdf #c01/);
  assert.match(out, /本次计费词元: 2/);
});

test("lib_search：401 → 登录过期抛错", async () => {
  const { byName } = harness({
    retrieve: new LibApiError("知识库检索失败: HTTP 401 detail:会话过期", 401),
  });
  await assert.rejects(
    () => byName.dianshu_lib_search.execute({ query: "q", namespace: "kb" }, {}),
    /知识库检索失败: .*会话已过期/,
  );
});

test("lib_namespaces：public 无需登录也能列（闸在方法级）", async () => {
  const { byName } = harness(
    { listPublicNamespaces: [{ name: "open-kb", document_count: 12 }] },
    { tokens: fakeTokens("") },
  );
  const out = await byName.dianshu_lib_namespaces.execute({ scope: "public" }, {});
  assert.match(out, /open-kb/);
  assert.match(out, /文档: 12/);
});

test("lib_namespaces：未知信封 {data:{items}} 也能抠列表", () => {
  const out = formatLibNamespaces({ data: { items: [{ namespace: "ns1" }] } }, "我的");
  assert.match(out, /ns1/);
});

test("lib_documents：chunks 通道 + 空 namespace 报错", async () => {
  const { byName } = harness({
    publicDocumentChunks: [{ id: "c1", text: "片段一" }, { id: "c2", text: "片段二" }],
  });
  const out = await byName.dianshu_lib_documents.execute(
    { namespace: "kb", docId: "d1", chunks: true }, {},
  );
  assert.match(out, /文档 d1 词元/);
  assert.match(out, /片段一/);
  await assert.rejects(
    () => byName.dianshu_lib_documents.execute({ namespace: "" }, {}),
    /namespace 不能为空/,
  );
});

test("lib_usage：单库三件套逐段降级", async () => {
  const { byName } = harness({
    namespaceStats: { document_count: 3, billed_tokens: 42 },
    retrievalTrend: new Error("trend down"),
    retrievalHistory: { items: [{ query: "典枢", hit_count: 2, billed_tokens: 2, namespace: "kb" }] },
  });
  const out = await byName.dianshu_lib_usage.execute({ namespace: "kb" }, {});
  assert.match(out, /文档数: 3/);
  assert.match(out, /趋势获取失败: trend down/);
  assert.match(out, /最近检索/);
});

test("lib_mcp_config：拼 URL + 凭据警示", async () => {
  const { byName } = harness({ mcpEndpoint: { path: "/mcp/kb9/account7" } });
  const out = await byName.dianshu_lib_mcp_config.execute({ namespace: "kb9" }, {});
  assert.match(out, /https:\/\/test-lib\.dianshudata\.com\/mcp\/kb9\/account7/);
  assert.match(out, /mcpServers/);
  assert.match(out, /勿外传/);
});

test("lib_login：bind 成功走 session 校验", async () => {
  const { byName, tokens } = harness({ session: { nickname: "小鱼" } });
  const out = await byName.dianshu_lib_login.execute({ action: "bind", token: "  ABC123  " }, {});
  assert.equal(tokens.state.token, "ABC123", "bind 前 trim");
  assert.match(out, /登录成功：小鱼/);
});

test("lib_login：bind 校验失败回滚", async () => {
  const { byName, tokens } = harness({ session: new LibApiError("HTTP 401", 401) });
  await assert.rejects(
    () => byName.dianshu_lib_login.execute({ action: "bind", token: "BAD" }, {}),
    /token 验证失败，已回滚/,
  );
  assert.equal(tokens.state.clearCalls, 1, "必须回滚清除");
});

test("lib_login：browser 未装配时明确报错", async () => {
  const { byName } = harness({});
  await assert.rejects(
    () => byName.dianshu_lib_login.execute({ action: "browser" }, {}),
    /未装配/,
  );
});

test("lib_login：browser 成功 → 自动 bind+校验", async () => {
  const { byName, tokens } = harness(
    { session: { username: "u1" } },
    { browserLoginImpl: async () => "AUTO_TOKEN" },
  );
  const out = await byName.dianshu_lib_login.execute({ action: "browser" }, {});
  assert.equal(tokens.state.token, "AUTO_TOKEN");
  assert.match(out, /u1/);
});

test("lib_login：status 未登录是软返回（对齐主站语义）", async () => {
  const { byName } = harness({}, { tokens: fakeTokens("") });
  const out = await byName.dianshu_lib_login.execute({ action: "status" }, {});
  assert.match(out, /未登录知识库/);
});

test("isLibAuthError：status/code/文案三路识别", () => {
  assert.ok(isLibAuthError(new LibApiError("x", 401)));
  assert.ok(isLibAuthError(Object.assign(new Error("x"), { code: 403 })));
  assert.ok(isLibAuthError(new Error("失败,用户未登录或登录失效")));
  assert.ok(isLibAuthError(new Error("session expired")));
  assert.ok(!isLibAuthError(new Error("网络抖动")));
});

test("formatLibRetrieve：空命中回显原始结构（防御式）", () => {
  const out = formatLibRetrieve("q", { weird: { nested: 1 } });
  assert.match(out, /没有命中词元/);
  assert.match(out, /weird/);
});

test("formatLibMcpConfig：无 path 字段不崩", () => {
  const out = formatLibMcpConfig("https://x", "kb", { unexpected: true });
  assert.match(out, /没拿到 MCP 接入地址/);
});
