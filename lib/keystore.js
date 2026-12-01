/**
 * Web3 v3 keystore 解密（Node 版）。
 * Decrypt standard Web3 v3 keystore JSON (scrypt / pbkdf2).
 *
 * 标准 Web3 keystore（scrypt/pbkdf2 + keccak MAC）解密：
 *   derivedKey = KDF(password, salt, ...)      // dklen 通常 32
 *   MAC        = keccak256(derivedKey[16:32] || ciphertext)
 *   plaintext  = AES-128-CTR(iv, ciphertext)，私钥 = derivedKey[0:16] 解出的 32 字节
 *
 * Mirrors the standard Web3 keystore scheme: MAC = keccak256(dk[16:32] || ciphertext),
 * AES-128-CTR with the first 16 bytes of the derived key.
 *
 * Author: zhyyao
 */
import { createDecipheriv, pbkdf2Sync, scryptSync } from "node:crypto";
import { Buffer } from "node:buffer";
import { keccak256 } from "./keccak.js";
import { toHex } from "./crypto.js";

/**
 * 解出 keystore 中的私钥 hex。
 * @param {string|object} json keystore v3 JSON（字符串或已解析对象）
 * @param {string} password 口令（按 UTF-8 处理）
 * @returns {string} 私钥 64 位 hex（无前导 0x，小写定长）
 */
export function decryptKeystore(json, password) {
  const ks = typeof json === "string" ? JSON.parse(json) : json;
  const c = ks && ks.crypto;
  if (!c || ks.version !== 3) throw new Error("keystore 格式异常：需要 version 3 / not a v3 keystore");
  if (c.cipher !== "aes-128-ctr") throw new Error(`不支持的加密算法: ${c.cipher}`);

  const ct = Buffer.from(c.ciphertext, "hex");
  const iv = Buffer.from(c.cipherparams.iv, "hex");

  // 1) KDF 派生 32B 密钥 / derive via scrypt or pbkdf2
  const p = c.kdfparams || {};
  const dklen = p.dklen || 32;
  const salt = Buffer.from(p.salt || "", "hex");
  const pwd = Buffer.from(String(password), "utf8");
  let dk;
  if (c.kdf === "scrypt") {
    // n 即 Cost；Node 的 maxmem 需按参数动态放宽。
    // 站点常见参数 n=262144,r=8,p=1 的内存占用 = 128*N*r*p = 恰好 256MiB，
    // 固定 256MiB 上限会 RangeError（边界值也被拒），所以给 +64MiB 余量；
    // 同时设 2GiB 硬顶防恶意参数把进程内存打爆。
    // Dynamic maxmem with headroom, hard-capped against memory bombs.
    const need = 128 * p.n * p.r * p.p;
    const MAXMEM_CAP = 2 * 1024 * 1024 * 1024;
    if (!Number.isFinite(need) || need <= 0 || need > MAXMEM_CAP) {
      throw new Error(`keystore scrypt 参数超出支持范围（n=${p.n}, r=${p.r}, p=${p.p}）`);
    }
    dk = scryptSync(pwd, salt, dklen, { N: p.n, r: p.r, p: p.p, maxmem: Math.min(need + 64 * 1024 * 1024, MAXMEM_CAP) });
  } else if (c.kdf === "pbkdf2") {
    const prf = p.prf || "hmac-sha256";
    if (prf !== "hmac-sha256") throw new Error(`不支持的 PBKDF2 prf: ${prf}`);
    dk = pbkdf2Sync(pwd, salt, p.c, dklen, "sha256");
  } else {
    throw new Error(`不支持的 KDF: ${c.kdf}`);
  }

  // 2) MAC 校验口令正确性 / verify password via keccak MAC
  const mac = keccak256(Buffer.concat([dk.subarray(16, 32), ct])).toString("hex");
  if (mac !== c.mac) throw new Error("keystore MAC 校验失败（口令错误或文件损坏）/ wrong password or corrupt keystore");

  // 3) AES-128-CTR 解密私钥 / CTR-decrypt with dk[0:16]
  const dc = createDecipheriv("aes-128-ctr", dk.subarray(0, 16), iv);
  return toHex(Buffer.concat([dc.update(ct), dc.final()]));
}
