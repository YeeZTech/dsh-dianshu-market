/**
 * lib/token-store.js 单元测试——用假 credentials 缝验证三层解析与降级。
 * Token-store tests: fake credentials seam, three-tier resolution,
 * graceful degradation when the seam is absent or half-capable.
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import { LIB_TOKEN_ENV_NAME, LIB_TOKEN_RECORD_KEY, TOKEN_ENV_NAME, TOKEN_RECORD_KEY, createTokenStore } from "../lib/token-store.js";

/**
 * 构造内存版 credentials 缝（record + ref 两层）。
 * In-memory credentials seam (record + reference tiers).
 * @param {{noRecord?:boolean,noRef?:boolean}} [opts] 裁剪能力 / capability cuts
 */
function fakeSeam(opts = {}) {
  const records = new Map();
  const refs = new Map();
  const seam = {
    records,
    refs,
    async readRecord(k) { return records.get(k); },
    async modifyRecord(k, fn) { const r = fn(records.get(k)); if (r === undefined) records.delete(k); else records.set(k, r); return r; },
    async deleteRecord(k) { records.delete(k); },
    async resolve(name) { return refs.has(name) ? { value: refs.get(name), source: "reference" } : undefined; },
    async set(name, v) { refs.set(name, v); },
    async unset(name) { refs.delete(name); },
    async describeRecord(k) { return { configured: records.has(k), source: "record" }; },
    async describe(n) { return { configured: refs.has(n), source: "reference" }; },
  };
  if (opts.noRecord) { delete seam.readRecord; delete seam.modifyRecord; delete seam.deleteRecord; delete seam.describeRecord; }
  if (opts.noRef) { delete seam.resolve; delete seam.set; delete seam.unset; delete seam.describe; }
  return seam;
}

test("read：记录层优先，且读取 savedAt 元数据不影响取值", async () => {
  const seam = fakeSeam();
  const store = createTokenStore({ getCredentials: () => seam });
  await store.set("REC_TOKEN");
  assert.equal(await store.read(), "REC_TOKEN");
  const rec = seam.records.get(TOKEN_RECORD_KEY);
  assert.equal(rec.kind, "grant");
  assert.ok(rec.payload.savedAt, "记录带 savedAt 供 UI 展示");
});

test("read：无记录退引用层；set 在缺 modifyRecord 时落引用", async () => {
  const seam = fakeSeam({ noRecord: true });
  const store = createTokenStore({ getCredentials: () => seam });
  await store.set("REF_TOKEN");
  assert.equal(seam.refs.get(TOKEN_ENV_NAME), "REF_TOKEN");
  assert.equal(await store.read(), "REF_TOKEN");
});

test("read：缝完全缺席时兜到 process.env，且可清理", async () => {
  const store = createTokenStore({ getCredentials: () => undefined });
  process.env[TOKEN_ENV_NAME] = " ENV_T ";
  try {
    assert.equal(await store.read(), "ENV_T"); // trim 生效
    assert.deepEqual(await store.status(), { configured: true, source: "env" });
  } finally {
    delete process.env[TOKEN_ENV_NAME];
  }
  assert.equal(await store.read(), "");
});

test("set：空串拒写；首尾空白自动去除", async () => {
  const seam = fakeSeam();
  const store = createTokenStore({ getCredentials: () => seam });
  await assert.rejects(() => store.set("   "), /不能为空/);
  await store.set("  T1  ");
  assert.equal(await store.read(), "T1");
});

test("clear：记录与引用两层都清空，且幂等", async () => {
  const seam = fakeSeam();
  const store = createTokenStore({ getCredentials: () => seam });
  await store.set("T1");
  seam.refs.set(TOKEN_ENV_NAME, "R1");
  await store.clear();
  assert.equal(await store.read(), "");
  await store.clear(); // 再来一次不报错 / idempotent
});

test("status：三来源逐一探测，值本身绝不出现在状态里", async () => {
  const seam = fakeSeam();
  const store = createTokenStore({ getCredentials: () => seam });
  assert.deepEqual(await store.status(), { configured: false, source: "none" });
  await store.set("SECRET123");
  const st = await store.status();
  assert.equal(st.configured, true);
  assert.equal(st.source, "record");
  assert.ok(!JSON.stringify(st).includes("SECRET123"), "状态里绝不带 token 值");
});

test("readRecord 抛错 → 降级引用层而不是崩", async () => {
  const seam = fakeSeam();
  seam.readRecord = async () => { throw new Error("backend down"); };
  seam.refs.set(TOKEN_ENV_NAME, "FALLBACK");
  const store = createTokenStore({ getCredentials: () => seam });
  assert.equal(await store.read(), "FALLBACK");
});

test("mask：短值全遮，长值留首尾 4 位", () => {
  const store = createTokenStore({});
  assert.equal(store.mask(""), "(无 / none)");
  assert.equal(store.mask("12345678"), "****");
  const m = store.mask("eyJhbGciOiJIUzI1NiIs");
  assert.equal(m, "eyJh…NiIs");
});

test("记录键符合 <owner>/<id> 规范", () => {
  assert.equal(TOKEN_RECORD_KEY, "dianshu/token");
  assert.match(TOKEN_ENV_NAME, /^[A-Z_][A-Z0-9_]*$/); // POSIX 标识符形态
});

test("双实例：主站与知识库凭据互不可见（v0.7.0 组件化）", async () => {
  const records = new Map();
  const refs = new Map();
  const cred = {
    readRecord: async (k) => records.get(k),
    modifyRecord: async (k, fn) => {
      const cur = records.get(k);
      const next = fn(cur);
      if (next === undefined) records.delete(k);
      else records.set(k, next);
      return next;
    },
    set: async (k, v) => { refs.set(k, v); },
    unset: async (k) => { refs.delete(k); },
    resolve: async (k) => (refs.has(k) ? { value: refs.get(k) } : undefined),
    describe: async (k) => ({ configured: refs.has(k), writable: true }),
    deleteRecord: async (k) => { records.delete(k); },
  };
  const market = createTokenStore({ getCredentials: () => cred });
  const lib = createTokenStore({ getCredentials: () => cred, recordKey: LIB_TOKEN_RECORD_KEY, envName: LIB_TOKEN_ENV_NAME });
  await market.set("MAIN_T");
  await lib.set("LIB_T");
  assert.equal(records.get("dianshu/token").payload.token, "MAIN_T");
  assert.equal(records.get("dianshu/libToken").payload.token, "LIB_T");
  assert.equal(await market.read(), "MAIN_T");
  assert.equal(await lib.read(), "LIB_T");
  await lib.clear();
  assert.equal(await lib.read(), "");
  assert.equal(await market.read(), "MAIN_T", "清 lib 不能碰主站");
});
