/**
 * 发布上线用的审计参数（auditParam / estimateAlgorithmList）。
 * Audit param builder for dataset publishing.
 *
 * 服务端在「安全可控」模式下要靠这几个字段判断「这份加密数据是给谁算的」：
 *   - dataHash                 明文的滚动哈希（封包时算出来的，见 seal.js）
 *   - dataShuPublicKey         用户自己的公钥
 *   - encryptedShuPrivateKey   把用户私钥用「典公钥」再包一层（0x01 转发包）
 *   - shuKeyForwardSignature   用户私钥对 (典公钥 || 算法哈希) 的 EIP-191 签名
 *   - allowedEnclaveHash       允许在哪个算法（enclave）里解开
 *
 * 一句话：证明「这份数据是我加密的，且只允许在那个算法环境里解」。
 *
 * Author: zhyyao
 */
import { Buffer } from "node:buffer";
import { generateForwardSecretKey, hexToBytes, signMessage, toHex } from "./crypto.js";

/**
 * 生成审计参数。
 *
 * 与站点发布逻辑逐字段对齐：
 *   sig    = signMessage(用户私钥, 典公钥 || 算法哈希)
 *   secret = forwardKey(典公钥, 用户私钥)   // 0x01 前缀的转发密钥包
 *
 * @param {object} opts
 * @param {string} opts.dataHash 明文滚动哈希（64 hex）
 * @param {string} opts.publicKey 用户公钥（128 hex）
 * @param {string} opts.privateKey 用户私钥（64 hex）
 * @param {string} opts.pkey 典公钥（128 hex，托管算法列表里第一条）
 * @param {string} opts.algorithmHash 算法哈希（64 hex，/algorithm/QueryAssessmentAlgorithm 返回）
 * @returns {{dataHash:string,dataShuPublicKey:string,encryptedShuPrivateKey:string,
 *   shuKeyForwardSignature:string,allowedEnclaveHash:string}}
 */
export function buildAuditParam(opts) {
  const { dataHash, publicKey, privateKey, pkey, algorithmHash } = opts;
  assertHex("dataHash", dataHash, 64);
  assertHex("publicKey", publicKey, 128);
  assertHex("privateKey", privateKey, 64);
  assertHex("pkey", pkey, 128);
  assertHex("algorithmHash", algorithmHash, 64);

  // 1) 对 (典公钥 || 算法哈希) 签名：锁死「只允许这个算法环境解开」
  const msg = Buffer.concat([hexToBytes(pkey), hexToBytes(algorithmHash)]);
  const sig = signMessage(privateKey, msg); // 65B [r|s|v]

  // 2) 把用户私钥用典公钥再包一层（0x01 转发包），服务端拿到后才能转交给 enclave
  const secret = generateForwardSecretKey(pkey, privateKey);

  return {
    dataHash,
    dataShuPublicKey: publicKey.toLowerCase(),
    encryptedShuPrivateKey: toHex(secret.encryptedSkey),
    shuKeyForwardSignature: toHex(sig),
    allowedEnclaveHash: algorithmHash.toLowerCase(),
  };
}

/**
 * 可选的数据质量评估算法列表（estimateAlgorithmList）。
 *
 * 站点允许发布时勾选多个评估算法，每个算法都要单独出一份审计参数；
 * 上传时以字符串形式随请求发出去（服务端自己 JSON.parse）。
 *
 * @param {object} deps
 * @param {{id:number,hash:string}[]} deps.algorithms 算法列表（来自选算法接口）
 * @param {string} deps.dataHash 明文滚动哈希
 * @param {string} deps.publicKey 用户公钥
 * @param {string} deps.privateKey 用户私钥
 * @param {string} deps.pkey 典公钥
 * @returns {{algorithmId:number,auditParam:string,forwardSig:string}[]}
 */
export function buildEstimateAlgorithmList(deps) {
  const { algorithms, dataHash, publicKey, privateKey, pkey } = deps;
  return (algorithms ?? []).map((item) => {
    const audit = buildAuditParam({ dataHash, publicKey, privateKey, pkey, algorithmHash: item.hash });
    return {
      algorithmId: item.id,
      auditParam: JSON.stringify(audit),
      forwardSig: audit.shuKeyForwardSignature,
    };
  });
}

/** 校验定长十六进制字符串 / assert fixed-length hex */
function assertHex(name, value, len) {
  if (typeof value !== "string" || !new RegExp(`^[0-9a-fA-F]{${len}}$`).test(value)) {
    throw new Error(`${name} 格式异常：需要 ${len} 位十六进制`);
  }
}
