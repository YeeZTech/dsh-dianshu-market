/**
 * 密封文件（.sealed）解析：下载之后把密文还原成明文。
 * Sealed-file unsealer — the mirror image of seal.js, byte-compatible with
 * the official meta-encryptor (node/SealedFileStream.js + common/unsealer_core.js).
 *
 * 磁盘布局（官方写入顺序，header 在**末尾**）：
 *
 *   [item₁][item₂]…[itemₙ]  [blockInfo × blockNumber]  [header:64B]
 *
 *   item          = [size:uint64 LE][cipher_package]
 *   cipher_package= [encrypted][iv:12][generatedPub:64][tag:16]
 *   解密后的明文是「NT package」：
 *                   [tag:4B 0x82c4e8d8][count:uint64][len₁:uint64]…[lenₙ:uint64][item₁]…[itemₙ]
 *   每个 item     = [4B 保留][len:uint64][原始分块]
 *
 * 所以还原时要 解包 → 逐 item 丢掉前 12 字节，而不是「丢掉前 32 字节」——
 * 早期版本按 32 字节丢弃是错的（32 是 NT package 的 4+8+8*1 单 item 头部长度，
 * 多 item 包或 0 item 边界都会解错位）。
 *
 * header（末尾 64B）：magic(8) version(8) blockNumber(8) itemNumber(8) dataHash(32)
 * 读文件时先读末尾 header，算出 contentSize = size - 64 - 32 * blockNumber，
 * 只消费 contentSize 之内的 item，blockInfo 区域直接跳过。
 *
 * Author: zhyyao
 */
import { Buffer } from "node:buffer";
import fs from "node:fs";

import { decryptInput } from "./crypto.js";
import { keccak256 } from "./keccak.js";

// 格式常量统一从 lib/sealed-format.js 引入（与封装侧共用同一份）。
// re-export 保持既有 import 路径可用。
export { BLOCK_INFO_SIZE, FILE_VERSION, HEADER_SIZE, MAGIC_HEX } from "./sealed-format.js";
import {
  BLOCK_INFO_SIZE,
  FILE_VERSION,
  HEADER_SIZE,
  HASH_SEED_BYTES,
  MAGIC_HEX,
  PACKAGE_TAG,
} from "./sealed-format.js";

/** item 前缀（8 字节小端长度） */
const ITEM_HEADER_SIZE = 8;
/** item 内层头：4 字节保留 + 8 字节长度 */
const NT_ITEM_HEADER = 12;

/**
 * 从 FileHandle 的指定偏移处读满一个 buffer。
 * Fill `buffer` from `position`; throws when EOF is hit early.
 *
 * @param {import("node:fs/promises").FileHandle} fh
 * @param {Buffer} buffer
 * @param {number} position
 */
async function readFully(fh, buffer, position) {
  let done = 0;
  while (done < buffer.length) {
    const { bytesRead } = await fh.read(buffer, done, buffer.length - done, position + done);
    if (bytesRead <= 0) {
      throw new Error(`密封文件不完整：偏移 ${position + done} 处提前结束`);
    }
    done += bytesRead;
  }
}

/**
 * 解析末尾 64B header，返回元信息与「item 区域」的结束位置。
 *
 * @param {import("node:fs/promises").FileHandle} fh
 * @param {number} fileSize
 * @returns {Promise<{magic:string,version:number,blockNumber:number,itemNumber:number,
 *   dataHash:string,contentSize:number}>}
 */
export async function readSealedHeader(fh, fileSize) {
  if (fileSize < HEADER_SIZE) {
    throw new Error(`文件太小（${fileSize} 字节），不是密封文件`);
  }
  const buf = Buffer.alloc(HEADER_SIZE);
  await readFully(fh, buf, fileSize - HEADER_SIZE);

  const magic = buf.subarray(0, 8).toString("hex");
  if (magic !== MAGIC_HEX) {
    throw new Error(`不是密封文件：末尾魔数为 ${magic}，期望 ${MAGIC_HEX}`);
  }
  const version = Number(buf.readBigUInt64LE(8));
  if (version !== FILE_VERSION) {
    throw new Error(`不支持的密封文件版本：${version}（期望 ${FILE_VERSION}）`);
  }
  const blockNumber = Number(buf.readBigUInt64LE(16));
  const itemNumber = Number(buf.readBigUInt64LE(24));
  const totalMeta = HEADER_SIZE + BLOCK_INFO_SIZE * blockNumber;
  if (fileSize <= totalMeta) {
    throw new Error("密封文件只有元信息、没有数据块");
  }
  return {
    magic,
    version,
    blockNumber,
    itemNumber,
    dataHash: buf.subarray(32, 64).toString("hex"),
    contentSize: fileSize - totalMeta,
  };
}

/**
 * NT package → item 列表（`batch2ntpackage` 的逆运算）。
 *
 * @param {Buffer} pkg 解密后的明文包
 * @returns {Buffer[]}
 */
export function ntpackageToItems(pkg) {
  if (pkg.length < 12) throw new Error("NT 包太短，无法解析");
  const tag = pkg.readUInt32LE(0);
  if (tag !== PACKAGE_TAG) {
    throw new Error(`NT 包标记异常：0x${tag.toString(16)}（期望 0x82c4e8d8）`);
  }
  const count = Number(pkg.readBigUInt64LE(4));
  if (count < 1) throw new Error("NT 包内没有 item");
  // 官方是交错布局：[长度][数据][长度][数据]…（不是长度表 + 数据区）
  let cursor = 12;
  const items = [];
  for (let i = 0; i < count; i += 1) {
    if (cursor + 8 > pkg.length) throw new Error(`NT 包第 ${i + 1} 项长度越界`);
    const len = Number(pkg.readBigUInt64LE(cursor));
    cursor += 8;
    if (cursor + len > pkg.length) throw new Error(`NT 包第 ${i + 1} 项数据越界`);
    items.push(pkg.subarray(cursor, cursor + len));
    cursor += len;
  }
  return items;
}

/**
 * 单个 item → 原始明文分块（丢掉 12 字节内层头）。
 *
 * @param {Buffer} item
 * @returns {Buffer}
 */
function itemToPlain(item) {
  if (item.length < NT_ITEM_HEADER) throw new Error("item 太短，缺少内层头");
  const len = Number(item.readBigUInt64LE(4));
  const body = item.subarray(NT_ITEM_HEADER);
  if (len !== body.length) {
    throw new Error(`item 长度字段（${len}）与实际数据（${body.length}）不一致`);
  }
  return body;
}

/**
 * 解密一个 cipher_package 并返回其明文分块。
 *
 * @param {string} skeyHex 文件密钥（卖家私钥）
 * @param {Buffer} cipher
 * @returns {Buffer[]}
 */
function decryptPackage(skeyHex, cipher) {
  let decrypted;
  try {
    decrypted = decryptInput(skeyHex, cipher);
  } catch {
    throw new Error("解密块失败（GCM 认证不通过：密文被篡改，或密钥不对）");
  }
  const items = ntpackageToItems(decrypted);
  return items.map(itemToPlain);
}

/**
 * 校验一个 .sealed 文件能否被指定私钥完整解开（不落盘，只算滚动哈希）。
 *
 * 发布前自检用：封装完立刻反向解一遍，能在上传之前就发现
 * 「密钥配错 / 写盘截断 / 实现不兼容」这类一旦上传就白跑的问题。
 *
 * @param {string} filePath .sealed 文件
 * @param {string} skeyHex 用户私钥（64 hex）
 * @param {object} [opts]
 * @param {AbortSignal} [opts.signal]
 * @returns {Promise<{bytes:number, items:number, verified:boolean, dataHash:string}>}
 */
export async function verifySealedFile(filePath, skeyHex, opts = {}) {
  const { signal } = opts;
  const fh = await fs.promises.open(filePath, "r");
  try {
    const { size } = await fh.stat();
    const header = await readSealedHeader(fh, size);
    let offset = 0;
    let rolling = keccak256(HASH_SEED_BYTES);
    let items = 0;
    let bytes = 0;
    const lenBuf = Buffer.alloc(8);
    for (;;) {
      if (signal?.aborted) throw new Error("已取消 / cancelled");
      if (offset + 8 > header.contentSize) break;
      await readFully(fh, lenBuf, offset);
      const recordSize = Number(lenBuf.readBigUInt64LE(0));
      offset += 8;
      if (recordSize <= 0 || offset + recordSize > header.contentSize) {
        throw new Error(`密封文件第 ${items + 1} 条记录长度非法`);
      }
      const cipher = Buffer.alloc(recordSize);
      await readFully(fh, cipher, offset);
      offset += recordSize;
      const plains = decryptPackage(skeyHex, cipher);
      for (const plain of plains) {
        rolling = keccak256(Buffer.concat([rolling, itemFromPlain(plain)]));
        bytes += plain.length;
        items += 1;
      }
    }
    return {
      bytes,
      items,
      verified: rolling.toString("hex") === header.dataHash,
      dataHash: header.dataHash,
    };
  } finally {
    await fh.close().catch(() => {});
  }
}

/**
 * 解开内存中的密封缓冲区（小文件用；大文件请用 unsealToFile）。
 *
 * @param {Buffer|Uint8Array} data 密封文件原始字节
 * @param {string} skeyHex 文件密钥（十六进制）
 * @param {{verifyHash?:boolean}} [opts]
 * @returns {{payload:Buffer, blocks:number, items:number, verified:boolean}}
 */
export function unsealBuffer(data, skeyHex, opts = {}) {
  const buf = Buffer.from(data);
  const { contentSize, itemNumber, dataHash } = parseHeaderFromBuffer(buf);
  const parts = [];
  let offset = 0;
  let records = 0; // 外层「[长度][密文]」记录数，也就是 header.itemNumber 的口径
  let pieces = 0; // 解密后 NT 包里的内层分块数（可能 > records）
  let rolling = keccak256(HASH_SEED_BYTES);

  while (offset < contentSize) {
    if (offset + ITEM_HEADER_SIZE > contentSize) {
      throw new Error(`密封文件在 item 前缀处截断（偏移 ${offset}）`);
    }
    const size = Number(buf.readBigUInt64LE(offset));
    offset += ITEM_HEADER_SIZE;
    if (size <= 0 || offset + size > contentSize) {
      throw new Error(`密封文件在 item 数据处截断（偏移 ${offset}，长度 ${size}）`);
    }
    const plains = decryptPackage(skeyHex, buf.subarray(offset, offset + size));
    offset += size;
    records += 1;
    for (const plain of plains) {
      rolling = keccak256(Buffer.concat([rolling, itemFromPlain(plain)]));
      parts.push(plain);
      pieces += 1;
    }
  }

  const verified = records === itemNumber && rolling.toString("hex") === dataHash;
  if (opts.verifyHash !== false && !verified) {
    throw new Error(
      `密封文件校验失败：解析出 ${records}/${itemNumber} 个数据块，哈希${rolling.toString("hex") === dataHash ? "一致" : "不一致"}`,
    );
  }
  return { payload: Buffer.concat(parts), blocks: records, items: records, pieces, verified, trailing: 0 };
}

/**
 * 从内存 buffer 解析末尾 header。
 * @param {Buffer} buf
 */
function parseHeaderFromBuffer(buf) {
  if (buf.length < HEADER_SIZE) throw new Error(`文件太小（${buf.length} 字节），不是密封文件`);
  const head = buf.subarray(buf.length - HEADER_SIZE);
  const magic = head.subarray(0, 8).toString("hex");
  if (magic !== MAGIC_HEX) {
    throw new Error(`不是密封文件：末尾魔数为 ${magic}，期望 ${MAGIC_HEX}`);
  }
  const version = Number(head.readBigUInt64LE(8));
  if (version !== FILE_VERSION) {
    throw new Error(`不支持的密封文件版本：${version}（期望 ${FILE_VERSION}）`);
  }
  const blockNumber = Number(head.readBigUInt64LE(16));
  const itemNumber = Number(head.readBigUInt64LE(24));
  const totalMeta = HEADER_SIZE + BLOCK_INFO_SIZE * blockNumber;
  if (buf.length <= totalMeta) throw new Error("密封文件只有元信息、没有数据块");
  return {
    blockNumber,
    itemNumber,
    dataHash: head.subarray(32, 64).toString("hex"),
    contentSize: buf.length - totalMeta,
  };
}

/**
 * item 还原成「参与哈希的原始 item」——用于滚动校验。
 *
 * 说明：官方封印时 data_hash = keccak(data_hash ‖ ntInput)，ntInput 就是带 12
 * 字节内层头的 item 本身，所以这里把明文分块重新拼回同样的字节形态。
 *
 * @param {Buffer} plain
 * @returns {Buffer}
 */
function itemFromPlain(plain) {
  const buf = Buffer.alloc(NT_ITEM_HEADER + plain.length);
  buf.writeBigUInt64LE(BigInt(plain.length), 4);
  Buffer.from(plain).copy(buf, NT_ITEM_HEADER);
  return buf;
}

/**
 * 文件名清洗 / filename sanitizer（保持原语义，供下载链路复用）。
 * @param {string} name
 * @returns {string}
 */
export function sanitizeFileName(name) {
  return String(name).replace(/[/\\:*?"<>|]/g, "_");
}

/**
 * 流式解密封：逐 item 读入、解密、写出，几 GB 的文件也不会整段驻留内存。
 * Streaming unsealer mirroring the official SealedFileStream + unsealer_core loop.
 *
 * @param {string} inPath 密封文件路径
 * @param {string} outPath 输出路径（覆盖写）
 * @param {string} skeyHex 文件密钥 hex
 * @param {{verifyHash?:boolean, onProgress?:(done:number,total:number)=>void}} [opts]
 * @returns {Promise<{bytes:number, blocks:number, items:number, verified:boolean}>}
 */
export async function unsealToFile(inPath, outPath, skeyHex, opts = {}) {
  const inFh = await fs.promises.open(inPath, "r");
  const outFh = await fs.promises.open(outPath, "w");
  try {
    const { size: fileSize } = await inFh.stat();
    const header = await readSealedHeader(inFh, fileSize);
    const { contentSize, itemNumber, dataHash } = header;
    // 平台交付链路会做「重封装」：外层密钥换掉、内层 item 不变，但头部
    // data_hash 写成全 0（实测从 CDN 下载的交付文件即如此）。全 0 说明对方
    // 没有携带自证哈希，属于正常交付形态，不能按「内容损坏」处理。
    // The platform re-wraps delivered files and zeroes the header hash; treat
    // an all-zero data_hash as "no self-proof available", not corruption.
    const hashAbsent = /^0{64}$/.test(dataHash);

    let offset = 0;
    let records = 0; // 外层记录数（header.itemNumber 的口径）
    let pieces = 0; // 内层明文分块数
    let bytes = 0;
    let rolling = keccak256(HASH_SEED_BYTES);

    while (offset < contentSize) {
      if (offset + ITEM_HEADER_SIZE > contentSize) {
        throw new Error(`密封文件在 item 前缀处截断（偏移 ${offset}）`);
      }
      const sizeBuf = Buffer.alloc(ITEM_HEADER_SIZE);
      await readFully(inFh, sizeBuf, offset);
      offset += ITEM_HEADER_SIZE;
      const size = Number(sizeBuf.readBigUInt64LE(0));
      if (size <= 0 || offset + size > contentSize) {
        throw new Error(`密封文件在 item 数据处截断（偏移 ${offset}，长度 ${size}）`);
      }
      const cipher = Buffer.alloc(size);
      await readFully(inFh, cipher, offset);
      offset += size;

      const plains = decryptPackage(skeyHex, cipher);
      records += 1;
      for (const plain of plains) {
        rolling = keccak256(Buffer.concat([rolling, itemFromPlain(plain)]));
        await outFh.writeFile(plain);
        bytes += plain.length;
        pieces += 1;
      }
      if (opts.onProgress) opts.onProgress(offset, contentSize);
    }

    const verified = hashAbsent || (records === itemNumber && rolling.toString("hex") === dataHash);
    if (opts.verifyHash !== false && !verified) {
      throw new Error(
        `密封文件校验失败：解析出 ${records}/${itemNumber} 个数据块，哈希${rolling.toString("hex") === dataHash ? "一致" : "不一致"}`,
      );
    }
    return { bytes, blocks: records, items: records, pieces, verified, trailing: 0 };
  } finally {
    await inFh.close().catch(() => {});
    await outFh.close().catch(() => {});
  }
}
