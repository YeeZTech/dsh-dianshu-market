/**
 * lib/config-api.js 单元测试：字段元数据提取、值归一、读写处理器。
 * Unit tests for the component config bridge (schema extraction, value
 * coercion, read/write handler against a fake configEditor).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  fieldVal, fieldSpecs, coerceValue, findLayer, findEntry, makeConfigHandler,
} from "../lib/config-api.js";

/** 仿 schemastery 的 object schema（dict + meta）。 */
/** Schemastery-shaped fake schema: {dict:{key:{type,meta}}}. */
function fakeSchema() {
  return {
    dict: {
      apiUrl: { type: "string", meta: { default: "https://api.dianshudata.com", description: "API 基址" } },
      requestTimeoutMs: { type: "number", meta: { default: 30000, min: 1000, step: 1 } },
      apiDataKeep: { type: "boolean", meta: { default: true } },
      dsboxCmdHost: { type: "string", meta: { default: "" } },
    },
  };
}

/** 假 configEditor：configuration() 返回宿主真实形状。 */
/** Fake editor with the host's configuration() shape. */
function fakeEditor({ inherited = {}, override = {}, fiber = { state: "ACTIVE" }, id = "dianshu-data" } = {}) {
  const edits = [];
  return {
    edits,
    configuration: () => [{ entry: { options: { id, config: { ...override } }, fiber }, inherited, override }],
    edit: async (entry, change) => {
      edits.push(change(entry.options.config ?? {}, inherited));
    },
  };
}

test("fieldSpecs：从 dict 提取 key/type/default/description/min/step", () => {
  const specs = fieldSpecs(fakeSchema());
  assert.deepEqual(specs.map((s) => s.key), ["apiUrl", "requestTimeoutMs", "apiDataKeep", "dsboxCmdHost"]);
  const t = specs.find((s) => s.key === "requestTimeoutMs");
  assert.equal(t.type, "number");
  assert.equal(t.default, 30000);
  assert.equal(t.min, 1000);
  assert.equal(t.step, 1);
  assert.equal(fieldSpecs(undefined).length, 0, "空 schema 不崩");
});

test("coerceValue：布尔/数字/整数/min 界/字符串空值规则", () => {
  const specs = Object.fromEntries(fieldSpecs(fakeSchema()).map((s) => [s.key, s]));
  assert.equal(coerceValue(specs.apiDataKeep, "true"), true);
  assert.equal(coerceValue(specs.apiDataKeep, 0), false);
  assert.throws(() => coerceValue(specs.apiDataKeep, "yes"), /expects true\/false/);
  assert.equal(coerceValue(specs.requestTimeoutMs, "45000"), 45000);
  assert.throws(() => coerceValue(specs.requestTimeoutMs, "abc"), /expects a number/);
  assert.throws(() => coerceValue(specs.requestTimeoutMs, "30000.5"), /整数|integer/);
  assert.throws(() => coerceValue(specs.requestTimeoutMs, "500"), /不能小于 1000/);
  assert.equal(coerceValue(specs.apiUrl, " https://x "), "https://x");
  assert.throws(() => coerceValue(specs.apiUrl, "  "), /不能为空/);
  assert.equal(coerceValue(specs.dsboxCmdHost, ""), "", "默认空串的字段允许清空");
});

test("fieldVal：volatile {get()} 与裸值两态", () => {
  assert.equal(fieldVal({ get: () => 7 }, 1), 7);
  assert.equal(fieldVal({ get: () => undefined }, 1), 1);
  assert.equal(fieldVal("s", "d"), "s");
  assert.equal(fieldVal(null, "d"), "d");
});

test("findLayer/findEntry：按 options.id 匹配行", () => {
  const ed = fakeEditor({ id: "dianshu-lib" });
  assert.equal(findLayer(ed, "dianshu-lib")?.entry.options.id, "dianshu-lib");
  assert.equal(findEntry(ed, "dianshu-lib")?.options.id, "dianshu-lib");
  assert.equal(findLayer(ed, "dianshu-data"), undefined);
  assert.equal(findEntry(undefined, "x"), undefined, "editor 缺失不崩");
});

test("handleConfig get：override > inherited > schema 默认", async () => {
  const editor = fakeEditor({
    inherited: { apiUrl: "https://inherited", requestTimeoutMs: 20000 },
    override: { apiUrl: "https://override" },
  });
  const handle = makeConfigHandler({
    rows: [{ rowId: "dianshu-data", schema: fakeSchema() }],
    getConfigEditor: () => editor,
  });
  const out = await handle({ action: "get" });
  assert.equal(out.ok, true);
  const fields = Object.fromEntries(out.rows[0].fields.map((f) => [f.key, f.current]));
  assert.equal(fields.apiUrl, "https://override");
  assert.equal(fields.requestTimeoutMs, 20000);
  assert.equal(fields.apiDataKeep, true, "两层都没有 → schema 默认");
  assert.equal(out.rows[0].entryFound, true);
});

test("handleConfig set：写 override 键并保留其他键", async () => {
  const editor = fakeEditor({ override: { apiUrl: "https://keep-me" } });
  const handle = makeConfigHandler({
    rows: [{ rowId: "dianshu-data", schema: fakeSchema() }],
    getConfigEditor: () => editor,
  });
  const out = await handle({ action: "set", rowId: "dianshu-data", key: "requestTimeoutMs", value: "60000" });
  assert.deepEqual(out, { ok: true, key: "requestTimeoutMs", results: [{ rowId: "dianshu-data", value: 60000 }] });
  assert.deepEqual(editor.edits[0], { apiUrl: "https://keep-me", requestTimeoutMs: 60000 });
});

test("handleConfig set 省略 rowId → 扇出到所有声明该 key 的行", async () => {
  // v0.9.7：outputDir 同存于市场行与安全柜行，聊天里改「下载目录」要一次改齐。
  // Omitting rowId fans out to every row declaring the key.
  const editor = {
    edits: [],
    configuration: () => [
      { entry: { options: { id: "dianshu", config: {} }, fiber: { state: "ACTIVE" } }, inherited: {}, override: {} },
      { entry: { options: { id: "dianshu-safebox", config: {} }, fiber: { state: "ACTIVE" } }, inherited: {}, override: {} },
    ],
    edit: async (entry, change) => { editor.edits.push(change(entry.options.config ?? {}, {})); },
  };
  const handle = makeConfigHandler({
    rows: [
      { rowId: "dianshu", schema: fakeSchema() },
      { rowId: "dianshu-safebox", schema: fakeSchema() },
      { rowId: "dianshu-lib", schema: { dict: { libBaseUrl: { type: "string", default: "x", meta: { volatile: true, description: "d" } } } } },
    ],
    getConfigEditor: () => editor,
  });
  const out = await handle({ action: "set", key: "apiUrl", value: "https://both" });
  assert.equal(out.ok, true);
  assert.deepEqual(out.results.map((r) => r.rowId).sort(), ["dianshu", "dianshu-safebox"]);
  assert.equal(out.results[0].value, "https://both");
  assert.equal(editor.edits.length, 2, "两行各写一次");
  const miss = await handle({ action: "set", key: "nope", value: 1 });
  assert.equal(miss.ok, false);
  assert.match(miss.message, /未知字段/);
});

test("handleConfig set value:null → 删除该 override 键（回落 inherited/默认）", async () => {
  const editor = fakeEditor({ override: { apiUrl: "https://custom", requestTimeoutMs: 9999 } });
  const handle = makeConfigHandler({
    rows: [{ rowId: "dianshu-data", schema: fakeSchema() }],
    getConfigEditor: () => editor,
  });
  const out = await handle({ action: "set", rowId: "dianshu-data", key: "apiUrl", value: null });
  assert.equal(out.ok, true);
  assert.equal("apiUrl" in editor.edits[0], false, "键必须被删除而非写 undefined/null");
  assert.deepEqual(editor.edits[0], { requestTimeoutMs: 9999 });
});

test("handleConfig 错误路径：未知行/未知字段/行未激活/校验失败都返回 ok:false", async () => {
  const editor = fakeEditor();
  const handle = makeConfigHandler({
    rows: [{ rowId: "dianshu-data", schema: fakeSchema() }],
    getConfigEditor: () => editor,
  });
  assert.match((await handle({ action: "set", rowId: "nope", key: "apiUrl", value: "x" })).message, /未知组件/);
  assert.match((await handle({ action: "set", rowId: "dianshu-data", key: "nope", value: "x" })).message, /未知字段/);
  const ghost = makeConfigHandler({
    rows: [{ rowId: "dianshu-data", schema: fakeSchema() }],
    getConfigEditor: () => fakeEditor({ id: "someone-else" }),
  });
  assert.match((await ghost({ action: "set", rowId: "dianshu-data", key: "apiUrl", value: "x" })).message, /未激活/);
  assert.match((await handle({ action: "set", rowId: "dianshu-data", key: "requestTimeoutMs", value: "x" })).message, /expects a number/);
  assert.match((await handle({ action: "wat" })).message, /未知操作/);
});

test("handleConfig：edit 抛错（宿主 entry 失效文案）被捕获为 ok:false", async () => {
  const editor = fakeEditor();
  editor.edit = async () => { throw new Error("Configuration entry is no longer available"); };
  const handle = makeConfigHandler({
    rows: [{ rowId: "dianshu-data", schema: fakeSchema() }],
    getConfigEditor: () => editor,
  });
  const out = await handle({ action: "set", rowId: "dianshu-data", key: "apiUrl", value: "https://x" });
  assert.equal(out.ok, false);
  assert.match(out.message, /no longer available/);
});
