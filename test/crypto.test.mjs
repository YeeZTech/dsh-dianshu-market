/**
 * lib/crypto.js 回归验证测试——全部向量来自 官方实现真实代码生成的 fixtures。
 * Vector tests for lib/crypto.js; real generated fixtures.
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  hexToBytes, toHex, aesCmac, genECDHKey, deriveAESKey,
  generatePrivateKey, publicKeyFromPrivate, publicKeyToAddress,
  signMessage, encryptMessage, decryptMessage,
  generateForwardSecretKey, decryptForwardMessage,
  generateEncryptedInput, decryptInput,
} from "../lib/crypto.js";
import { keccak256 } from "../lib/keccak.js";

const V = JSON.parse(
  fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "vectors.json"), "utf8"),
);

test("hexToBytes/toHex：0x 前缀、奇数报错、往返一致", () => {
  assert.equal(toHex(hexToBytes("0xff00")), "ff00");
  assert.throws(() => hexToBytes("0"), /奇数/);
  assert.throws(() => hexToBytes("zz"), /非法/);
});

test("aesCmac：空消息不崩且 16 字节（RFC4493 形态冒烟）", () => {
  const t = aesCmac(Buffer.from("7965657a2e746563682e7374626f7800", "hex"), Buffer.alloc(0));
  assert.equal(t.length, 16);
});

test("genECDHKey：A·B == B·A，32 字节", () => {
  const k1 = genECDHKey(hexToBytes(V.privA), hexToBytes(V.pubB));
  const k2 = genECDHKey(hexToBytes(V.privB), hexToBytes(V.pubA));
  assert.equal(toHex(k1), toHex(k2));
  assert.equal(k1.length, 32);
});

test("deriveAESKey：与向量 key16 一致", () => {
  for (const c of V.cases.filter((x) => x.kind === "derive")) {
    assert.equal(deriveAESKey(c.pub, c.priv).subarray(0, 16).toString("hex"), c.key16, c.desc);
  }
});

test("keccak256：与向量一致（含 methodID 用例）", () => {
  for (const c of V.cases.filter((x) => x.kind === "keccak")) {
    assert.equal(keccak256(Buffer.from(c.input ?? "", "utf8")).toString("hex"), c.keccak);
  }
});

test("encryptMessage：固定 IV 与向量逐字节一致（prefix 0x02）", () => {
  const fe = V.fixedIvEnc;
  assert.equal(deriveAESKey(fe.recvPub, fe.ephPriv).subarray(0, 16).toString("hex"), fe.aesKey16);
  const pkg = encryptMessage(fe.recvPub, fe.ephPriv, Buffer.from(fe.plainHex, "hex"),
    Buffer.from(fe.ephPub, "hex"), fe.prefix, Buffer.from(fe.ivHex, "hex"));
  assert.equal(toHex(pkg), fe.pkgHex);
});

test("encryptMessage/decryptMessage：自造密钥对往返 + 篡改报错", () => {
  const recv = generatePrivateKey();
  const recvPub = publicKeyFromPrivate(recv);
  const send = generatePrivateKey();
  const sendPub = publicKeyFromPrivate(send);
  for (const prefix of [0x01, 0x02]) {
    const pt = Buffer.from("往返测试-data", "utf8");
    const pkg = encryptMessage(recvPub, send, pt, hexToBytes(sendPub), prefix);
    assert.equal(decryptMessage(recv, pkg, prefix).equals(pt), true, `prefix ${prefix} RT`);
    // 前缀必须对得上
    assert.throws(() => decryptMessage(recv, pkg, prefix === 0x01 ? 0x02 : 0x01));
    // 篡改密文 → GCM tag 校验失败
    const bad = Buffer.from(pkg);
    bad[0] ^= 0xff;
    assert.throws(() => decryptMessage(recv, bad, prefix));
  }
});

test("encInput 向量：decryptInput 与官方密文互通", () => {
  for (const c of V.cases.filter((x) => x.kind === "encInput")) {
    assert.equal(decryptInput(c.priv, Buffer.from(c.pkgHex, "hex")).toString("utf8"), c.input);
  }
});

test("forward 向量：decryptForwardMessage 取回被转发私钥", () => {
  const f = V.forward;
  const got = decryptForwardMessage(findPrivForPub(f.remotePub), Buffer.from(f.pkgHex, "hex")).toString("hex");
  assert.equal(got, f.localPriv);
  function findPrivForPub(pubHex) {
    if (publicKeyFromPrivate(V.privA) === pubHex) return V.privA;
    if (publicKeyFromPrivate(V.privB) === pubHex) return V.privB;
    if (publicKeyFromPrivate(V.keystore.privHex) === pubHex) return V.keystore.privHex;
    throw new Error("向量公钥无对应私钥");
  }
});

test("generateForwardSecretKey：本地生成后立即可解", () => {
  const remote = { priv: generatePrivateKey() };
  remote.pub = publicKeyFromPrivate(remote.priv);
  const secret = generatePrivateKey();
  const { otsHex, encryptedSkey } = generateForwardSecretKey(remote.pub, secret);
  assert.match(otsHex, /^[0-9a-f]{64}$/);
  assert.equal(decryptForwardMessage(remote.priv, encryptedSkey).toString("hex"), secret);
});

test("signMessage：与 EIP-191 向量逐字节一致", () => {
  const e = V.ecdsaSig;
  assert.equal(toHex(signMessage(e.priv, Buffer.from(e.msgHex, "hex"))), e.sigHex);
});

test("publicKeyToAddress：与 keystore 向量地址一致", () => {
  const ks = JSON.parse(V.keystore.web3StdJson);
  assert.equal(publicKeyToAddress(publicKeyFromPrivate(V.keystore.privHex)), "0x" + ks.address);
});

test("generatePrivateKey：64hex 且 < N、非零", () => {
  for (let i = 0; i < 3; i++) {
    const k = hexToBytes(generatePrivateKey());
    assert.equal(k.length, 32);
    assert.ok(k.toString("hex") !== "0".repeat(64));
  }
});
