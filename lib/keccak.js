/**
 * Keccak-256（原版填充，非 FIPS-202 SHA3）——Ethereum 系哈希。
 *
 * 核心置换 f() 逐行移植自 js-sha3@0.9.3（MIT, © Chen Yi-Cyuan），
 * 该实现久经考验；外层 absorb/squeeze 自写，padding 用 keccak 原版
 * 0x01 … 0x80（FIPS SHA3 是 0x06，不能混用——node 内建 sha3-256
 * 与此结果不同）。
 *
 * Keccak-256 with the ORIGINAL 0x01 domain pad (Ethereum flavour).
 * The keccak-f[1600] core `f` is vendored line-by-line from
 * js-sha3@0.9.3 (MIT, © Chen Yi-Cyuan); the absorb/squeeze wrapper is
 * ours. State = 50 x uint32 (low,high interleaved per lane).
 *
 * Author: zhyyao
 */
import { Buffer } from "node:buffer";

// 轮常数：js-sha3 的 [lo,hi] 交错形式 / round constants, (lo,hi) interleaved
const RC = [
  1, 0, 32898, 0, 32906, 2147483648, 2147516416, 2147483648, 32907, 0,
  2147483649, 0, 2147516545, 2147483648, 32777, 2147483648, 138, 0, 136, 0,
  2147516425, 0, 2147483658, 0, 2147516555, 0, 139, 2147483648, 32905, 2147483648,
  32771, 2147483648, 32770, 2147483648, 128, 2147483648, 32778, 0, 2147483658, 2147483648,
  2147516545, 2147483648, 32896, 2147483648, 2147483649, 0, 2147516424, 2147483648,
];

/**
 * keccak-f[1600] —— 就地作用于 50 个字（hi/lo 交错）。
 * Vendored verbatim from js-sha3 0.9.3.
 * @param {number[]} s 50 uint32 words / 50 uint32 words
 */
function f(s) {
  let h, l, n;
  let c0, c1, c2, c3, c4, c5, c6, c7, c8, c9;
  let b0, b1, b2, b3, b4, b5, b6, b7, b8, b9, b10, b11, b12, b13, b14,
    b15, b16, b17, b18, b19, b20, b21, b22, b23, b24, b25, b26, b27, b28,
    b29, b30, b31, b32, b33, b34, b35, b36, b37, b38, b39, b40, b41, b42,
    b43, b44, b45, b46, b47, b48, b49;
  for (n = 0; n < 48; n += 2) {
    c0 = s[0] ^ s[10] ^ s[20] ^ s[30] ^ s[40];
    c1 = s[1] ^ s[11] ^ s[21] ^ s[31] ^ s[41];
    c2 = s[2] ^ s[12] ^ s[22] ^ s[32] ^ s[42];
    c3 = s[3] ^ s[13] ^ s[23] ^ s[33] ^ s[43];
    c4 = s[4] ^ s[14] ^ s[24] ^ s[34] ^ s[44];
    c5 = s[5] ^ s[15] ^ s[25] ^ s[35] ^ s[45];
    c6 = s[6] ^ s[16] ^ s[26] ^ s[36] ^ s[46];
    c7 = s[7] ^ s[17] ^ s[27] ^ s[37] ^ s[47];
    c8 = s[8] ^ s[18] ^ s[28] ^ s[38] ^ s[48];
    c9 = s[9] ^ s[19] ^ s[29] ^ s[39] ^ s[49];

    h = c8 ^ ((c2 << 1) | (c3 >>> 31));
    l = c9 ^ ((c3 << 1) | (c2 >>> 31));
    s[0] ^= h; s[1] ^= l; s[10] ^= h; s[11] ^= l; s[20] ^= h; s[21] ^= l;
    s[30] ^= h; s[31] ^= l; s[40] ^= h; s[41] ^= l;
    h = c0 ^ ((c4 << 1) | (c5 >>> 31));
    l = c1 ^ ((c5 << 1) | (c4 >>> 31));
    s[2] ^= h; s[3] ^= l; s[12] ^= h; s[13] ^= l; s[22] ^= h; s[23] ^= l;
    s[32] ^= h; s[33] ^= l; s[42] ^= h; s[43] ^= l;
    h = c2 ^ ((c6 << 1) | (c7 >>> 31));
    l = c3 ^ ((c7 << 1) | (c6 >>> 31));
    s[4] ^= h; s[5] ^= l; s[14] ^= h; s[15] ^= l; s[24] ^= h; s[25] ^= l;
    s[34] ^= h; s[35] ^= l; s[44] ^= h; s[45] ^= l;
    h = c4 ^ ((c8 << 1) | (c9 >>> 31));
    l = c5 ^ ((c9 << 1) | (c8 >>> 31));
    s[6] ^= h; s[7] ^= l; s[16] ^= h; s[17] ^= l; s[26] ^= h; s[27] ^= l;
    s[36] ^= h; s[37] ^= l; s[46] ^= h; s[47] ^= l;
    h = c6 ^ ((c0 << 1) | (c1 >>> 31));
    l = c7 ^ ((c1 << 1) | (c0 >>> 31));
    s[8] ^= h; s[9] ^= l; s[18] ^= h; s[19] ^= l; s[28] ^= h; s[29] ^= l;
    s[38] ^= h; s[39] ^= l; s[48] ^= h; s[49] ^= l;

    b0 = s[0]; b1 = s[1];
    b32 = (s[11] << 4) | (s[10] >>> 28); b33 = (s[10] << 4) | (s[11] >>> 28);
    b14 = (s[20] << 3) | (s[21] >>> 29); b15 = (s[21] << 3) | (s[20] >>> 29);
    b46 = (s[31] << 9) | (s[30] >>> 23); b47 = (s[30] << 9) | (s[31] >>> 23);
    b28 = (s[40] << 18) | (s[41] >>> 14); b29 = (s[41] << 18) | (s[40] >>> 14);
    b20 = (s[2] << 1) | (s[3] >>> 31); b21 = (s[3] << 1) | (s[2] >>> 31);
    b2 = (s[13] << 12) | (s[12] >>> 20); b3 = (s[12] << 12) | (s[13] >>> 20);
    b34 = (s[22] << 10) | (s[23] >>> 22); b35 = (s[23] << 10) | (s[22] >>> 22);
    b16 = (s[33] << 13) | (s[32] >>> 19); b17 = (s[32] << 13) | (s[33] >>> 19);
    b48 = (s[42] << 2) | (s[43] >>> 30); b49 = (s[43] << 2) | (s[42] >>> 30);
    b40 = (s[5] << 30) | (s[4] >>> 2); b41 = (s[4] << 30) | (s[5] >>> 2);
    b22 = (s[14] << 6) | (s[15] >>> 26); b23 = (s[15] << 6) | (s[14] >>> 26);
    b4 = (s[25] << 11) | (s[24] >>> 21); b5 = (s[24] << 11) | (s[25] >>> 21);
    b36 = (s[34] << 15) | (s[35] >>> 17); b37 = (s[35] << 15) | (s[34] >>> 17);
    b18 = (s[45] << 29) | (s[44] >>> 3); b19 = (s[44] << 29) | (s[45] >>> 3);
    b10 = (s[6] << 28) | (s[7] >>> 4); b11 = (s[7] << 28) | (s[6] >>> 4);
    b42 = (s[17] << 23) | (s[16] >>> 9); b43 = (s[16] << 23) | (s[17] >>> 9);
    b24 = (s[26] << 25) | (s[27] >>> 7); b25 = (s[27] << 25) | (s[26] >>> 7);
    b6 = (s[36] << 21) | (s[37] >>> 11); b7 = (s[37] << 21) | (s[36] >>> 11);
    b38 = (s[47] << 24) | (s[46] >>> 8); b39 = (s[46] << 24) | (s[47] >>> 8);
    b30 = (s[8] << 27) | (s[9] >>> 5); b31 = (s[9] << 27) | (s[8] >>> 5);
    b12 = (s[18] << 20) | (s[19] >>> 12); b13 = (s[19] << 20) | (s[18] >>> 12);
    b44 = (s[29] << 7) | (s[28] >>> 25); b45 = (s[28] << 7) | (s[29] >>> 25);
    b26 = (s[38] << 8) | (s[39] >>> 24); b27 = (s[39] << 8) | (s[38] >>> 24);
    b8 = (s[48] << 14) | (s[49] >>> 18); b9 = (s[49] << 14) | (s[48] >>> 18);

    s[0] = b0 ^ (~b2 & b4); s[1] = b1 ^ (~b3 & b5);
    s[10] = b10 ^ (~b12 & b14); s[11] = b11 ^ (~b13 & b15);
    s[20] = b20 ^ (~b22 & b24); s[21] = b21 ^ (~b23 & b25);
    s[30] = b30 ^ (~b32 & b34); s[31] = b31 ^ (~b33 & b35);
    s[40] = b40 ^ (~b42 & b44); s[41] = b41 ^ (~b43 & b45);
    s[2] = b2 ^ (~b4 & b6); s[3] = b3 ^ (~b5 & b7);
    s[12] = b12 ^ (~b14 & b16); s[13] = b13 ^ (~b15 & b17);
    s[22] = b22 ^ (~b24 & b26); s[23] = b23 ^ (~b25 & b27);
    s[32] = b32 ^ (~b34 & b36); s[33] = b33 ^ (~b35 & b37);
    s[42] = b42 ^ (~b44 & b46); s[43] = b43 ^ (~b45 & b47);
    s[4] = b4 ^ (~b6 & b8); s[5] = b5 ^ (~b7 & b9);
    s[14] = b14 ^ (~b16 & b18); s[15] = b15 ^ (~b17 & b19);
    s[24] = b24 ^ (~b26 & b28); s[25] = b25 ^ (~b27 & b29);
    s[34] = b34 ^ (~b36 & b38); s[35] = b35 ^ (~b37 & b39);
    s[44] = b44 ^ (~b46 & b48); s[45] = b45 ^ (~b47 & b49);
    s[6] = b6 ^ (~b8 & b0); s[7] = b7 ^ (~b9 & b1);
    s[16] = b16 ^ (~b18 & b10); s[17] = b17 ^ (~b19 & b11);
    s[26] = b26 ^ (~b28 & b20); s[27] = b27 ^ (~b29 & b21);
    s[36] = b36 ^ (~b38 & b30); s[37] = b37 ^ (~b39 & b31);
    s[46] = b46 ^ (~b48 & b40); s[47] = b47 ^ (~b49 & b41);
    s[8] = b8 ^ (~b0 & b2); s[9] = b9 ^ (~b1 & b3);
    s[18] = b18 ^ (~b10 & b12); s[19] = b19 ^ (~b11 & b13);
    s[28] = b28 ^ (~b20 & b22); s[29] = b29 ^ (~b21 & b23);
    s[38] = b38 ^ (~b30 & b32); s[39] = b39 ^ (~b31 & b33);
    s[48] = b48 ^ (~b40 & b42); s[49] = b49 ^ (~b41 & b43);

    s[0] ^= RC[n];
    s[1] ^= RC[n + 1];
  }
}

/** 50 字清零状态 / fresh zeroed state (50 uint32 words) */
function createState() {
  const s = new Array(50);
  for (let i = 0; i < 50; i++) s[i] = 0;
  return s;
}

/**
 * 计算 keccak256。
 * Compute the Keccak-256 digest of a message.
 * @param {Uint8Array|Buffer|string} input
 * @returns {Buffer} 32 字节摘要 / 32-byte digest
 */
export function keccak256(input) {
  const msg = typeof input === "string" ? Buffer.from(input, "utf8") : Buffer.from(input);
  const RATE_WORDS = 34; // 136 字节 / 136-byte rate for 256-bit output
  const s = createState();
  // absorb：按 136B 分块 XOR 进状态，最后再补一个 padding 块
  // absorb: XOR each 136-byte block into the state, then permute.
  //
  // 特别注意 padding 只作用于「尾巴那个块」。早期版本把 0x80 的置位写进了每一轮，
  // 结果输入 ≥136B（即多于一个 rate）时第一个完整块被污染，摘要全错（在 1–135B
  // 上却看不出来）。发布流程的 dataHash、交易 RLP 都远大于 136B，这个 bug 会直接
  // 让密封文件哈希对不上账，所以这里按块区分得很干净。
  const blocks = Math.floor(msg.length / 136);
  const rem = msg.length % 136; // 尾块实际数据长度 / actual data length of the tail block
  const buf = new Uint32Array(RATE_WORDS);
  for (let b = 0; b <= blocks; b++) {
    buf.fill(0);
    const off = b * 136;
    const isTail = b === blocks; // 只有这块要补 padding / only the tail block gets padding
    const take = isTail ? rem : 136;
    // 直接逐字组装：word j 的四个小端字节
    // little-endian word assembly directly
    for (let j = 0; j < Math.ceil(take / 4); j++) {
      let w = 0;
      for (let k = 0; k < 4; k++) {
        const idx = off + j * 4 + k;
        if (idx < msg.length) w |= msg[idx] << (8 * k);
      }
      buf[j] = w >>> 0;
    }
    if (isTail) {
      // keccak 原版 padding：数据末尾字节放 0x01，块最后字节 |= 0x80（同一字节时合并成 0x81）
      // original-keccak pad: 0x01 after the message, |= 0x80 on the block's last byte
      buf[Math.floor(take / 4)] |= 0x01 << (8 * (take % 4));
      buf[RATE_WORDS - 1] |= 0x80000000;
    }
    for (let i = 0; i < RATE_WORDS; i++) s[i] ^= buf[i];
    f(s);
  }
  // squeeze 前 16 字 = 64B? 我们只要 32B（8 字）/ squeeze first 32 bytes
  const out = Buffer.alloc(32);
  for (let i = 0; i < 8; i++) out.writeUInt32LE(s[i] >>> 0, i * 4);
  return out;
}

export default keccak256;
