/**
 * 密封文件（.sealed）打包：上传发布的第一步。
 * Sealed-file writer — the counterpart of sealed.js's unsealer.
 *
 * 文件布局（与客户端发布产物逐字节一致）：
 *   重复 { [itemSize:uint64 LE][cipher_package] }
 *   cipher_package = [encrypted][iv:12][generatedPub:64][tag:16]（prefix 0x02 输入包）
 *   ... 明文分块（每块最大 64KiB）→ 组包（单包可含多个 item）→ 加密
 *   末尾：blockInfo（每块 32 字节）× N + header（64 字节）
 *
 * 明文与哈希的关系（服务端/下载侧都要靠它对账）：
 *   item      = toNtInput(chunk)   // [4B 保留 0][8B LE 长度][chunk]
 *   package   = [4B 包标记 0x82c4e8d8][8B 数量=1][8B 长度][item]
 *   data_hash = keccak(keccak("Fidelius") || item₁ || item₂ || …)
 *   hash_sig  = EIP-191 签名(用户私钥, data_hash)
 *
 * 解密回来时（见 sealed.js unsealToFile）：先用 NT 包布局逐项取出 item，
 * 再从每个 item 丢弃前 12 字节得到原始分块。两端布局必须严格对应——
 * 注意包内是「[长度][数据]」交错的，不是长度表加数据区。
 *
 * Author: zhyyao
 */
import { Buffer } from "node:buffer";
import fs from "node:fs";
import { keccak256 } from "./keccak.js";
import {
  encryptMessage,
  generatePrivateKey,
  hexToBytes,
  publicKeyFromPrivate,
  signMessage,
  toHex,
} from "./crypto.js";

// ---------- 格式常量（对齐 meta-encryptor 的 limits / header_util）----------

/** 明文分块上限：64KiB，Sealer 的 threshold */
export const MAX_ITEM_SIZE = 64 * 1024;
// 格式常量统一从 lib/sealed-format.js 引入（与解封侧共用同一份，
// 避免两边各抄一份后改漏一处——见该文件头注释）。
// re-export 保持既有 import 路径可用（测试与外部模块从本文件取常量）。
export { BLOCK_INFO_SIZE, FILE_VERSION, HEADER_SIZE, MAGIC_HEX } from "./sealed-format.js";
import {
  BLOCK_INFO_SIZE,
  FILE_VERSION,
  HEADER_SIZE,
  MAGIC_HEX,
  HASH_SEED_BYTES,
  ITEMS_PER_BLOCK,
  PACKAGE_TAG,
} from "./sealed-format.js";

// ---------- 基础编码 ----------

/**
 * 明文分块 → 待封装的 item。
 * item 布局：[4B 保留 0][8B 小端长度][分块数据]，总长 12 + chunk.length。
 *
 * 注意：前 4 字节是网络序占位（原始实现里留 0），真正被读的是 4..12 的长度；
 * 下载侧丢弃前 12 字节时才能还原出原始分块。
 *
 * @param {Buffer} chunk 明文分块（≤ 64KiB）
 * @returns {Buffer}
 */
export function toNtInput(chunk) {
  const buf = Buffer.alloc(12 + chunk.length);
  // buf[0..3] 保留位，保持 0
  buf.writeBigUInt64LE(BigInt(chunk.length), 4);
  Buffer.from(chunk).copy(buf, 12);
  return buf;
}

/**
 * 把一组 item 包成「NT package」。
 *
 * 官方 batch2ntpackage 是**交错**布局（不是「长度表 + 数据区」）：
 *   [4B 标记 0x82c4e8d8][8B 小端数量] 然后 重复 { [8B 小端长度][该项数据] }
 *
 * 单 item 时两种写法恰好一样，多 item 时会错位——所以必须严格按官方来。
 * 标记同样是小端写入（0x82c4e8d8 落盘成 d8 e8 c4 82）。
 *
 * @param {Buffer[]} items 待打包的 item 列表
 * @returns {Buffer}
 */
export function batchToPackage(items) {
  let size = 4 + 8;
  for (const item of items) size += 8 + item.length;
  const buf = Buffer.alloc(size);
  buf.writeUInt32LE(PACKAGE_TAG, 0); // 小端，与官方 batch2ntpackage 一致
  buf.writeBigUInt64LE(BigInt(items.length), 4);
  let offset = 12;
  for (const item of items) {
    buf.writeBigUInt64LE(BigInt(item.length), offset);
    offset += 8;
    Buffer.from(item).copy(buf, offset);
    offset += item.length;
  }
  return buf;
}

/**
 * 组装尾部 blockInfo（32 字节）。
 * 布局：start_item_index(u64@0) end_item_index(u64@8) start_file_pos(u64@16) end_file_pos(u64@24)。
 *
 * @param {{startItemIndex:number,endItemIndex:number,startFilePos:number,endFilePos:number}} b
 * @returns {Buffer}
 */
export function blockInfoToBuffer(b) {
  const buf = Buffer.alloc(BLOCK_INFO_SIZE);
  buf.writeBigUInt64LE(BigInt(b.startItemIndex), 0);
  buf.writeBigUInt64LE(BigInt(b.endItemIndex), 8);
  buf.writeBigUInt64LE(BigInt(b.startFilePos), 16);
  buf.writeBigUInt64LE(BigInt(b.endFilePos), 24);
  return buf;
}

/**
 * 组装尾部 header（64 字节）。
 * 布局：magic(8B) version(u64@8) blockNumber(u64@16) itemNumber(u64@24) dataHash(32B@32)。
 *
 * @param {{blockNumber:number,itemNumber:number,dataHash:Buffer}} h
 * @returns {Buffer}
 */
export function headerToBuffer(h) {
  const buf = Buffer.alloc(HEADER_SIZE);
  Buffer.from(MAGIC_HEX, "hex").copy(buf, 0);
  buf.writeBigUInt64LE(BigInt(FILE_VERSION), 8);
  buf.writeBigUInt64LE(BigInt(h.blockNumber), 16);
  buf.writeBigUInt64LE(BigInt(h.itemNumber), 24);
  Buffer.from(h.dataHash).copy(buf, 32);
  return buf;
}

/**
 * 哈希初始值：keccak256("Fidelius")。
 * @returns {Buffer}
 */
export function hashSeed() {
  return keccak256(HASH_SEED_BYTES);
}

// ---------- 打包主流程 ----------

/**
 * 把一个本地文件封装成 .sealed，并返回发布所需的三个字段。
 *
 * 全流程流式处理：内存里最多同时驻留 64KiB 明文 + 一个 package 的密文，
 * 几 GB 的文件也不会被整段读入。
 *
 * @param {object} opts
 * @param {string} opts.inPath 明文文件路径
 * @param {string} opts.outPath 输出 .sealed 路径
 * @param {string} opts.publicKey 用户公钥（64 hex，写在 shu_public_key 里）
 * @param {string} opts.privateKey 用户私钥（64 hex，只用于签名 data_hash）
 * @param {(frac:number)=>void} [opts.onProgress] 进度回调（0~1，按明文读取量）
 * @param {AbortSignal} [opts.signal] 外部取消信号
 * @returns {Promise<{dataHash:string, hashSig:string, shuPublicKey:string,
 *   fileSize:number, itemNumber:number, blockNumber:number}>}
 *   dataHash/hashSig/shuPublicKey 三个字段就是 meta.json 与上链 extraInfo 的内容
 */
export async function sealFile(opts) {
  const { inPath, outPath, publicKey, privateKey, onProgress, signal } = opts;
  if (!inPath || !outPath) throw new Error("sealFile 需要 inPath 与 outPath");
  if (!publicKey || !/^[0-9a-fA-F]{128}$/.test(publicKey)) {
    throw new Error("公钥格式异常：需要 128 位十六进制（64 字节裸公钥）");
  }
  if (!privateKey || !/^[0-9a-fA-F]{64}$/.test(privateKey)) {
    throw new Error("私钥格式异常：需要 64 位十六进制");
  }

  const pubHex = publicKey.toLowerCase();
  const keyPairPublic = Buffer.from(hexToBytes(publicKey)); // 64B

  const out = fs.createWriteStream(outPath);
  // 输出路径不可写（例如源目录只读的老版本行为）时，WriteStream 会抛 'error'；
  // 没有人监听会变成未捕获异常把进程带崩，这里转成可读错误。
  let outError = null;
  out.on("error", (err) => {
    outError = err;
  });
  /** 写满一个 chunk 就 resolve 的 waitFn，避免 do_seal 里出现回调地狱 */
  const writeChunk = (buf) =>
    new Promise((resolve, reject) => {
      out.write(buf, (err) => (err ? reject(err) : resolve()));
    });

  let fileSize = 0;
  let itemNumber = 0; // 已封装的 item 总数
  /** 当前块的 32 字节信息缓冲区列表（块满 256 个就推入） */
  const blockInfos = [];
  let curBlock = null; // {startItemIndex, endItemIndex, startFilePos, endFilePos}
  let filePos = 0; // 已写出密文的字节数
  let dataHash = hashSeed();

  const inFh = await fs.promises.open(inPath, "r");
  try {
    const { size } = await inFh.stat();
    // 每块读取 64KiB：与 Sealer 的 threshold 完全一致，天然做到一块一个 item。
    const chunkBuf = Buffer.alloc(MAX_ITEM_SIZE);
    let readTotal = 0;

    for (;;) {
      if (signal?.aborted) throw new Error("已取消 / cancelled");
      const { bytesRead } = await inFh.read(chunkBuf, 0, MAX_ITEM_SIZE, readTotal);
      if (bytesRead <= 0) break;
      const chunk = chunkBuf.subarray(0, bytesRead);
      readTotal += bytesRead;

      // 1) 明文分块 → item（12 + len）
      const item = toNtInput(chunk);

      // 2) 滚动哈希：data_hash = keccak(data_hash || item)
      dataHash = keccak256(Buffer.concat([dataHash, item]));

      // 3) 组包 → 加密。每次 item 都用新的临时密钥（与原始 write_batch 行为一致）。
      const pkg = batchToPackage([item]);
      const otsPriv = generatePrivateKey();
      const otsPub = Buffer.from(hexToBytes(publicKeyFromPrivate(otsPriv)));
      const cipher = encryptMessage(pubHex, otsPriv, pkg, otsPub, 0x02);

      // 4) 写 [8B 小端长度][密文]，并推进文件位置
      const lenBuf = Buffer.alloc(8);
      lenBuf.writeBigUInt64LE(BigInt(cipher.length), 0);
      await writeChunk(lenBuf);
      await writeChunk(cipher);
      filePos += 8 + cipher.length;

      // 5) 维护 blockInfo（每 ITEMS_PER_BLOCK 个 item 换一块）
      itemNumber += 1;
      if (curBlock === null) {
        curBlock = {
          startItemIndex: itemNumber - 1,
          endItemIndex: itemNumber,
          startFilePos: filePos - (8 + cipher.length),
          endFilePos: filePos,
        };
      } else {
        curBlock.endItemIndex = itemNumber;
        curBlock.endFilePos = filePos;
      }
      if (itemNumber % ITEMS_PER_BLOCK === 0) {
        blockInfos.push(blockInfoToBuffer(curBlock));
        curBlock = null;
      }

      if (onProgress) onProgress(size > 0 ? readTotal / size : 1);
    }

    fileSize = readTotal;
    if (itemNumber === 0) throw new Error("源文件为空，无法发布 / empty file");

    // 6) 收尾：把 last 块（不满 256 个的那块）也记下来
    if (curBlock !== null) blockInfos.push(blockInfoToBuffer(curBlock));

    // 7) 尾部：blockInfo × N，再写 64B header
    await writeChunk(Buffer.concat(blockInfos));
    await writeChunk(headerToBuffer({ blockNumber: blockInfos.length, itemNumber, dataHash }));

    await new Promise((resolve, reject) => out.end((err) => (err ? reject(err) : resolve())));
    if (outError) throw new Error(`写入封装文件失败：${outError.message ?? outError}`);

    // 8) hash_sig：对 data_hash 做 EIP-191 签名（65B，[r|s|v]）
    const hashSig = signMessage(privateKey, dataHash);

    return {
      dataHash: toHex(dataHash),
      hashSig: toHex(hashSig),
      shuPublicKey: pubHex,
      fileSize,
      itemNumber,
      blockNumber: blockInfos.length,
    };
  } finally {
    await inFh.close().catch(() => {});
    // 任何异常都要把写流关掉，避免留下半截文件与句柄
    out.destroy();
  }
}

/**
 * 读取 .sealed 文件尾部的 64B header（校验与排查用）。
 * @param {string} filePath
 * @returns {Promise<{magic:string,version:number,blockNumber:number,itemNumber:number,dataHash:string}>}
 */
export async function readSealedHeader(filePath) {
  const fh = await fs.promises.open(filePath, "r");
  try {
    const { size } = await fh.stat();
    if (size < HEADER_SIZE) throw new Error("文件太短，不是密封文件");
    const buf = Buffer.alloc(HEADER_SIZE);
    await fh.read(buf, 0, HEADER_SIZE, size - HEADER_SIZE);
    const magic = buf.subarray(0, 8).toString("hex");
    if (magic !== MAGIC_HEX) throw new Error(`魔数不匹配：${magic}`);
    return {
      magic,
      version: Number(buf.readBigUInt64LE(8)),
      blockNumber: Number(buf.readBigUInt64LE(16)),
      itemNumber: Number(buf.readBigUInt64LE(24)),
      dataHash: buf.subarray(32, 64).toString("hex"),
    };
  } finally {
    await fh.close().catch(() => {});
  }
}
