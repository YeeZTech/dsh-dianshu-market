import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  sealFile,
  toNtInput,
  batchToPackage,
  blockInfoToBuffer,
  headerToBuffer,
  hashSeed,
  MAGIC_HEX,
  FILE_VERSION,
  HEADER_SIZE,
  BLOCK_INFO_SIZE,
  MAX_ITEM_SIZE,
} from "../lib/seal.js";
import {
  unsealBuffer,
  unsealToFile,
  verifySealedFile,
  readSealedHeader,
  ntpackageToItems,
  sanitizeFileName,
  MAGIC_HEX as UNSEAL_MAGIC,
  HEADER_SIZE as UNSEAL_HEADER_SIZE,
} from "../lib/sealed.js";
import { publicKeyFromPrivate } from "../lib/crypto.js";
import { keccak256 } from "../lib/keccak.js";

/** 固定私钥：dataHash 只依赖明文，与密钥无关，便于做 golden 断言。 */
const SKEY = "11".repeat(32);
const PKEY = publicKeyFromPrivate(SKEY);

/** 与官方对拍时用的同一份明文（100000 字节递增序列）。 */
const PLAIN = Buffer.from(Array.from({ length: 100000 }, (_, i) => i % 256));

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "sealed-test-"));

function tmp(name) {
  return path.join(tmpDir, name);
}

function writePlain(name, buf) {
  const p = tmp(name);
  fs.writeFileSync(p, buf);
  return p;
}

test("sealFile → unsealToFile 闭环，字节完全还原", async () => {
  const inPath = writePlain("plain.bin", PLAIN);
  const sealedPath = tmp("plain.sealed");
  const outPath = tmp("restored.bin");

  const meta = await sealFile({ inPath, outPath: sealedPath, publicKey: PKEY, privateKey: SKEY });
  assert.equal(meta.fileSize, PLAIN.length);
  assert.equal(meta.itemNumber, 2); // 100000 = 64KiB + 34464
  assert.equal(meta.blockNumber, 1);

  // golden：与官方 meta-encryptor 对同一份明文算出的 data_hash 完全一致
  assert.equal(meta.dataHash, "9db3e8986f44125ab74ff13a18e421b4e78d9bf5b1d87d408583d1cfc93283f1");

  const r = await unsealToFile(sealedPath, outPath, SKEY);
  assert.equal(r.bytes, PLAIN.length);
  assert.equal(r.items, 2);
  assert.equal(r.verified, true);
  assert.deepEqual(fs.readFileSync(outPath), PLAIN);
});

test("unsealBuffer 与 unsealToFile 结果一致", async () => {
  const inPath = writePlain("plain2.bin", PLAIN.subarray(0, 70000));
  const sealedPath = tmp("plain2.sealed");
  await sealFile({ inPath, outPath: sealedPath, publicKey: PKEY, privateKey: SKEY });

  const r = unsealBuffer(fs.readFileSync(sealedPath), SKEY);
  assert.equal(r.verified, true);
  assert.deepEqual(r.payload, PLAIN.subarray(0, 70000));
});

test("篡改任意一个密文字节 → 校验失败", async () => {
  const inPath = writePlain("plain3.bin", PLAIN);
  const sealedPath = tmp("plain3.sealed");
  await sealFile({ inPath, outPath: sealedPath, publicKey: PKEY, privateKey: SKEY });

  const buf = fs.readFileSync(sealedPath);
  buf[100] ^= 0xff; // item 区域内部
  assert.throws(() => unsealBuffer(buf, SKEY), /解密块失败|校验失败/);
});

test("魔数不对 / 版本不对 / 太短 → 明确报错", async () => {
  const inPath = writePlain("plain4.bin", Buffer.from("hello sealed"));
  const sealedPath = tmp("plain4.sealed");
  await sealFile({ inPath, outPath: sealedPath, publicKey: PKEY, privateKey: SKEY });
  const good = fs.readFileSync(sealedPath);

  const badMagic = Buffer.from(good);
  badMagic[badMagic.length - UNSEAL_HEADER_SIZE] = 0x00;
  assert.throws(() => unsealBuffer(badMagic, SKEY), /不是密封文件/);

  const badVersion = Buffer.from(good);
  badVersion.writeBigUInt64LE(BigInt(FILE_VERSION + 1), badVersion.length - UNSEAL_HEADER_SIZE + 8);
  assert.throws(() => unsealBuffer(badVersion, SKEY), /不支持的密封文件版本/);

  assert.throws(() => unsealBuffer(Buffer.alloc(10), SKEY), /文件太小/);

  const fh = await fs.promises.open(sealedPath, "r");
  try {
    const header = await readSealedHeader(fh, good.length);
    assert.equal(header.magic, MAGIC_HEX);
    assert.equal(header.version, FILE_VERSION);
    assert.equal(header.itemNumber, 1);
    assert.equal(header.contentSize, good.length - HEADER_SIZE - BLOCK_INFO_SIZE);
  } finally {
    await fh.close();
  }
});

test("ntpackageToItems：正常解包与边界", () => {
  const items = [toNtInput(Buffer.from("abc")), toNtInput(Buffer.from("defg"))];
  const pkg = batchToPackage(items);
  const got = ntpackageToItems(pkg);
  assert.equal(got.length, 2);
  assert.deepEqual(Buffer.from(got[0]), items[0]);
  assert.deepEqual(Buffer.from(got[1]), items[1]);

  const badTag = Buffer.from(pkg);
  badTag.writeUInt32LE(0x11111111, 0);
  assert.throws(() => ntpackageToItems(badTag), /NT 包标记异常/);

  const tooShort = Buffer.from(pkg.subarray(0, 10));
  assert.throws(() => ntpackageToItems(tooShort), /NT 包太短/);

  const zero = Buffer.alloc(12);
  zero.writeUInt32LE(0x82c4e8d8, 0);
  zero.writeBigUInt64LE(0n, 4);
  assert.throws(() => ntpackageToItems(zero), /没有 item/);
});

test("空文件拒绝封装（发布前置校验）", async () => {
  const inPath = writePlain("empty.bin", Buffer.alloc(0));
  await assert.rejects(
    sealFile({ inPath, outPath: tmp("empty.sealed"), publicKey: PKEY, privateKey: SKEY }),
    /源文件为空/,
  );
});

test("非法密钥格式直接拒绝", async () => {
  const inPath = writePlain("plain5.bin", Buffer.from("x"));
  await assert.rejects(
    sealFile({ inPath, outPath: tmp("x.sealed"), publicKey: "abcd", privateKey: SKEY }),
    /公钥格式异常/,
  );
  await assert.rejects(
    sealFile({ inPath, outPath: tmp("x.sealed"), publicKey: PKEY, privateKey: "zz" }),
    /私钥格式异常/,
  );
});

test("格式常量与官方 limits 一致", () => {
  assert.equal(MAX_ITEM_SIZE, 64 * 1024);
  assert.equal(MAGIC_HEX, "1fe2ef7f3ed18847");
  assert.equal(UNSEAL_MAGIC, MAGIC_HEX);
  assert.equal(FILE_VERSION, 2);
  assert.equal(HEADER_SIZE, 64);
  assert.equal(UNSEAL_HEADER_SIZE, HEADER_SIZE);
  assert.equal(BLOCK_INFO_SIZE, 32);
  assert.equal(hashSeed().toString("hex"), keccak256(Buffer.from("Fidelius")).toString("hex"));
});

test("头部/块信息/文件名工具字节布局", () => {
  const h = headerToBuffer({ blockNumber: 3, itemNumber: 500, dataHash: Buffer.alloc(32, 0xab) });
  assert.equal(h.length, 64);
  assert.equal(h.subarray(0, 8).toString("hex"), MAGIC_HEX);
  assert.equal(Number(h.readBigUInt64LE(8)), FILE_VERSION);
  assert.equal(Number(h.readBigUInt64LE(16)), 3);
  assert.equal(Number(h.readBigUInt64LE(24)), 500);
  assert.equal(h.subarray(32).toString("hex"), "ab".repeat(32));

  const b = blockInfoToBuffer({ startItemIndex: 0, endItemIndex: 256, startFilePos: 0, endFilePos: 12345 });
  assert.equal(b.length, 32);
  assert.equal(Number(b.readBigUInt64LE(8)), 256);
  assert.equal(Number(b.readBigUInt64LE(24)), 12345);

  assert.equal(sanitizeFileName('a/b:c*?"<>|d'), "a_b_c______d");
});

test("多 item 的 NT 包（交错布局）也能正确解封", async () => {
  // 官方在输入分块小于 64KiB 时会把多个 item 攒进同一个包；这里手工构造这种产物。
  const { encryptMessage, publicKeyFromPrivate: pubOf, hexToBytes } = await import("../lib/crypto.js");
  const parts = [Buffer.from("first-chunk"), Buffer.from("second-chunk"), Buffer.from("third")];
  const items = parts.map((p) => toNtInput(p));
  const pkg = batchToPackage(items);

  // 滚动哈希：keccak(seed ‖ item₁ ‖ item₂ …)
  let rolling = hashSeed();
  for (const item of items) rolling = keccak256(Buffer.concat([rolling, item]));

  const otsSk = "22".repeat(32);
  const otsPk = Buffer.from(hexToBytes(pubOf(otsSk)));
  const cipher = encryptMessage(PKEY, otsSk, pkg, otsPk, 0x02);

  const lenBuf = Buffer.alloc(8);
  lenBuf.writeBigUInt64LE(BigInt(cipher.length), 0);
  const blockInfo = blockInfoToBuffer({
    startItemIndex: 0,
    endItemIndex: 1,
    startFilePos: 0,
    endFilePos: 8 + cipher.length,
  });
  const header = headerToBuffer({ blockNumber: 1, itemNumber: 1, dataHash: rolling });
  const sealed = Buffer.concat([lenBuf, cipher, blockInfo, header]);

  const r = unsealBuffer(sealed, SKEY);
  assert.equal(r.verified, true);
  assert.equal(r.items, 1); // 外层 1 条记录
  assert.equal(r.pieces, 3); // 内层 3 个分块
  assert.deepEqual(r.payload, Buffer.concat(parts));
});


test("verifySealedFile：成品自检通过，篡改一个字节就报错", async () => {
  const inPath = writePlain("verify-in.bin", PLAIN);
  const outPath = tmp("verify-out.sealed");
  await sealFile({ inPath, outPath, publicKey: PKEY, privateKey: SKEY });

  const ok = await verifySealedFile(outPath, SKEY);
  assert.equal(ok.verified, true);
  assert.equal(ok.bytes, PLAIN.length);
  assert.equal(ok.items, Math.ceil(PLAIN.length / MAX_ITEM_SIZE));

  // 篡改第一条记录的密文区（不含 8 字节长度头）→ GCM 认证失败
  const bad = Buffer.from(fs.readFileSync(outPath));
  bad[40] ^= 0xff;
  fs.writeFileSync(outPath, bad);
  await assert.rejects(() => verifySealedFile(outPath, SKEY), /解密块失败|认证/);
});
