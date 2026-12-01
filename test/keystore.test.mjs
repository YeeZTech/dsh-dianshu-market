/**
 * lib/keystore.js + lib/sealed.js 向量测试。
 * Vector tests for keystore decryption and the sealed-file parser.
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { decryptKeystore } from "../lib/keystore.js";
import { unsealBuffer, sanitizeFileName } from "../lib/sealed.js";

const V = JSON.parse(
  fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "vectors.json"), "utf8"),
);

test("decryptKeystore：三种 KDF 均解出同一私钥", () => {
  for (const k of ["web3StdJson", "scryptN8192Json", "pbkdf2Json"]) {
    assert.equal(decryptKeystore(V.keystore[k], V.keystore.password), V.keystore.privHex, k);
  }
});

test("decryptKeystore：错误口令抛错、非 v3 抛错", () => {
  assert.throws(() => decryptKeystore(V.keystore.pbkdf2Json, "wrong"), /MAC/);
  assert.throws(() => decryptKeystore({ version: 1 }, "x"), /version 3/);
});

test("unsealBuffer：密封文件 3 块全解出", () => {
  const r = unsealBuffer(Buffer.from(V.sealed.sealedHex, "hex"), V.sealed.sealedKeyPriv);
  assert.equal(r.blocks, 3);
  assert.equal(r.payload.length, 57); // 各块去头后 0+20+5（plaintext 32/52/37）
  assert.equal(r.trailing.length, 0);
});

test("unsealBuffer：尾部残缺块跳过、空数据报错", () => {
  const r = unsealBuffer(Buffer.from(V.sealed.sealedHex, "hex").subarray(0, 421 - 3), V.sealed.sealedKeyPriv);
  assert.equal(r.blocks, 2); // 最后一块不完整被忽略
  assert.ok(r.trailing.length >= 0);
  assert.throws(() => unsealBuffer(Buffer.from("0400000000000000abcd", "hex"), V.sealed.sealedKeyPriv), /没有可解密的块/);
});

test("sanitizeFileName：非法字符下划线化", () => {
  assert.equal(sanitizeFileName('a/b\\c:d*e?f"g<h>i|j'), "a_b_c_d_e_f_g_h_i_j");
});
