/**
 * secp256k1 —— 只做典枢加密链路需要的四件事：
 *   1. 由私钥推公钥（仿射）与 SEC1 编码；
 *   2. 标量乘（ECDH 共享点）；
 *   3. RFC6979 确定性 ECDSA 签名（与标准 RFC6979 实现逐字节一致，
 * 见 test/fixtures/vectors.json）；
 *   4. 签名恢复 id（EIP-191 personal_sign 的 v 值）。
 *
 * Minimal secp256k1 for the Dianshu crypto pipeline: pubkey derivation,
 * scalar mult (ECDH), RFC6979 deterministic ECDSA (byte-identical to
 * the canonical RFC6979 implementation -- see test fixtures), and recovery
 * id for EIP-191.
 *
 * ⚠️ 非常数时间 BigInt 实现：本机派生密钥/签名可用，不是审计级 HSM。
 * ⚠️ Not constant-time: fine for local per-session keys, not an HSM.
 *
 * Author: zhyyao
 */
import { createHmac } from "node:crypto";
import { Buffer } from "node:buffer";

// 域参数（SEC 2, §2.4.1）/ curve parameters
export const P = 0xfffffffffffffffffffffffffffffffffffffffffffffffffffffffefffffc2fn;
export const N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
const B = 7n;
export const GX = 0x79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798n;
export const GY = 0x483ada7726a3c4655da4fbfc0e1108a8fd17b448a68554199c47d08ffb10d4b8n;
const G = { x: GX, y: GY };

/** 模约减（收敛到 [0,m)）/ modular reduction into [0,m) */
export function mod(a, m = P) {
  const r = a % m;
  return r >= 0n ? r : r + m;
}

/** 模逆（扩展欧几里得）/ modular inverse via extended gcd */
export function modInv(a, m = P) {
  a = mod(a, m);
  let [old_r, r] = [a, m];
  let [old_s, s] = [1n, 0n];
  while (r !== 0n) {
    const q = old_r / r;
    [old_r, r] = [r, old_r - q * r];
    [old_s, s] = [s, old_s - q * s];
  }
  return mod(old_s, m);
}

/** Tonelli-Shanks 开方（p≡3 mod 4 直接 pow）/ square root mod p */
export function sqrtMod(v, m = P) {
  const c = modPow(mod(v, m), (m + 1n) / 4n, m);
  return mod(c * c, m) === mod(v, m) ? c : null;
}

export function modPow(base, exp, m) {
  let r = 1n;
  base = mod(base, m);
  while (exp > 0n) {
    if (exp & 1n) r = (r * base) % m;
    base = (base * base) % m;
    exp >>= 1n;
  }
  return r;
}

// ---- 仿射点算术（精确模运算，语义与任何正确实现一致）----
// Exact affine arithmetic -- mathematically identical to the
// Jacobian internals, just simpler (speed is irrelevant at these sizes).

/** 无穷远点判定 / point at infinity */
const ZERO = null;

/** 仿射倍点 / affine point doubling */
function pointDouble(p) {
  if (!p || p.y === 0n) return ZERO;
  const m = mod(mod(3n * p.x * p.x) * modInv(2n * p.y));
  const x = mod(m * m - 2n * p.x);
  const y = mod(m * (p.x - x) - p.y);
  return { x, y };
}

/** 仿射加法 / affine point addition */
function pointAdd(p, q) {
  if (!p) return q;
  if (!q) return p;
  if (p.x === q.x) {
    if (mod(p.y + q.y) === 0n) return ZERO; // P + (-P)
    return pointDouble(p);
  }
  const m = mod((q.y - p.y) * modInv(q.x - p.x));
  const x = mod(m * m - p.x - q.x);
  const y = mod(m * (p.x - x) - p.y);
  return { x, y };
}

/**
 * 标量乘 k·p（double-and-add）。
 * Scalar multiplication k·p via double-and-add.
 * @param {{x:bigint,y:bigint}} p 曲线点（仿射）
 * @param {bigint} k 标量
 */
export function scalarMult(p, k) {
  let acc = ZERO;
  let addend = p;
  while (k > 0n) {
    if (k & 1n) acc = pointAdd(acc, addend);
    addend = pointDouble(addend);
    k >>= 1n;
  }
  return acc;
}

/** 公钥 = priv·G / public key derivation */
export function privateKeyToPub(priv) {
  const q = scalarMult(G, mod(priv, N));
  if (!q) throw new Error("secp256k1: invalid private key (n·G = infinity)");
  return q; // affine {x,y}
}

/** 33 字节压缩公钥 / SEC1 compressed encoding */
export function compressPub(q) {
  return Buffer.concat([Buffer.from([(q.y & 1n) === 0n ? 0x02 : 0x03]), bigTo32(q.x)]);
}

/** 65 字节非压缩公钥（04||X||Y）/ SEC1 uncompressed */
export function uncompressedPub(q) {
  return Buffer.concat([Buffer.from([0x04]), bigTo32(q.x), bigTo32(q.y)]);
}

/** 64 字节裸坐标（无 04 前缀）/ raw X||Y */
export function rawPub(q) {
  return Buffer.concat([bigTo32(q.x), bigTo32(q.y)]);
}

/** 解析 64/65/33 字节公钥；非法返回 null / parse public key bytes */
export function parsePub(buf) {
  const b = Buffer.from(buf);
  if (b.length === 65 && b[0] === 0x04) {
    return { x: toBig(b.subarray(1, 33)), y: toBig(b.subarray(33, 65)) };
  }
  if (b.length === 64) {
    return { x: toBig(b.subarray(0, 32)), y: toBig(b.subarray(32, 64)) };
  }
  if (b.length === 33 && (b[0] === 0x02 || b[0] === 0x03)) {
    const x = toBig(b.subarray(1));
    if (x >= P) return null;
    const y = sqrtMod(mod(x * x * x + B));
    if (y === null) return null;
    const wantOdd = b[0] === 0x03;
    return { x, y: ((y & 1n) === 1n) === wantOdd ? y : P - y };
  }
  return null;
}

// ---- 字节工具 / byte helpers ----
export function bigTo32(b) {
  return Buffer.from(b.toString(16).padStart(64, "0"), "hex");
}
export function toBig(buf) {
  return BigInt("0x" + Buffer.from(buf).toString("hex"));
}

// ---- RFC6979 确定性 nonce（RFC6979 标准实现）----
// Deterministic nonce, follows the standard RFC6979
// with HMAC-SHA256). The generated-counter path mirrors their
// extraIterations loop. MUST match byte-for-byte: signing test vectors
// guard this.
/**
 * @param {Buffer} priv32 私钥 32B / private key, 32 bytes
 * @param {Buffer} hash32 摘要 32B / 32-byte message digest
 * @returns {bigint} nonce ∈ [1, N-1]
 */
export function nonceRFC6979(priv32, hash32) {
  const msg = Buffer.concat([Buffer.from(priv32), Buffer.from(hash32)]); // int2octets(x)||bits2octets(h)
  const hmac = (key, data) => createHmac("sha256", key).update(data).digest();
  let v = Buffer.alloc(32, 0x01); // Step B
  let k = Buffer.alloc(32, 0x00); // Step C
  k = hmac(k, Buffer.concat([v, Buffer.from([0x00]), msg])); // Step D
  v = hmac(k, v); // Step E
  k = hmac(k, Buffer.concat([v, Buffer.from([0x01]), msg])); // Step F
  v = hmac(k, v); // Step G
  for (;;) {
    v = hmac(k, v); // Step H1/H2（qlen=tlen=256，无需拼接 T）
    const candidate = toBig(v);
    if (candidate !== 0n && candidate < N) return candidate; // Step H3
    k = hmac(k, Buffer.concat([v, Buffer.from([0x00])]));
    v = hmac(k, v);
  }
}

/**
 * 对 32 字节摘要签名。recID = R.y 奇偶 | x>=N 溢出位；low-s 规范化同步翻转。
 * Sign a 32-byte digest. recID = y-parity | (x>=N)<<1, low-s normalized
 * (s flipped together with parity bit), canonical convention.
 * @returns {{r:bigint,s:bigint,recID:number}}
 */
export function signDigest(digest, priv) {
  const e = toBig(digest);
  const privN = mod(priv, N);
  for (let iteration = 0; ; iteration++) {
    const nonce = nonceRFC6979(bigTo32(privN), Buffer.from(digest));
    const R = scalarMult(G, nonce);
    if (!R) continue;
    const overflow = R.x >= N ? 2 : 0;
    const r = mod(R.x, N);
    if (r === 0n) continue;
    let s = mod(modInv(nonce, N) * mod(e + r * privN, N), N);
    if (s === 0n) continue;
    let recID = ((R.y & 1n) === 1n ? 1 : 0) | overflow;
    const half = N >> 1n;
    if (s > half) {
      s = N - s;
      recID ^= 1;
    }
    return { r, s, recID };
  }
}

/** ECDSA 验签 / verification */
export function verifyDigest(digest, r, s, q) {
  if (r <= 0n || r >= N || s <= 0n || s >= N) return false;
  const w = modInv(s, N);
  const e = toBig(Buffer.from(digest));
  const u1 = mod(e * w, N);
  const u2 = mod(r * w, N);
  const sum = pointAdd(scalarMult(G, u1), scalarMult(q, u2));
  if (!sum) return false;
  return mod(sum.x, N) === r;
}

/**
 * 按 (r,s,recID) 恢复公钥（校验 EIP-191 地址用）。
 * Recover pubkey from r/s/recovery-id (validates EIP-191 address binds).
 */
export function recoverPub(digest, r, s, recID) {
  if (r <= 0n || r >= N || s <= 0n || s >= N) throw new Error("recover: bad signature");
  if (recID & 2) throw new Error("recover: x overflow unsupported");
  const x = r;
  const y = sqrtMod(mod(x * x * x + B));
  if (y === null) throw new Error("recover: R not on curve");
  const R = { x, y: ((y & 1n) === 1n) === ((recID & 1) === 1) ? y : P - y };
  const e = toBig(Buffer.from(digest));
  const ri = modInv(r, N);
  const p1 = scalarMult(G, mod(-e * ri, N));
  const p2 = scalarMult(R, mod(s * ri, N));
  return pointAdd(p1, p2);
}
