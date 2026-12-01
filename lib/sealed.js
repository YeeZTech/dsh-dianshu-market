/**
 * 密封文件解析（下载后的 .sealed 载荷）。
 * Sealed-file block parser / unsealer.
 *
 * 文件布局：
 * 重复 [itemSize:uint64 LE][cipher_package:itemSize]
 *   cipher_package = [encrypted][iv:12][pubKey:64][tag:16]（prefix 0x02 输入包）
 * 解密后：若明文长度 > 32 丢弃前 32 字节块头，否则整块保留。
 *
 * Author: zhyyao
 */
import { Buffer } from "node:buffer";
import fs from "node:fs";
import { decryptInput } from "./crypto.js";

const BLOCK_HEADER = 32;

/**
 * 解开内存中的密封缓冲区。
 * @param {Buffer} data 密封文件原始字节
 * @param {string} sealedPriKeyHex 文件密钥（十六进制）
 * @returns {{payload: Buffer, blocks: number, trailing: Buffer}}
 *   payload=拼接后的有效数据；blocks=成功解密块数；trailing=尾部残块（不足一个完整块）
 */
export function unsealBuffer(data, sealedPriKeyHex) {
  const buf = Buffer.from(data);
  const parts = [];
  let offset = 0;
  let blocks = 0;

  while (offset + 8 <= buf.length) {
    const itemSize = Number(buf.readBigUInt64LE(offset)); // BigInt 防超大值溢出
    offset += 8;
    if (itemSize <= BLOCK_HEADER || offset + itemSize > buf.length) break; // 尾部残块/异常块直接停止

    const cipherPkg = buf.subarray(offset, offset + itemSize);
    let decrypted;
    try {
      decrypted = decryptInput(sealedPriKeyHex, cipherPkg);
    } catch (err) {
      throw new Error(`解密块失败（第 ${blocks + 1} 块）: ${err.message}`);
    }
    if (decrypted.length > BLOCK_HEADER) decrypted = decrypted.subarray(BLOCK_HEADER);
    parts.push(decrypted);
    blocks += 1;
    offset += itemSize;
  }

  if (blocks === 0) throw new Error("密封文件中没有可解密的块");
  return { payload: Buffer.concat(parts), blocks, trailing: buf.subarray(offset) };
}

/** 文件名清洗/ filename sanitizer */
export function sanitizeFileName(name) {
  return String(name).replace(/[/\\:*?"<>|]/g, "_");
}

/**
 * 流式解密封：逐块读入、解密、写出，不整文件驻留内存。
 * Streaming unsealer: reads block by block, decrypts, appends to output —
 * mirrors the official streaming unseal loop so multi-GB sealed files never materialize.
 *
 * @param {string} inPath 密封文件路径
 * @param {string} outPath 输出路径（覆盖写）
 * @param {string} sealedPriKeyHex 文件密钥 hex
 * @returns {Promise<{bytes:number, blocks:number, trailing:number}>}
 */
export async function unsealToFile(inPath, outPath, sealedPriKeyHex) {
  const inFh = await fs.promises.open(inPath, "r");
  const outFh = await fs.promises.open(outPath, "w");
  try {
    const { size: fileSize } = await inFh.stat();
    let pos = 0;
    let blocks = 0;
    let written = 0;
    for (;;) {
      if (pos + 8 > fileSize) break; // 头部都不足 8 字节：残尾 / header incomplete
      const head = Buffer.alloc(8);
      await readFully(inFh, head, pos);
      pos += 8;
      const itemSize = Number(head.readBigUInt64LE(0)); // BigInt 防超大值溢出
      if (itemSize <= BLOCK_HEADER || pos + itemSize > fileSize) break; // 异常块/不完整块：停止
      const cipher = Buffer.alloc(itemSize);
      await readFully(inFh, cipher, pos);
      pos += itemSize;
      let decrypted;
      try {
        decrypted = decryptInput(sealedPriKeyHex, cipher);
      } catch (err) {
        throw new Error(`解密块失败（第 ${blocks + 1} 块）: ${err.message}`);
      }
      if (decrypted.length > BLOCK_HEADER) decrypted = decrypted.subarray(BLOCK_HEADER);
      await outFh.writeFile(decrypted);
      written += decrypted.length;
      blocks += 1;
    }
    if (blocks === 0) throw new Error("密封文件中没有可解密的块");
    return { bytes: written, blocks, trailing: fileSize - pos };
  } finally {
    await inFh.close().catch(() => {});
    await outFh.close().catch(() => {});
  }
}

/** 从 FileHandle 指定偏移读满 buffer / fill buffer from offset. */
async function readFully(fh, buffer, position) {
  let done = 0;
  while (done < buffer.length) {
    const { bytesRead } = await fh.read(buffer, done, buffer.length - done, position + done);
    if (bytesRead <= 0) break; // EOF（调用方已保证范围内，理论到不了）
    done += bytesRead;
  }
}
