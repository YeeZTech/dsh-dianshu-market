/**
 * 密封文件的格式常量（一处定义，读写两侧共用）。
 * On-disk format constants shared by the sealer and the unsealer.
 *
 * `lib/seal.js`（封装）与 `lib/sealed.js`（解封）原先各抄了一份
 * PACKAGE_TAG / HASH_SEED / 头部尺寸；两边任何一处改错都会让新旧文件
 * 互相读不出来，却因为单测只测一侧而发现不了。这里做成唯一来源。
 * The sealer and unsealer used to duplicate these; a mismatch between the
 * two would break round-tripping without either side's tests noticing.
 */

/** 头部魔数（16 进制字符串 "1fe2ef7f3ed18847"，按 8 字节写入）/ magic, hex. */
export const MAGIC_HEX = "1fe2ef7f3ed18847";

/** 文件版本号 / file version written into the header. */
export const FILE_VERSION = 2;

/** 尾部 header 固定字节数 / fixed header size at the end of the file. */
export const HEADER_SIZE = 64;

/** 每个 blockInfo 的固定字节数 / fixed size of one blockInfo record. */
export const BLOCK_INFO_SIZE = 32;

/** 一块里最多放多少个 item / max items carried by one sealed block. */
export const ITEMS_PER_BLOCK = 256;

/** 单个 NT package 的包头标记（小端写 4 字节）/ NT package magic. */
export const PACKAGE_TAG = 0x82c4e8d8;

/** 滚动哈希初始盐值（keccak256 的输入）/ rolling-hash seed string. */
export const HASH_SEED = "Fidelius";

/** 同上，预编码成 Buffer 供哈希函数直接使用 / seed pre-encoded as bytes. */
export const HASH_SEED_BYTES = Buffer.from(HASH_SEED, "utf8");
