/**
 * lib/sdk.js + lib/workspace.js 测试。
 * Data-API SDK flow (mock gateway) + workspace ledger tests.
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { createSdkClient } from "../lib/sdk.js";
import { createWorkspace, readFileWindow } from "../lib/workspace.js";
import { generateEncryptedInput, decryptInput, publicKeyFromPrivate } from "../lib/crypto.js";
import { Buffer } from "node:buffer";

// ---------- SDK ----------

/** 把响应加密到调用方 credential（即 SDK 的 localPub）*/
function respToSdk(init, payload, code = 100) {
  const pkg = generateEncryptedInput(init.headers.credential, Buffer.from(payload, "utf8"));
  return {
    ok: true, status: 200,
    async text() { return JSON.stringify({ resultCode: code, data: { encrypted_result: Buffer.from(pkg).toString("hex") } }); },
  };
}
const DIAN_PUB = publicKeyFromPrivate("22".repeat(32));
function resp(body) {
  const text = JSON.stringify(body);
  return { ok: true, status: 200, async text() { return text; } };
}

test("createSdkClient：参数加密包可被对端私钥解开（结构级）", async () => {
  // 用固定 keypair 注入 + 手动走加密路径：验证 encrypted_param 布局正确
  const privB = "60d61a1d92b26608016dba8cb8e8e96fd44d5dee0a0415a024657e47febcced8";
  let captured;
  const impl = async (url, init = {}) => {
    if (String(url).includes("/api/privateKey")) {
      return resp({ resultCode: 100, data: { apiHash: "h", dianPkey: DIAN_PUB, enclaveHash: "bb".repeat(32) } });
    }
    captured = { url: String(url), init };
    // 用 sdk 的 localPub（credential 头）反向构造响应：加密 "{}" 给 localPub
    const pkg = generateEncryptedInput(init.headers.credential, Buffer.from('{"ok":1}', "utf8"));
    return resp({ resultCode: 100, data: { encrypted_result: Buffer.from(pkg).toString("hex") } });
  };
  const sdk = await createSdkClient({ appCode: "AC", uniqueApiId: "U9", fetchImpl: impl, log: () => {}, keypair: { priv: privB } });
  // localPub 由 priv 自动推导并暴露给测试
  const out = await sdk.post({ q: "1" });
  assert.equal(out, '{"ok":1}');
  const inner = JSON.parse(Buffer.from(JSON.parse(captured.init.body).params, "hex").toString("utf8"));
  assert.equal(inner.shu_pkey, sdk.localPub);
  // 解 encrypted_param 得 API 参数明文
  const plain = JSON.parse(decryptInput(privB, Buffer.from(inner.encrypted_param, "hex")).toString("utf8"));
  assert.equal(plain.api_hash, "h");
  assert.equal(plain.api_method, "POST");
  assert.deepEqual(plain.api_body, { q: "1" });
  assert.match(captured.url, /\/api\/post\/U9$/);
});

test("createSdkClient：GET 走 query 且参数进 api_param", async () => {
  const privB = "71d61a1d92b26608016dba8cb8e8e96fd44d5dee0a0415a024657e47febcced9";
  let captured;
  const impl = async (url, init = {}) => {
    if (String(url).includes("/api/privateKey")) {
      return resp({ resultCode: 100, data: { apiHash: "h2", dianPkey: DIAN_PUB, enclaveHash: "dd".repeat(32) } });
    }
    captured = { url: String(url) };
    return respToSdk(init, "res", 200);
  };
  const sdk = await createSdkClient({ appCode: "A", uniqueApiId: "G1", fetchImpl: impl, log: () => {}, keypair: { priv: privB } });
  const out = await sdk.get({ x: "9" });
  assert.equal(out, "res");
  const qs = captured.url.split("?")[1];
  const inner = JSON.parse(Buffer.from(qs, "hex").toString("utf8"));
  const plain = JSON.parse(decryptInput(privB, Buffer.from(inner.encrypted_param, "hex")).toString("utf8"));
  assert.equal(plain.api_method, "GET");
  assert.deepEqual(plain.api_param, { x: "9" });
});

test("createSdkClient：明文响应原样返回；坏 resultCode 抛错", async () => {
  let mode = "plain";
  const impl = async (url, init = {}) => {
    if (String(url).includes("/api/privateKey")) {
      if (mode === "fail") return resp({ resultCode: 500, resultDesc: "nope" });
      return resp({ resultCode: 100, data: { apiHash: "h", dianPkey: DIAN_PUB, enclaveHash: "ff".repeat(32) } });
    }
    return resp({ resultCode: 200, data: { plain_field: "abc" } });
  };
  const sdk = await createSdkClient({ appCode: "A", uniqueApiId: "U", fetchImpl: impl, log: () => {} });
  const out = await sdk.post({});
  assert.match(out, /plain_field/);
  mode = "fail";
  await assert.rejects(createSdkClient({ appCode: "A", uniqueApiId: "U", fetchImpl: impl, log: () => {} }), /nope|配置失败/);
});

// ---------- Workspace ----------

test("workspace：记录/查询/覆盖/上限/forget", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-ws-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const ws = createWorkspace({ getOutputDir: () => dir });
  ws.record({ taskCode: "A", outPath: path.join(dir, "a.csv"), size: 10, blocks: 1 });
  ws.record({ taskCode: "A", outPath: path.join(dir, "a2.csv"), size: 11 }); // 覆盖
  assert.equal(ws.entries().length, 1);
  assert.equal(ws.find("A").outPath.endsWith("a2.csv"), true);
  for (let i = 0; i < 205; i++) ws.record({ taskCode: `T${i}`, outPath: "/tmp/x" });
  assert.ok(ws.entries().length <= 200);
  assert.equal(ws.forget("T204"), 1); // 205 条 + 上限 200：T0 已被挤出，T204 还在
  assert.equal(ws.find("T0"), null);
  ws.forget();
  assert.equal(ws.entries().length, 0);
});

test("workspace：resolve 拒绝 ..，listFiles 跳过台账/临时件", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-ws2-"));
  fs.writeFileSync(path.join(dir, "data.csv"), "a\n1\n");
  fs.writeFileSync(path.join(dir, "_sealed_123"), "x");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const ws = createWorkspace({ getOutputDir: () => dir });
  assert.equal(ws.resolve("data.csv"), path.join(dir, "data.csv"));
  assert.throws(() => ws.resolve("../etc/passwd"), /\.\./);
  const { files } = ws.listFiles();
  assert.deepEqual(files.map((f) => f.name), ["data.csv"]);
});

test("readFileWindow：前 N 行与总行数", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-rw-"));
  const f = path.join(dir, "t.txt");
  fs.writeFileSync(f, Array.from({ length: 100 }, (_, i) => `line${i}`).join("\n") + "\n");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const r = readFileWindow(f, 3);
  assert.equal(r.text.split("\n").length, 3);
  assert.equal(r.totalLines, 100);
  assert.equal(r.sampled, false);
});
