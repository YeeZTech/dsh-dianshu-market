/**
 * lib/tools.js 单元测试——校验规格形状与 execute 行为（假 client/tokens）。
 * Tool-spec tests: shape validation + execute() behavior via fakes.
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import { DianshuApiError } from "../lib/client.js";
import { buildToolSpecs } from "../lib/tools.js";

/** 固定工具名单：改名即破坏契约，测试先行拦截。
 *  The tool-name list is a stable contract; renaming breaks this test. */
const TOOL_NAMES = [
  "dianshu_login",
  "dianshu_account",
  "dianshu_transactions",
  "dianshu_search",
  "dianshu_dataset",
  "dianshu_dataset_listing",
  "dianshu_orders",
  "dianshu_apis",
  "dianshu_call_api",
  "dianshu_download",
  "dianshu_data_inspect",
  "dianshu_data_analyze",
  "dianshu_workspace",
  "dianshu_config",
  "dianshu_publish_data",
  "dianshu_publish_confirm",
  "dianshu_dataset_edit",
  "dianshu_dataset_edit_confirm",
];

/**
 * 造一套依赖：client 方法可编程返回/抛错，tokens 内存化。
 * Wire fake deps: programmable client, in-memory tokens.
 * @param {Record<string, any|Error>} replies 方法名→返回值或 Error
 * @param {string} token 当前登录 token（空=未登录）/ current token
 */
function harness(replies = {}, token = "T", extra = {}) {
  // 先给所有 client 方法装空转默认值：工具会并发调多个端点，
  // 缺一个就把「未 stub」的 TypeError 当成被测行为，测试结果会失真。
  // Pre-stub every client method: tools fan out to several endpoints;
  // an unstubbed TypeError would masquerade as the behavior under test.
  const defaults = {
    getUserInfo: null,
    getWalletBalance: null,
    listWalletTransactions: { data: [], page: {} },
    listTasks: [],
    listMyDatasets: { data: [], page: {} },
    searchDatasets: { data: [], page: {} },
    getDatasetDetail: null,
    getHomepageRecommend: { resultCode: 100, data: [] },
    listPurchasedApis: { data: [], page: {} },
    getApiDetail: null,
  };
  const client = {};
  for (const k of Object.keys(defaults)) {
    const v = k in replies ? replies[k] : defaults[k];
    client[k] = async () => {
      if (v instanceof Error) throw v;
      return v;
    };
  }
  const store = new Map([["t", token]]);
  const tokens = {
    read: async () => store.get("t") ?? "",
    set: async (v) => { store.set("t", v); },
    clear: async () => { store.set("t", ""); },
    status: async () => (store.get("t") ? { configured: true, source: "record" } : { configured: false, source: "none" }),
    mask: (t) => (t ? `${t.slice(0, 4)}…` : "(none)"),
  };
  const specs = buildToolSpecs({ client, tokens, log: () => {}, ...extra });
  /** 按名取工具 / lookup by name */
  const byName = Object.fromEntries(specs.map((s) => [s.name, s]));
  return { specs, byName, tokens, client };
}

test("规格齐全：18 个工具、名字唯一、字段完备", () => {
  const { specs } = harness();
  assert.deepEqual(specs.map((s) => s.name), TOOL_NAMES);
  for (const s of specs) {
    assert.ok(s.description.length > 10, `${s.name} 需要描述`);
    assert.equal(typeof s.execute, "function");
    assert.equal(s.output.schema.type, "string");
    // render 必须返回 ContentBlock[]（裸字符串会崩宿主 finalizeContent）
    assert.deepEqual(s.output.render({}, "abc"), [{ type: "text", text: "abc" }]);
    // undefined 兜空串，绝不返回 undefined 块 / undefined falls back to ""
    assert.deepEqual(s.output.render({}, undefined), [{ type: "text", text: "" }]);
  }
});

test("parameters 仅用 schema DSL 允许键（defineTool 白名单校验）", () => {
  // 权威校验在 test/schema-dsl.test.mjs（镜像宿主 schema.ts）；这里保留
  // 一层浅检查作为回归哨兵——additionalProperties 是 object 节点的
  // 【必选】键，白名单必须与宿主 DSL 一致。
  // The authoritative check is schema-dsl.test.mjs; this shallow sentinel
  // keeps the allowed-key table in sync with the host DSL.
  const ALLOWED = new Set(["type", "description", "required", "enum", "items", "properties", "additionalProperties", "oneOf", "const", "title", "default", "examples"]);
  for (const s of harness().specs) {
    for (const [pname, p] of Object.entries(s.parameters ?? {})) {
      for (const k of Object.keys(p)) {
        assert.ok(ALLOWED.has(k), `${s.name}.${pname} 含非法键 ${k}`);
      }
      assert.ok(["string", "integer", "number", "boolean", "array", "object", "json"].includes(p.type), `${s.name}.${pname} 类型合法`);
      if (p.type === "object") {
        assert.equal(typeof p.additionalProperties, "boolean", `${s.name}.${pname} object 必须显式 additionalProperties`);
      }
    }
  }
});

test("未登录：只读工具按统一语义抛错（前缀+指引）", async () => {
  const { byName } = harness({}, "");
  const prefixes = {
    dianshu_account: /获取资料失败: 未登录/,
    dianshu_transactions: /查询交易明细失败: 未登录/,
    dianshu_dataset: /获取数据集详情失败: 未登录/,
    dianshu_orders: /查询订单失败: 未登录/,
    dianshu_apis: /查询已购 API 失败: 未登录/,
  };
  for (const [n, re] of Object.entries(prefixes)) {
    await assert.rejects(() => byName[n].execute(n === "dianshu_dataset" ? { datasetId: 1 } : {}, {}), re, `${n} 应抛前缀未登录`);
    await assert.rejects(
      () => byName[n].execute(n === "dianshu_dataset" ? { datasetId: 1 } : {}, {}),
      /dianshu_login/,
      `${n} 文案应指路登录工具`,
    );
  }
});

test("dianshu_login bind：缺 token 抛错给引导；成功回昵称；验证失败回滚", async () => {
  // 缺参 → 缺参错误 + 指引
  const a = harness({}, "");
  await assert.rejects(
    () => a.byName.dianshu_login.execute({ action: "bind" }, {}),
    /设置 token 失败: 缺少可用 token.*document\.cookie/s,
  );

  // 成功路径 / happy path
  const b = harness({ getUserInfo: { userName: "大鱼" } }, "");
  const okOut = await b.byName.dianshu_login.execute({ action: "bind", token: " NEW " }, {});
  assert.match(okOut, /已绑定.*大鱼/);
  assert.equal(await b.tokens.read(), "NEW", "bind 后 token 已存且 trim");

  // 验证失败 → 回滚清空 + 抛错含指引
  const c = harness({ getUserInfo: new DianshuApiError("HTTP 401", { status: 401 }) }, "");
  await assert.rejects(
    () => c.byName.dianshu_login.execute({ action: "bind", token: "BAD" }, {}),
    (err) => /验证失败.*回滚/.test(err.message) && /Local Storage/.test(err.message),
  );
  assert.equal(await c.tokens.read(), "", "坏 token 不留存");
});

test("dianshu_login browser：成功绑定 / 幂等 / 软失败文案 / 验证失败回滚", async () => {
  const { BrowserLoginError } = await import("../lib/browser-login.js");

  // 成功：impl 给 token → 存 + 验证 + 文案
  let calls = 0;
  const ok = harness({ getUserInfo: { userName: "鲸鱼" } }, "", {
    browserLoginImpl: async () => {
      calls++;
      return "BT";
    },
  });
  const out = await ok.byName.dianshu_login.execute({ action: "browser" }, {});
  assert.match(out, /浏览器登录完成.*鲸鱼/);
  assert.equal(await ok.tokens.read(), "BT");
  assert.equal(calls, 1);

  // 幂等：已有有效 token 不再走浏览器
  const idem = harness({ getUserInfo: { userName: "U" } }, "T", {
    browserLoginImpl: async () => {
      calls++;
      return "X";
    },
  });
  assert.match(await idem.byName.dianshu_login.execute({ action: "browser" }, {}), /无需重复登录/);
  assert.equal(calls, 1, "已登录不应再开浏览器");

  // 协助页未上线：软文案，不 throw，token 不变
  const miss = harness({ getUserInfo: null }, "", {
    browserLoginImpl: async () => {
      throw new BrowserLoginError("page-missing", "no page");
    },
  });
  const mOut = await miss.byName.dianshu_login.execute({ action: "browser" }, {});
  assert.match(mOut, /协助页/);
  assert.match(mOut, /action=bind|action="bind"/);
  assert.equal(await miss.tokens.read(), "", "软失败不动凭据");

  // 超时：软文案
  const to = harness({}, "", {
    browserLoginImpl: async () => {
      throw new BrowserLoginError("timeout", "t");
    },
  });
  assert.match(await to.byName.dianshu_login.execute({ action: "browser" }, {}), /超时或已取消/);

  // 拿回 token 但验证失败 → 回滚并抛错（与 bind 同款守护）
  const bad = harness({ getUserInfo: new DianshuApiError("HTTP 401", { status: 401 }) }, "", {
    browserLoginImpl: async () => "EVIL",
  });
  await assert.rejects(
    () => bad.byName.dianshu_login.execute({ action: "browser" }, {}),
    (err) => /验证失败.*回滚/.test(err.message),
  );
  assert.equal(await bad.tokens.read(), "", "坏 token 不留存");

  // enum 含 browser（模型侧可见性契约）
  const p = ok.byName.dianshu_login.parameters.action.enum;
  assert.deepEqual(p, ["browser", "bind", "status", "logout"]);
});

test("dianshu_login status/logout", async () => {
  const s = harness({ getUserInfo: { userName: "U", userNo: "N1" } }, "T");
  assert.match(await s.byName.dianshu_login.execute({ action: "status" }, {}), /已登录/);
  const u = harness({}, "");
  assert.match(await u.byName.dianshu_login.execute({ action: "status" }, {}), /未登录/);
  assert.match(await u.byName.dianshu_login.execute({ action: "logout" }, {}), /已退出/);
  await assert.rejects(() => u.byName.dianshu_login.execute({ action: "wat" }, {}), /未知 action/);
});

test("401/403 过期 → 各工具统一转「登录已过期」文案（带中文前缀抛出）", async () => {
  for (const status of [401, 403]) {
    const { byName } = harness({ getUserInfo: new DianshuApiError(`HTTP ${status}`, { status }) });
    await assert.rejects(
      () => byName.dianshu_account.execute({}, {}),
      (err) => /获取资料失败: .*登录已过期/.test(err.message),
    );
  }
  // 信封态：HTTP 200 + resultCode 401（线上探针真实形态）
  const env = harness({ listTasks: new DianshuApiError("失败,用户未登录或登录失效", { code: 401 }) });
  await assert.rejects(
    () => env.byName.dianshu_orders.execute({}, {}),
    /查询订单失败: .*登录已过期/,
  );
});

test("非认证错误照抛（宿主渲染为 Error: 前缀，模型可见原因）", async () => {
  const { byName } = harness({ listTasks: new DianshuApiError("查询任务列表失败: 服务不可用") });
  await assert.rejects(() => byName.dianshu_orders.execute({}, {}), /服务不可用/);
});

test("paging 归一化：非法值回默认，pageSize 封顶 100", async () => {
  let seen = null;
  const client = { listTasks: async (p) => { seen = p; return []; } };
  const tokens = { read: async () => "T" };
  const { byName } = { byName: Object.fromEntries(buildToolSpecs({ client, tokens }).map((s) => [s.name, s])) };
  await byName.dianshu_orders.execute({ pageNo: 0, pageSize: 5000 }, {});
  assert.deepEqual(seen, { pageNo: 1, pageSize: 100 }, "0→1，5000→100 封顶");
  await byName.dianshu_orders.execute({ pageNo: 3, pageSize: 10 }, {});
  assert.deepEqual(seen, { pageNo: 3, pageSize: 10 }, "合法值原样透传");
});

test("dianshu_search：recommend 免登录；market 缺 keyword 给提示", async () => {
  const s = harness({ getHomepageRecommend: { resultCode: 100, data: [] }, searchDatasets: { data: [], page: {} } }, "");
  // 未登录也能看推荐 / recommendations work signed-out
  assert.equal(await s.byName.dianshu_search.execute({ scope: "recommend" }, {}), "暂无推荐数据");
  // 但市场搜索要登录/ market search requires login
  await assert.rejects(() => s.byName.dianshu_search.execute({ keyword: "x" }, {}), /搜索数据集失败: 未登录/);
  // 登录后缺关键词 → 引导而非报错
  const t = harness({ searchDatasets: { data: [], page: {} } }, "T");
  assert.match(await t.byName.dianshu_search.execute({ scope: "market" }, {}), /需要 keyword/);
});

test("dianshu_dataset / dianshu_apis 参数校验", async () => {
  const d = harness({ getDatasetDetail: { datasetName: "X", price: 1 }, getApiDetail: { apiName: "A" } });
  await assert.rejects(() => d.byName.dianshu_dataset.execute({ datasetId: -3 }, {}), /正整数/);
  assert.match(await d.byName.dianshu_dataset.execute({ datasetId: 1 }, {}), /📦 X/);
  assert.match(await d.byName.dianshu_apis.execute({ apiId: 7 }, {}), /📋 API 详情/);
  await assert.rejects(() => d.byName.dianshu_apis.execute({ apiId: "abc" }, {}), /正整数/);
});

test("signal 透传：execute 的 exec.signal 传入 client", async () => {
  let got = null;
  const client = { listTasks: async (_p, signal) => { got = signal; return []; } };
  const tokens = { read: async () => "T" };
  const spec = buildToolSpecs({ client, tokens }).find((s) => s.name === "dianshu_orders");
  const ac = new AbortController();
  await spec.execute({}, { signal: ac.signal });
  assert.equal(got, ac.signal);
});

// ─── M1/M2/分析工具行为测试 / new-tool behavior tests ───────────────

/** 带注入依赖的 harness：只替掉 5 个新工具的下游，避免真联网/真落盘。 */
function fullHarness(replies, deps = {}, token = "T") {
  const base = harness(replies, token);
  const specs = buildToolSpecs({
    client: base.client,
    tokens: base.tokens,
    log: () => {},
    ...deps,
  });
  return { byName: Object.fromEntries(specs.map((s) => [s.name, s])), tokens: base.tokens, specs };
}

test("dianshu_call_api：apiId→详情解析 uniqueApiId + method 默认 + 合并参数 + 落盘全文", async () => {
  const calls = [];
  const cli = {
    async get(params, signal) { calls.push({ m: "get", params, signal }); return "R".repeat(20500); },
    async post(body) { calls.push({ m: "post", body }); return { a: 1 }; },
  };
  const saved = [];
  const h = fullHarness(
    {
      // 详情是 uniqueApiId 的唯一权威来源
      getApiDetail: { apiId: 7, apiCode: "U7", apiName: "行情", requestMethod: 1 },
      getUserInfo: { appCode: "AC" },
    },
    {
      sdkFactory: async (d) => { calls.push({ factory: d }); return cli; },
      saveAPIDataImpl: async (o) => { saved.push(o); return "/tmp/out/api-data/行情_20261130_120000.json"; },
    },
  );
  const out = await h.byName.dianshu_call_api.execute({ apiId: 7, query: { x: 1 }, body: { y: { a: 1 }, x: 9 } }, {});
  assert.equal(calls[0].factory.appCode, "AC", "appCode 一律取账号资料");
  assert.equal(calls[0].factory.uniqueApiId, "U7", "detail.apiCode 兜底 uniqueApiId");
  assert.equal(calls[1].m, "get", "detail.requestMethod===1 → GET");
  assert.deepEqual(calls[1].params, { x: "9", y: '{"a":1}' }, "单一合并 params：body 覆盖 query，对象 JSON 化");
  assert.equal(saved[0].apiName, "行情");
  assert.match(out, /R{20500}/, "结果全文返回，不再截断 20000");
  assert.match(out, /📁 结果已保存: \/tmp\/out\/api-data/);
});

test("dianshu_call_api：缺 id / 详情无码 / 未登录 → 带前缀抛错", async () => {
  const h = fullHarness({}, {});
  await assert.rejects(() => h.byName.dianshu_call_api.execute({}, {}), /调用 API 失败: 需要 apiId 或 uniqueApiId/);
  await assert.rejects(() => h.byName.dianshu_call_api.execute({ apiId: 99 }, {}), /调用 API 失败: 需要 apiId 或 uniqueApiId/);
  await assert.rejects(
    () => fullHarness({}, {}, "").byName.dianshu_call_api.execute({ uniqueApiId: "U" }, {}),
    /调用 API 失败: 未登录/,
  );
});

test("dianshu_download：成功路径写台账 / downloads 子目录 / 空 taskCode / 401 前缀抛错", async () => {
  const recs = [];
  const workspace = { record: (r) => recs.push(r), find: () => null, forget: () => 0, listFiles: () => ({ outputDir: "/tmp/o", files: [] }), entries: () => [] };
  const deps = {
    workspace,
    getOutputDir: () => "/tmp/out",
    downloadRunner: async (d, tc) => {
      assert.equal(d.outputDir, "/tmp/out/downloads", "默认落 OutputDir/downloads");
      return { outPath: `/tmp/out/downloads/${tc}.csv`, size: 2097152, blocks: 3, warnings: ["w1"] };
    },
  };
  const h = fullHarness({}, deps);
  const out = await h.byName.dianshu_download.execute({ taskCode: "TC9" }, {});
  assert.match(out, /✅ 下载完成[\s\S]*TC9\.csv[\s\S]*2\.00 MiB（3 块）[\s\S]*w1/);
  assert.equal(recs[0].taskCode, "TC9");
  await assert.rejects(() => h.byName.dianshu_download.execute({ taskCode: "  " }, {}), /下载失败: taskCode 不能为空/);
  // 显式 outputDir 原样使用
  let customDir = "";
  const h2 = fullHarness({}, { ...deps, downloadRunner: async (d) => { customDir = d.outputDir; return { outPath: `${d.outputDir}/a.csv`, size: 1, blocks: 1, warnings: [] }; } });
  await h2.byName.dianshu_download.execute({ taskCode: "T", outputDir: "/custom/dir" }, {});
  assert.equal(customDir, "/custom/dir");

  // 401 过期 → 带前缀抛出
  const h3 = fullHarness({}, { ...deps, downloadRunner: async () => { throw new DianshuApiError("unauthorized", { status: 401 }); } });
  await assert.rejects(() => h3.byName.dianshu_download.execute({ taskCode: "A" }, {}), /下载失败: .*登录已过期/);
});

test("dianshu_data_inspect：taskCode 定位 + 列/预览渲染", async () => {
  const workspace = { find: (tc) => (tc === "OK" ? { outPath: "/d/x.csv" } : null) };
  const h = fullHarness({}, {
    workspace,
    inspectFn: (p, o) => {
      assert.equal(p, "/d/x.csv"); assert.equal(o.previewRows, 2);
      return { format: "csv", path: p, sizeBytes: 1024, rowCount: 10, delimiter: ",",
        columns: [{ name: "id", type: "number", nulls: 0, distinct: 10, min: 1, max: 10, examples: ["1", "2"] }],
        preview: [["id", "name"], ["1", "x"]], note: null };
    },
  });
  const out = await h.byName.dianshu_data_inspect.execute({ taskCode: "OK", previewRows: 2 }, {});
  assert.match(out, /🔎 x\.csv  \[csv\]  1\.0 KiB[\s\S]*id \| number \| 0 \| 10（1~10）/);
  assert.match(await h.byName.dianshu_data_inspect.execute({}, {}), /需要 path 或 taskCode/);
  assert.match(await h.byName.dianshu_data_inspect.execute({ taskCode: "NOPE" }, {}), /需要 path 或 taskCode/);
});

test("dianshu_data_analyze：装载表 + 表格渲染 + 空目录提示", async () => {
  const files = [{ name: "订单_2024", filePath: "/d/订单 2024.csv" }];
  const workspace = { find: () => null, listFiles: () => ({ outputDir: "/d", files: [{ name: "订单 2024.csv", sizeBytes: 5, mtime: "t" }] }) };
  const h = fullHarness({}, {
    workspace,
    loadSqlite: (f) => { assert.equal(f[0].name, "订单_2024"); return { db: "DB", tables: [{ name: "订单_2024", rowCount: 3 }] }; },
    queryFn: (db, sql, o) => { assert.equal(db, "DB"); assert.equal(o.maxRows, 5); return { rows: [{ c: "1" }, { c: "2" }], truncated: true }; },
  });
  const out = await h.byName.dianshu_data_analyze.execute({ sql: "select * from 订单_2024", maxRows: 5 }, {});
  assert.match(out, /📊 装载 1 表: 订单_2024\(3\)\nc\n1\n2\n…截断于 2 行/);

  const empty = fullHarness({}, { workspace: { find: () => null, listFiles: () => ({ outputDir: "/e", files: [] }) } });
  assert.match(await empty.byName.dianshu_data_analyze.execute({ sql: "select 1" }, {}), /没有可分析的数据文件/);
});

test("dianshu_workspace：list/read/forget/非法 action", async () => {
  const fs = await import("node:fs"); const os = await import("node:os"); const pt = await import("node:path");
  const dir = fs.mkdtempSync(pt.join(os.tmpdir(), "dsh-tw-"));
  const f = pt.join(dir, "a.txt");
  fs.writeFileSync(f, "1\n2\n3\n");
  const workspace = {
    listFiles: () => ({ outputDir: dir, files: [{ name: "a.txt", sizeBytes: 6, mtime: "2026-11-30" }] }),
    entries: () => [{ taskCode: "T1", outPath: f, size: 6, at: "2026-11-30T05:00:00Z" }],
    find: () => ({ outPath: f }),
    forget: (tc) => (tc ? 1 : 2),
  };
  const h = fullHarness({}, { workspace, getOutputDir: () => dir });
  const list = await h.byName.dianshu_workspace.execute({ action: "list" }, {});
  assert.match(list, /📁 输出目录: .*a.txt.*T1/s);
  const read = await h.byName.dianshu_workspace.execute({ action: "read", taskCode: "T1", lines: 2 }, {});
  assert.match(read, /共 3 行[\s\S]*1\n2/);
  assert.match(await h.byName.dianshu_workspace.execute({ action: "forget" }, {}), /移除 2 条/);
  assert.match(await h.byName.dianshu_workspace.execute({ action: "zzz" }, {}), /list\/read\/forget/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("dianshu_config：get 渲染 / set 透传 / 未接线报错", async () => {
  // 未接线：明确抛错。
  const bare = fullHarness({});
  await assert.rejects(() => bare.byName.dianshu_config.execute({ action: "get" }, {}), /未接线/);

  const seen = [];
  const handleConfig = async (body) => {
    seen.push(body);
    if (body.action === "get") {
      return { ok: true, rows: [{ rowId: "dianshu-data", entryFound: true, fields: [
        { key: "outputDir", type: "string", label: "输出目录", description: "下载落盘目录", default: "~/Downloads/dianshu-market", current: "~/Downloads/dianshu-market" },
        { key: "apiDataKeep", type: "boolean", label: "留档", description: "", default: true, current: false },
      ] }] };
    }
    if (body.key === "bad") return { ok: false, message: "未知字段 / unknown field: bad" };
    return { ok: true, key: body.key, results: body.rowId ? [{ rowId: body.rowId, value: body.value }] : [] };
  };
  const h = fullHarness({}, { handleConfig });
  const out = await h.byName.dianshu_config.execute({ action: "get" }, {});
  assert.match(out, /【dianshu-data】/);
  assert.match(out, /outputDir = "~\/Downloads\/dianshu-market"  — 下载落盘目录/);
  assert.match(out, /apiDataKeep = false（默认 true）/);

  const set = await h.byName.dianshu_config.execute({ action: "set", component: "dianshu-data", key: "apiDataKeep", value: true }, {});
  assert.match(set, /✅ apiDataKeep 已更新：dianshu-data = true/);
  assert.deepEqual(seen[1], { action: "set", rowId: "dianshu-data", key: "apiDataKeep", value: true });

  // 显式 null → 恢复默认，仍透传 null。
  await h.byName.dianshu_config.execute({ action: "set", component: "dianshu-data", key: "outputDir", value: null }, {});
  assert.equal(seen[2].value, null);

  await assert.rejects(() => h.byName.dianshu_config.execute({ action: "set", component: "dianshu-data" }, {}), /set 需要 key/);
  await assert.rejects(() => h.byName.dianshu_config.execute({ action: "set", component: "dianshu-data", key: "bad", value: 1 }, {}), /未知字段/);
  assert.match(await h.byName.dianshu_config.execute({ action: "zzz" }, {}), /get\/set/);
});
