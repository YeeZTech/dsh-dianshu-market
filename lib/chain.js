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
  const to = hexToBytes(String(init.contractAddress).replace(/^0x/i, "").padStart(40, "0"));
  if (to.length !== 20) throw new Error("contractAddress 非法 / bad address");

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
