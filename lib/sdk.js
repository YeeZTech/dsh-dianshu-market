/**
 * 数据 API 网关 SDK（Node 版，纯内置模块）。
 * Dianshu data-API gateway SDK (pure Node, no deps).
 *
 * 加密调用全流程：
 *   1. POST /api/privateKey {appCode, apiId} → {apiHash, dianPkey, enclaveHash}
 *   2. 本地生成临时密钥对（可注入固定值以便测试）
 *   3. shuInfo 头：转发临时私钥 + EIP-191 签名（签名数据是原始字节）
 *   4. 参数封装：{api_hash, api_method, api_param|api_body} JSON
 *      → 用本端公钥加密 → hex
 *   5. GET /api/get/{uniqueID}?{paramsHex} / POST /api/post/{uniqueID} {params}
 *   6. 响应 data.encrypted_result → 用本端私钥解密 → UTF-8 字符串
 *
 * Author: zhyyao
 */
import { Buffer } from "node:buffer";
import {
  generatePrivateKey, publicKeyFromPrivate,
  generateForwardSecretKey, signMessage,
  generateEncryptedInput, decryptInput, hexToBytes, toHex,
} from "./crypto.js";

export const DATA_API_BASE = "https://data-api.dianshudata.com";

/**
 * 创建数据 API 客户端。
 * @param {object} opts {appCode, uniqueApiId, fetchImpl?, base?, log?, keypair?}
 *   keypair：{priv, pub} 可注入固定密钥对（测试用）；生产留空自动生成。
 */
export async function createSdkClient({ appCode, uniqueApiId, fetchImpl = fetch, base = DATA_API_BASE, log = () => {}, keypair }) {
  if (!appCode) throw new Error("缺少 appCode（在典枢「我的资料」里查看）");
  if (!uniqueApiId) throw new Error("缺少 uniqueApiId / uniqueID");

  // 1) 本地密钥对（一次会话固定，网关用 dianPkey 转发时会用到）
  const localPriv = keypair?.priv ?? generatePrivateKey();
  const localPub = keypair?.pub ?? publicKeyFromPrivate(localPriv);

  // 2) 取 API 配置
  const res = await fetchImpl(`${base}/api/privateKey`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ appCode, apiId: uniqueApiId }),
  });
  const raw = await res.text();
  let cfg;
  try { cfg = JSON.parse(raw); } catch { throw new Error(`获取 API 配置失败: ${raw.slice(0, 200)}`); }
  const apiHash = cfg?.data?.apiHash;
  const dianPkey = cfg?.data?.dianPkey;
  const enclave = cfg?.data?.enclaveHash;
  if (cfg?.resultCode !== 100 || !apiHash || !dianPkey || !enclave) {
    throw new Error(`获取 API 配置失败: ${raw.slice(0, 200)}`);
  }
  log(`data-api 配置就绪 apiHash=${apiHash.slice(0, 12)}…`);

  /** 生成 shuInfo 认证头（转发临时私钥 + 签名）*/
  function genShuInfo() {
    const { encryptedSkey } = generateForwardSecretKey(dianPkey, localPriv);
    // 签名数据是原始字节：dianPkey || enclaveHash（hex 解码后拼接，非 hex 字符串本身）
    const sigData = Buffer.concat([hexToBytes(dianPkey), hexToBytes(enclave)]);
    const sig = signMessage(localPriv, sigData);
    return JSON.stringify({
      dataHash: dianPkey + enclave,
      dataShuPublicKey: localPub,
      encryptedShuPrivateKey: toHex(encryptedSkey),
      shuKeyForwardSignature: toHex(sig),
      allowedEnclaveHash: enclave,
    });
  }

  /** 参数封装 → hex(JSON) */
  function encryptParams(method, queryParams, bodyParams) {
    const p = { api_hash: apiHash, api_method: method };
    if (queryParams && Object.keys(queryParams).length) p.api_param = queryParams;
    if (bodyParams && Object.keys(bodyParams).length) p.api_body = bodyParams;
    const plain = Buffer.from(JSON.stringify(p), "utf8");
    const enc = generateEncryptedInput(localPub, plain);
    return toHex(Buffer.from(JSON.stringify({ encrypted_param: toHex(enc), shu_pkey: localPub }), "utf8"));
  }

  /** 发请求并解出结果 */
  async function doRequest(method, path, paramsHex, signal) {
    const shuInfo = genShuInfo();
    const opts = {
      method,
      headers: {
        "Content-Type": "application/json",
        appCode,
        credential: localPub,
        shuInfo,
      },
      signal,
    };
    if (method === "POST") opts.body = JSON.stringify({ params: paramsHex });
    const r = await fetchImpl(base + path, opts);
    const text = await r.text();
    let result;
    try { result = JSON.parse(text); } catch { throw new Error(`API 返回异常: ${text.slice(0, 200)}`); }
    if (result.resultCode !== 100 && result.resultCode !== 200) {
      throw new Error(`API 返回异常: ${text.slice(0, 300)}`);
    }
    const encResult = result?.data?.encrypted_result;
    if (encResult) {
      const dec = decryptInput(localPriv, hexToBytes(encResult));
      return dec.toString("utf8");
    }
    return text;
  }

  return {
    /** 暴露给测试/工具：本次会话的本地密钥对（pub 可当 credential 头）*/
    localPub,
    /** 只读方式：GET 调用 */
    get(queryParams, signal) {
      const paramsHex = encryptParams("GET", queryParams, null);
      return doRequest("GET", `/api/get/${uniqueApiId}?${paramsHex}`, paramsHex, signal);
    },
    /** POST 调用 */
    post(bodyParams, signal) {
      const paramsHex = encryptParams("POST", null, bodyParams);
      return doRequest("POST", `/api/post/${uniqueApiId}`, paramsHex, signal);
    },
    // 内部方法暴露给测试
    _internals: { genShuInfo, encryptParams },
  };
}
