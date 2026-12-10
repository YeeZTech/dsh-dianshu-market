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

test("unsealBuffer：密封文件 3 条记录全解出且哈希校验通过", () => {
  const r = unsealBuffer(Buffer.from(V.sealed.sealedHex, "hex"), V.sealed.sealedKeyPriv);
  assert.equal(r.blocks, 3);
  assert.equal(r.pieces, 3);
  assert.equal(r.verified, true);
  assert.equal(r.payload.length, 57); // 19 + 19 + 19
});

test("unsealBuffer：截断与空数据都明确报错", () => {
  // 截掉尾部 → 末尾 header 不完整/魔数读不到
  assert.throws(
    () => unsealBuffer(Buffer.from(V.sealed.sealedHex, "hex").subarray(0, 500), V.sealed.sealedKeyPriv),
    /不是密封文件|文件太小|截断/,
  );
  // 只有 10 字节
  assert.throws(
    () => unsealBuffer(Buffer.from("0400000000000000abcd", "hex"), V.sealed.sealedKeyPriv),
    /文件太小/,
  );
});

test("sanitizeFileName：非法字符下划线化", () => {
  assert.equal(sanitizeFileName('a/b\\c:d*e?f"g<h>i|j'), "a_b_c_d_e_f_g_h_i_j");
});
