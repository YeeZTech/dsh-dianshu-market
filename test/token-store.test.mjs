/**
 * lib/token-store.js 单元测试——用假 credentials 缝验证三层解析与降级。
 * Token-store tests: fake credentials seam, three-tier resolution,
 * graceful degradation when the seam is absent or half-capable.
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import { LIB_TOKEN_ENV_NAME, LIB_TOKEN_RECORD_KEY, SSH_TOKEN_RECORD_KEY, TOKEN_ENV_NAME, TOKEN_RECORD_KEY, createSshPasswordBook, createTokenStore } from "../lib/token-store.js";
import { isRecordKey } from "../lib/credential-key.js";
import { setActiveEnv } from "../lib/env.js";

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

test("环境分键（v0.11.2）：主站 store 跟随当前环境，两环境登录态互不踩", async () => {
  // 背景：旧版一把 dianshu/token 不分环境，env=test 后拿生产存量 token
  // 请求 test API 必 401（2026-12-24 实测）。分键后各存各的。
  setActiveEnv("test");
  try {
    const seam = fakeSeam();
    const store = createTokenStore({ getCredentials: () => seam });
    await store.set("TEST_T");
    assert.equal(seam.records.get("dianshu/token-test").payload.token, "TEST_T");
    assert.equal(seam.records.has("dianshu/token"), false, "test 键绝不碰生产记录");
    assert.equal(await store.read(), "TEST_T");
    // 键名过宿主合法性校验（两段、小写）
    assert.equal(isRecordKey("dianshu/token-test"), true);
    // 构造后切环境，同一实例下一次读取就跟着变（volatile 语义）
    setActiveEnv("production");
    assert.equal(await store.read(), "", "生产键里没有这个 token");
    await store.set("PROD_T");
    assert.equal(seam.records.get("dianshu/token").payload.token, "PROD_T");
  } finally {
    setActiveEnv("production");
  }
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
  assert.equal(records.get("dianshu/lib-token").payload.token, "LIB_T");
  assert.equal(await market.read(), "MAIN_T");
  assert.equal(await lib.read(), "LIB_T");
  await lib.clear();
  assert.equal(await lib.read(), "");
  assert.equal(await market.read(), "MAIN_T", "清 lib 不能碰主站");
});

// ── v0.9.11 记录键格式守卫 / record-key format guard ──────────────
test("sshPasswordBook：按主机键全部通过宿主记录键校验", async () => {
  const written = [];
  const records = new Map();
  const cred = {
    modifyRecord: async (k, fn) => { written.push(k); const cur = records.get(k); const next = fn(cur); if (next === undefined) records.delete(k); else records.set(k, next); return next; },
    readRecord: async (k) => records.get(k),
    deleteRecord: async (k) => { records.delete(k); },
    listRecords: async () => [...records.keys()],
  };
  const book = createSshPasswordBook({ getCredentials: () => cred });
  await book.set("ubuntu@10.10.10.52", "PW1");
  await book.set("box.example.com", "PW2");
  // 键必须两段、每段 ^[a-z][a-z0-9-]*$（宿主 rc.5 硬校验）
  for (const k of written) assert.match(k, /^[a-z][a-z0-9-]*\/[a-z][a-z0-9-]*$/u, `非法键: ${k}`);
  assert.ok(records.has("dianshu/ssh-10-10-10-52"), "IP 键应点号转连字符");
  assert.ok(records.has("dianshu/ssh-box-example-com"));
  assert.equal(await book.read("10.10.10.52"), "PW1");
  const hosts = await book.hosts();
  assert.deepEqual(hosts.sort(), ["10-10-10-52", "box-example-com"]);
  assert.ok(!hosts.includes("password"), "旧单键不得混进主机清单");
});

test("sshPasswordBook：旧单键 dianshu/ssh-password 读兼容", async () => {
  const records = new Map([["dianshu/ssh-password", { kind: "grant", payload: { password: "OLD" } }]]);
  const cred = {
    modifyRecord: async (k, fn) => { const cur = records.get(k); const next = fn(cur); if (next === undefined) records.delete(k); else records.set(k, next); return next; },
    readRecord: async (k) => records.get(k),
  };
  const book = createSshPasswordBook({ getCredentials: () => cred });
  assert.equal(await book.read("203.0.113.99"), "OLD", "无按主机记录时回落旧单键");
  assert.equal(await book.hasLegacy(), true);
});

test("credential-key：hostRecordKey 与 isRecordKey 边界", async () => {
  const m = await import("../lib/credential-key.js");
  assert.equal(m.hostRecordKey("203.0.113.10"), "dianshu/ssh-203-0-113-10");
  assert.equal(m.hostRecordKey("SSH://Box.Example.COM"), "dianshu/ssh-box-example-com");
  assert.equal(m.isRecordKey("dianshu/token"), true);
  assert.equal(m.isRecordKey("dianshu/libToken"), false, "大写段必须拒绝（历史事故键）");
  assert.equal(m.isRecordKey("dianshu/ssh/10.10.10.52"), false, "三段+点号必须拒绝");
  assert.throws(() => m.hostRecordKey(""), /为空/);
});
