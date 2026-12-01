/**
 * 典枢 meta-encryptor 兼容加密模块（Node 实现）。
 * Dianshu meta-encryptor-compatible crypto (pure Node, no WASM/native deps).
 *
 * 与站点 meta-encryptor 逐字节兼容：
 *  - DeriveAESKey: ECDH(压缩公钥派生) → AES-CMAC(cmacKey) → AES-CMAC(kdk, KDF buffer)
 *  - encryptMessage: AES-128-GCM，AAD 为 64 字节 tad（24B "tech.yeez.key.manager" + tad[24]=prefix）
 * 输出布局 [encrypted][iv:12][pubKey:64][tag:16]
 *  - SignMessage: EIP-191 keccak256("\x19Ethereum Signed Message:\n32" || keccak256(msg))
 * 输出 [r:32][s:32][v:1]（v=27+recID，紧凑签名标准约定）
 *
 * Byte-level compatibility is enforced by real test fixtures
 * (test/fixtures/vectors.json).
 *
 * Author: zhyyao
 */
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { Buffer } from "node:buffer";
import { keccak256 } from "./keccak.js";
import {
  privateKeyToPub, rawPub, parsePub, scalarMult, bigTo32, toBig, signDigest,
  N, mod, compressPub,
} from "./secp256k1.js";

// 与前端 meta-encryptor 对齐的常量 / constants aligned with meta-encryptor
export const AAD = Buffer.from("tech.yeez.key.manager", "utf8"); // 21 字节
const CMAC_KEY = Buffer.from("7965657a2e746563682e7374626f7800", "hex");
const ETH_HASH_PREFIX = Buffer.concat([Buffer.from([0x19]), Buffer.from("Ethereum Signed Message:\n32", "utf8")]);

// KDF 缓冲：0x01 || aad || 0x00 0x80 0x00（21+4=25 字节）
// KDF buffer: [0x01] || aad(21) || [0x00, 0x80, 0x00] -- buildDerivationBuffer 兼容
const DERIVATION_BUFFER = (() => {
  const buf = Buffer.alloc(AAD.length + 4);
  buf[0] = 0x01;
  AAD.copy(buf, 1);
  buf[AAD.length + 1] = 0x00;
  buf[AAD.length + 2] = 0x80;
  buf[AAD.length + 3] = 0x00;
  return buf;
})();

/** hex（可带 0x）→ Buffer / decode hex, optional 0x prefix */
export function hexToBytes(s) {
  let h = String(s);
  if (h.startsWith("0x") || h.startsWith("0X")) h = h.slice(2);
  if (h.length % 2 !== 0) throw new Error("hex 长度为奇数 / odd-length hex");
  if (/[^0-9a-fA-F]/.test(h)) throw new Error("hex 含非法字符 / invalid hex char");
  return Buffer.from(h, "hex");
}
export function toHex(b) {
  return Buffer.from(b).toString("hex");
}

// ---------- AES-CMAC（RFC 4493）----------
// AES-CMAC over AES-128. Subkey gen + CBC-MAC.

/** ECB 单块加密（autoPadding=false 的 aes-128-ecb）/ raw ECB block encrypt */
function aesBlock(key, block) {
  const c = createCipheriv("aes-128-ecb", key, null);
  c.setAutoPadding(false);
  return Buffer.concat([c.update(block), c.final()]);
}
/** GF(2^128) 左移一位 / 16-byte left shift */
function leftShift16(buf) {
  const out = Buffer.alloc(16);
  let carry = 0;
  for (let i = 15; i >= 0; i--) {
    out[i] = ((buf[i] << 1) & 0xff) | carry;
    carry = buf[i] & 0x80 ? 1 : 0;
  }
  return out;
}
function xorBytes(a, b) {
  const out = Buffer.alloc(Math.max(a.length, b.length));
  for (let i = 0; i < out.length; i++) out[i] = (a[i] ?? 0) ^ (b[i] ?? 0);
  return out;
}

/**
 * AES-CMAC。key 16 字节，返回 16 字节标签。
 * @param {Buffer} key 16B / AES-128 key
 * @param {Buffer} message
 * @returns {Buffer} 16B tag
 */
export function aesCmac(key, message) {
  const RB = 0x87;
  const L = aesBlock(key, Buffer.alloc(16));
  let K1 = leftShift16(L);
  if (L[0] & 0x80) K1[15] ^= RB;
  let K2 = leftShift16(K1);
  if (K1[0] & 0x80) K2[15] ^= RB;

  const msg = Buffer.from(message);
  const n = Math.ceil(msg.length / 16);
  let flagComplete = msg.length > 0 && msg.length % 16 === 0;
  let lastBlock;
  if (n === 0) {
    flagComplete = false;
    lastBlock = xorBytes(K2, Buffer.concat([Buffer.from([0x80]), Buffer.alloc(15)]));
  } else {
    const startLast = (n - 1) * 16;
    const lb = Buffer.alloc(16);
    msg.copy(lb, 0, startLast, Math.min(startLast + 16, msg.length));
    if (flagComplete) {
      lastBlock = xorBytes(lb, K1);
    } else {
      const pad = Buffer.alloc(16);
      lb.copy(pad);
      pad[msg.length - startLast] = 0x80;
      lastBlock = xorBytes(pad, K2);
    }
  }
  let X = Buffer.alloc(16);
  for (let i = 0; i < n - 1; i++) {
    X = aesBlock(key, xorBytes(X, msg.subarray(i * 16, i * 16 + 16)));
  }
  return aesBlock(key, xorBytes(X, lastBlock));
}

// ---------- ECDH（压缩公钥派生）----------
/**
 * ECDH 共享密钥：priv · pub → 压缩点 → sha256（32B）。
 * Shared secret: scalarMult(pub, priv) → SEC1 compressed → sha256, 32 bytes.
 * @param {Buffer} skey 32B 私钥标量
 * @param {Buffer} pkey 65B(带04) 或 64B(裸) 公钥
 */
export function genECDHKey(skey, pkey) {
  const priv = toBig(skey);
  let q;
  const b = Buffer.from(pkey);
  if (b.length === 65 || b.length === 64) {
    q = parsePub(b);
  } else if (b.length === 33) {
    q = parsePub(b);
  } else {
    throw new Error(`公钥长度异常: ${b.length}`);
  }
  if (!q) throw new Error("公钥解析失败 / invalid public key");
  const shared = scalarMult(q, mod(priv, N));
  if (!shared) throw new Error("ECDH 结果为无穷远点 / infinity");
  return createHash("sha256").update(compressPub(shared)).digest();
}

/**
 * 派生 AES-128 密钥（返回 32B sha256 输出，实际 AES 取前 16B）。
 * Derive AES key via ECDH + double CMAC; AES uses key[0:16].
 * @param {string} pkeyHex 对端公钥（64/65 字节 hex）
 * @param {string} skeyHex 本端私钥 hex
 */
export function deriveAESKey(pkeyHex, skeyHex) {
  let pkey = hexToBytes(pkeyHex);
  if (pkey.length === 64) pkey = Buffer.concat([Buffer.from([0x04]), pkey]); // 补 0x04 前缀
  const skey = hexToBytes(skeyHex);
  const sharedKey = genECDHKey(skey, pkey);
  const keyDeriveKey = aesCmac(CMAC_KEY, sharedKey);
  return aesCmac(keyDeriveKey, DERIVATION_BUFFER);
}

// ---------- 密钥与地址 ----------
/** 生成私钥 hex（0..N-1 均匀近似：用随机 32B mod N 防 0）/ random private key hex */
export function generatePrivateKey() {
  for (;;) {
    const b = randomBytes(32);
    const k = toBig(b);
    if (k !== 0n && k < N) return b.toString("hex");
  }
}

/** 私钥 hex → 裸公钥 64 hex（无 04 前缀，同 PublicKeyFromPrivate）*/
export function publicKeyFromPrivate(skeyHex) {
  return rawPub(privateKeyToPub(toBig(hexToBytes(skeyHex)))).toString("hex");
}

/** 公钥（hex 或 Buffer，64/65/33B）→ 以太坊地址 0x… / address derivation */
export function publicKeyToAddress(pub) {
  let q;
  if (typeof pub === "string") {
    const b = hexToBytes(pub);
    q = parsePub(b.length === 64 ? Buffer.concat([Buffer.from([4]), b]) : b);
  } else {
    q = parsePub(Buffer.from(pub));
  }
  if (!q) throw new Error("非法公钥 / invalid public key");
  return "0x" + keccak256(Buffer.concat([bigTo32(q.x), bigTo32(q.y)])).subarray(-20).toString("hex");
}

/**
 * EIP-191 个人签名。返回 65B [r|s|v]（v = 27+recID）。
 * EIP-191 personal_sign style signature.
 * @param {string} skeyHex
 * @param {Buffer|string} message
 */
export function signMessage(skeyHex, message) {
  const priv = toBig(hexToBytes(skeyHex));
  const rawHash = keccak256(message);
  const msgHash = keccak256(Buffer.concat([ETH_HASH_PREFIX, rawHash]));
  const { r, s, recID } = signDigest(msgHash, priv);
  return Buffer.concat([bigTo32(r), bigTo32(s), Buffer.from([27 + recID])]);
}

// ---------- AES-128-GCM 密文包（布局对齐 encryptMessage/decryptMessage）----------
/**
 * 加密并打包：[encrypted][iv:12][generatedPub:64][tag:16]。
 * @param {string} pkeyHex 接收方公钥
 * @param {string} skeyHex 发送方临时私钥
 * @param {Buffer} plaintext
 * @param {Buffer} generatedPubKey 64B 裸公钥
 * @param {number} prefix tad[24] 标记（0x01 forward / 0x02 input）
 * @param {Buffer} [ivOverride] 仅测试注入固定 IV
 */
export function encryptMessage(pkeyHex, skeyHex, plaintext, generatedPubKey, prefix, ivOverride) {
  const aesKey = deriveAESKey(pkeyHex, skeyHex).subarray(0, 16);
  const iv = ivOverride ? Buffer.from(ivOverride) : randomBytes(12);
  const tad = Buffer.alloc(64);
  AAD.copy(tad);
  tad[24] = prefix;
  const c = createCipheriv("aes-128-gcm", aesKey, iv);
  c.setAAD(tad);
  const encrypted = Buffer.concat([c.update(plaintext), c.final()]);
  const tag = c.getAuthTag(); // tag 附在密文尾部——与下面拼接等价
  return Buffer.concat([encrypted, iv, Buffer.from(generatedPubKey), tag]);
}

/**
 * 解密密文包（布局见 encryptMessage）。
 * @param {string} skeyHex 本端私钥
 * @param {Buffer} cipherPackage
 * @param {number} prefix
 */
export function decryptMessage(skeyHex, cipherPackage, prefix) {
  const pkg = Buffer.from(cipherPackage);
  if (pkg.length < 64 + 16 + 12) throw new Error("密文包长度不足 / ciphertext too short");
  const cipherLen = pkg.length - 64 - 16 - 12;
  const encrypted = pkg.subarray(0, cipherLen);
  const iv = pkg.subarray(cipherLen, cipherLen + 12);
  const pubKey = pkg.subarray(cipherLen + 12, cipherLen + 12 + 64);
  const tag = pkg.subarray(cipherLen + 12 + 64);

  const aesKey = deriveAESKey(pubKey.toString("hex"), skeyHex).subarray(0, 16);
  const tad = Buffer.alloc(64);
  AAD.copy(tad);
  tad[24] = prefix;
  const dc = createDecipheriv("aes-128-gcm", aesKey, iv);
  dc.setAAD(tad);
  dc.setAuthTag(tag);
  return Buffer.concat([dc.update(encrypted), dc.final()]);
}

// ---------- 高级封装 / High-level wrappers ----------
/**
 * 生成临时私钥并转发加密：返回 {otsHex, encryptedSkey(hex), forwardSig:null}。
 * Forward an ephemeral private key, sealed with the peer's pubkey (prefix 0x01).
 */
export function generateForwardSecretKey(remotePkeyHex, skeyHex) {
  const otsHex = generatePrivateKey();
  const otsPubRaw = publicKeyFromPrivate(otsHex);
  const enc = encryptMessage(remotePkeyHex, otsHex, hexToBytes(skeyHex), hexToBytes(otsPubRaw), 0x01);
  return { otsHex, encryptedSkey: enc, forwardSig: null };
}

/** 解密转发密钥包（prefix 0x01）/ decrypt a forwarded-key package */
export function decryptForwardMessage(skeyHex, cipherPackage) {
  return decryptMessage(skeyHex, cipherPackage, 0x01);
}

/** 用接收方公钥加密输入数据（prefix 0x02），自动生成临时密钥对 */
export function generateEncryptedInput(localPkeyHex, input) {
  const otsHex = generatePrivateKey();
  const otsPubRaw = publicKeyFromPrivate(otsHex);
  return encryptMessage(localPkeyHex, otsHex, input, hexToBytes(otsPubRaw), 0x02);
}

/** 解密输入数据（prefix 0x02）/ decrypt an input package */
export function decryptInput(skeyHex, cipherPackage) {
  return decryptMessage(skeyHex, cipherPackage, 0x02);
}
