/**
 * 链上操作：EIP-155 交易签名 + 典枢链 API 客户端。
 * Chain layer: EIP-155 legacy tx signing + Dianshu chain API client.
 *
 *  - signOffChainSkeyTx：requestOffChainSkey(bytes32,bytes32,bytes32) 交易，
 *    RLP [nonce,gasPrice,gasLimit,to,value=0,data,v,r,s]，v=chainId*2+35+recID
 *  - createChainClient：initDataTransaction / sendDataTransaction / task/check/task
 *
 * Byte-exact signing verified against fixtures (test/fixtures/vectors.json → tx).
 *
 * Author: zhyyao
 */
import { Buffer } from "node:buffer";
import { keccak256 } from "./keccak.js";
import { hexToBytes, toHex } from "./crypto.js";
import { signDigest, toBig, bigTo32, mod, N } from "./secp256k1.js";

// ---------- 最小 RLP 编码（够用即可：整数/字节串/一维列表）----------
// Minimal RLP: enough for a legacy tx (bytes, big-int, one-level list).

/** RLP 编码单元素 / encode one RLP item */
export function rlpEncode(item) {
  if (typeof item === "bigint" || typeof item === "number") {
    // 整数：大端、去前导零、0 → 空串 / int: minimal big-endian, 0 -> empty
    if (item === 0) return rlpBytes(Buffer.alloc(0));
    let h = item.toString(16);
    if (h.length % 2) h = "0" + h;
    return rlpBytes(Buffer.from(h, "hex"));
  }
  const b = Buffer.from(item);
  return rlpBytes(b);
}
function rlpBytes(b) {
  if (b.length === 1 && b[0] < 0x80) return b; // 单字节 ASCII 直接输出
  return Buffer.concat([rlpHeader(b.length, 0x80), b]);
}
function rlpList(items) {
  const body = Buffer.concat(items.map(rlpEncode));
  return Buffer.concat([rlpHeader(body.length, 0xc0), body]);
}
function rlpHeader(len, offset) {
  if (len < 56) return Buffer.from([offset + len]);
  const hexLen = len.toString(16);
  const lb = Buffer.from(hexLen.length % 2 ? "0" + hexLen : hexLen, "hex");
  return Buffer.concat([Buffer.from([offset + 55 + lb.length]), lb]);
}

// ---------- 签名 ----------

/** 宽容 hex→32B：奇数长度截尾、非法字节置 0（宽松解析：非法字节置 0）*/
function lenientHexBytes(s, max) {
  let h = String(s || "");
  if (h.startsWith("0x") || h.startsWith("0X")) h = h.slice(2);
  const out = Buffer.alloc(max);
  for (let i = 0; i + 1 < h.length && i / 2 < max; i += 2) {
    const v = parseInt(h.slice(i, i + 2), 16);
    out[i / 2] = Number.isNaN(v) ? 0 : v;
  }
  return out;
}

/** hex 字符串 → 32 字节（截断/右侧补零）*/
export function hexToBytes32(hexStr) {
  return lenientHexBytes(hexStr, 32);
}

/**
 * 对 requestOffChainSkey 交易本地签名（EIP-155）。
 * Sign the offChainSkey request tx. Returns "0x…".
 * @param {object} init initDataTransaction 响应 {nonce,gasPrice,gasLimit,contractAddress,chainId,dataOnChainHash,requestOnChainHash,resultOnChainHash}
 * @param {string} priKeyHex 用户私钥
 */
export function signOffChainSkeyTx(init, priKeyHex) {
  const priv = toBig(hexToBytes(priKeyHex));
  // 4 字节选择器 = keccak256(签名串) 前 4 字节
  const methodID = keccak256(Buffer.from("requestOffChainSkey(bytes32,bytes32,bytes32)", "utf8")).subarray(0, 4);
  const data = Buffer.concat([
    methodID,
    hexToBytes32(init.dataOnChainHash),
    hexToBytes32(init.requestOnChainHash),
    hexToBytes32(init.resultOnChainHash),
  ]);
  // 地址必须恰好 40 位十六进制——补零会让交易打到错误合约，链上不可撤回。
  // Exactly 40 hex digits; zero-padding a short address targets the wrong
  // contract, and that is irreversible.
  const addrHex = String(init.contractAddress).replace(/^0x/i, "");
  if (!/^[0-9a-fA-F]{40}$/.test(addrHex)) throw new Error("contractAddress 非法 / bad address");
  const to = hexToBytes(addrHex);

  const chainId = BigInt(init.chainId);
  const unsigned = rlpList([
    BigInt(init.nonce), BigInt(init.gasPrice), BigInt(init.gasLimit),
    to, 0, data, chainId, 0, 0, // EIP-155：尾部挂 chainId,0,0
  ]);
  const digest = keccak256(unsigned);
  const { r, s, recID } = signDigest(digest, mod(priv, N));
  const v = chainId * 2n + 35n + BigInt(recID);
  // r/s 必须按最小整数编码（去前导零），RLP 整数的规矩
  const signed = rlpList([
    BigInt(init.nonce), BigInt(init.gasPrice), BigInt(init.gasLimit),
    Buffer.from(to), 0, Buffer.from(data), v,
    trimInt(bigTo32(r)), trimInt(bigTo32(s)),
  ]);
  return "0x" + toHex(signed);
}
/** r/s 以最小整数编码（RLP 整数不允许前导零）*/
function trimInt(b) {
  const buf = Buffer.from(b);
  let i = 0;
  while (i < buf.length - 1 && buf[i] === 0) i++;
  return buf.subarray(i);
}

// ---------- 发布数据：createStaticData 交易 ----------

/** createStaticData 的函数签名串（签名选择器用它算） */
export const CREATE_STATIC_DATA_SIG = "createStaticData(bytes32,string,uint256,bytes,bytes)";

/**
 * ABI 编码 createStaticData 的参数。
 *
 * 参数表（与站点客户端发布脚本一致）：
 *   bytes32 hash      明文的滚动哈希
 *   string  metaJson  上链的元信息（data_hash/hash_sig/shu_public_key 的 JSON 串）
 *   uint256 price     价格（单位：1e-6 元，取整）
 *   bytes   publicKey 用户公钥（64 字节裸公钥）
 *   bytes   hashSig   用户对 data_hash 的签名（65 字节）
 *
 * head 固定 5 个 32B 槽位；string/bytes 是动态类型，槽位里放「相对参数区起点的偏移」，
 * 动态段按参数出现顺序依次追加，长度补到 32 字节对齐。
 *
 * @param {object} fields
 * @returns {Buffer} 编码后的参数体（不含选择器）
 */
export function abiEncodeCreateStaticData(fields) {
  const hash = normalizeBytes32(fields.hash);
  const metaJson = Buffer.from(String(fields.metaJson ?? ""), "utf8");
  const price = BigInt(Math.floor(Number(fields.price ?? 0)) * 1_000_000);
  const publicKey = Buffer.from(strip0x(fields.publicKey), "hex");
  const hashSig = Buffer.from(strip0x(fields.hashSig), "hex");

  const headSize = 32 * 5; // 静态槽位区
  const words = [];
  const dynamics = [];
  let dynOffset = headSize;

  // 第 1 槽：bytes32 直接占满
  words.push(hash);

  // 第 2 槽：string metaJson（偏移 + 动态段）
  words.push(uint256ToWord(dynOffset));
  {
    const seg = concatLenAndPad(metaJson);
    dynamics.push(seg);
    dynOffset += seg.length;
  }

  // 第 3 槽：uint256 price
  words.push(uint256ToWord(price));

  // 第 4 槽：bytes publicKey
  words.push(uint256ToWord(dynOffset));
  {
    const seg = concatLenAndPad(publicKey);
    dynamics.push(seg);
    dynOffset += seg.length;
  }

  // 第 5 槽：bytes hashSig
  words.push(uint256ToWord(dynOffset));
  {
    const seg = concatLenAndPad(hashSig);
    dynamics.push(seg);
    dynOffset += seg.length;
  }

  return Buffer.concat([...words, ...dynamics]);
}

/** 把参数体拼上 4 字节方法选择器 / prepend 4-byte selector */
export function encodeCreateStaticData(fields) {
  const selector = keccak256(Buffer.from(CREATE_STATIC_DATA_SIG, "utf8")).subarray(0, 4);
  return Buffer.concat([selector, abiEncodeCreateStaticData(fields)]);
}

/**
 * 生成 dry-run 请求体（服务端估算 gas，不上链）。
 * @param {object} init initDataTransaction 响应
 * @param {object} fields createStaticData 的五个参数
 */
export function buildCreateStaticDataDryRun(init, fields) {
  return {
    functionName: "createStaticData",
    contractAddress: init.contractAddress,
    nonce: String(init.nonce),
    gasPrice: String(init.gasPrice),
    gasLimit: String(init.gasLimit),
    functionEncoder: "0x" + toHex(encodeCreateStaticData(fields)),
  };
}

/**
 * 对 createStaticData 交易本地签名（EIP-155 legacy）。
 * @param {object} init initDataTransaction 响应（含 nonce/gasPrice/gasLimit/contractAddress/chainId）
 * @param {object} fields createStaticData 的五个参数
 * @param {string} priKeyHex 用户私钥
 * @returns {string} 0x 开头的已签名交易
 */
export function signCreateStaticDataTx(init, fields, priKeyHex) {
  const data = encodeCreateStaticData(fields);
  const priv = toBig(hexToBytes(priKeyHex));
  // 地址必须恰好 40 位十六进制——补零会让交易打到错误合约，链上不可撤回。
  // Exactly 40 hex digits; zero-padding a short address targets the wrong
  // contract, and that is irreversible.
  const addrHex = String(init.contractAddress).replace(/^0x/i, "");
  if (!/^[0-9a-fA-F]{40}$/.test(addrHex)) throw new Error("contractAddress 非法 / bad address");
  const to = hexToBytes(addrHex);

  const chainId = BigInt(init.chainId);
  const unsigned = rlpList([
    BigInt(init.nonce), BigInt(init.gasPrice), BigInt(init.gasLimit),
    to, 0, data, chainId, 0, 0, // EIP-155：尾部挂 chainId,0,0
  ]);
  const digest = keccak256(unsigned);
  const { r, s, recID } = signDigest(digest, mod(priv, N));
  const v = chainId * 2n + 35n + BigInt(recID);
  const signed = rlpList([
    BigInt(init.nonce), BigInt(init.gasPrice), BigInt(init.gasLimit),
    Buffer.from(to), 0, Buffer.from(data), v,
    trimInt(bigTo32(r)), trimInt(bigTo32(s)),
  ]);
  return "0x" + toHex(signed);
}

/** uint256 → 32B 大端字 / uint256 to 32-byte big-endian word */
function uint256ToWord(v) {
  const buf = Buffer.alloc(32);
  let hex = BigInt(v).toString(16);
  if (hex.length % 2) hex = "0" + hex;
  if (hex.length > 64) throw new Error("uint256 溢出 / overflow");
  Buffer.from(hex, "hex").copy(buf, 32 - hex.length / 2);
  return buf;
}

/** 动态段：32B 长度 + 数据（右补零到 32 字节对齐）/ length + padded payload */
function concatLenAndPad(buf) {
  const lenWord = uint256ToWord(BigInt(buf.length));
  const pad = (32 - (buf.length % 32)) % 32;
  return Buffer.concat([lenWord, Buffer.from(buf), Buffer.alloc(pad)]);
}

/** bytes32 归一化：接受 0x 前缀 / normalize to raw 32 bytes */
function normalizeBytes32(value) {
  const h = strip0x(value);
  if (!/^[0-9a-fA-F]{64}$/.test(h)) throw new Error("bytes32 需要 64 位十六进制");
  return Buffer.from(h, "hex");
}

/** 去掉 0x 前缀 / strip 0x */
function strip0x(v) {
  const s = String(v ?? "");
  return s.startsWith("0x") || s.startsWith("0X") ? s.slice(2) : s;
}

// ---------- 链 API 客户端 ----------
/**
 * 创建链客户端（走典枢主 API，用登录 token 认证）。
 * Chain client: same envelope as the main API; token header auth.
 * @param {object} deps {getBaseURL, getToken, fetchImpl, log}
 */
export function createChainClient({ getBaseURL, getToken, fetchImpl = fetch, log = () => {} }) {
  /** POST 并校验 resultCode==100 */
  async function doPost(path, body, signal) {
    // tokens.read() 是 async：必须 await，否则 header 里塞进整个 Promise。
    // Must await: an un-awaited read() stringifies as "[object Promise]".
    const token = await getToken();
    if (!token) throw new Error("未登录：链操作需要典枢登录态");
    const res = await fetchImpl(getBaseURL() + path, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        token,
        Referer: "app://.", // 网关侧有校验依赖
        // 网关只认 Content-Type/token/Referer 三个头，
        // 不发 Origin（网关校验只认上面三件套）。
      },
      body: JSON.stringify(body),
      signal,
    });
    const raw = await res.text();
    if (!res.ok) throw new Error(`HTTP ${res.status}: ${raw.slice(0, 200)}`);
    let json;
    try { json = JSON.parse(raw); } catch { throw new Error(`解析响应失败: ${raw.slice(0, 120)}`); }
    return { json, raw };
  }

  return {
    /** 初始化 requestOffChainSkey 交易参数 */
    async initOffChainSkey(orderCode, signal) {
      const { json, raw } = await doPost("/chain/transaction/initDataTransaction",
        { functionName: "requestOffChainSkey", orderCode }, signal);
      if (json.resultCode !== 100 || !json.data) throw new Error(`initTx 失败: ${raw.slice(0, 200)}`);
      return json.data;
    },
    /** 广播已签名交易 */
    async sendTransaction(uuid, signedTx, signal) {
      const { json, raw } = await doPost("/chain/transaction/sendDataTransaction",
        { UUID: uuid, signedTransactionTx: signedTx, functionName: "requestOffChainSkey" }, signal);
      if (json.resultCode !== 100 || !json.data) throw new Error(`发送交易失败: ${raw.slice(0, 200)}`);
      log(`chain tx sent: ${json.data.transactionHash || "?"}`);
      return json.data;
    },
    /**
     * 查询任务链上状态：0/1 待处理，2 成功，3 失败。
     * v0.6.0 修正：fail-closed——信封失败必须抛错，不能静默当 0 重发交易
     * （链上状态检查失败即终止）。
     */
    async checkTask(orderCode, signal) {
      const { json, raw } = await doPost("/task/check/task", { orderCode }, signal);
      if (json.resultCode !== 100 || !json.data) throw new Error(`链上状态查询失败: ${raw.slice(0, 200)}`);
      // data 在场但 publishStatus 缺失 → 0（零值默认）。
      return typeof json.data.publishStatus === "number" ? json.data.publishStatus : 0;
    },
  };
}
