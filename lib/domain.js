/**
 * 典枢安全域（Dianshu Domain）服务：查询/创建安全域、KMS 托管域私钥、绑定数据集。
 * Dianshu security-domain services: lookup / create, KMS-wrapped domain key, dataset binding.
 *
 * 这一层解决的是「安全可控交付」特有的一步：数据用**域公钥**加密，域私钥不落本地，
 * 由 KMS（OpenBao Transit）保管，买家按授权解密。普通公开交付（SL_PERMISSIVE）
 * 完全不走这里，所以所有函数都只在 controllable 分支被调用。
 *
 * 三条后端链路（与客户端发布流程一致）：
 *   1) domain-backend   POST /domain/getDianshuDomain、/domain/create   （带 token）
 *   2) dsbox-manager    POST /dsbox-manager/domain/bind                 （不带 token）
 *   3) KMS / OpenBao    /v1/auth/jwt/login → /v1/transit/keys → /v1/transit/encrypt
 *
 * 成功码注意：domain-backend 与 dsbox-manager 用 200，主站 API 用 100 —— 两套不能混。
 *
 * Author: zhyyao
 */
import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";

import { generatePrivateKey, publicKeyFromPrivate } from "./crypto.js";

/** domain-backend / dsbox-manager 的统一成功码（≠ 主站 100） */
export const DOMAIN_RESULT_SUCCESS = 200;
/** 建域时默认的域名称 */
export const DIANSHU_DOMAIN_NAME = "典枢安全域";
/** 建域备注 */
export const DIANSHU_DOMAIN_REMARKS = "典枢安全域，用于安全可控数据加密";
/** KMS JWT 登录角色，客户端的固定值 */
const KMS_ROLE = "casdoor-cli";

/** KMS token 缓存：同一 base+role 复用，避免每个数据集都登录一次 */
const kmsLoginCache = new Map();

/**
 * 去掉末尾斜杠。
 * @param {string} url
 * @returns {string}
 */
function stripSlash(url) {
  return String(url ?? "").replace(/\/+$/, "");
}

/**
 * 拼接 base + path，path 必带前导斜杠。
 * @param {string} base
 * @param {string} path
 * @returns {string}
 */
function joinUrl(base, path) {
  return `${stripSlash(base)}${path.startsWith("/") ? path : `/${path}`}`;
}

/**
 * 校验 base 非空，否则抛出「未配置」错误。
 * @param {string} base
 * @param {string} name 配置项名（报错信息里用）
 * @returns {string}
 */
function requireBase(base, name) {
  const b = stripSlash(base);
  if (!b) {
    throw new Error(
      `未配置 ${name}：安全可控发布需要域服务地址（domainBackendUrl / dsboxManagerUrl / kmsUrl）`,
    );
  }
  return b;
}

/**
 * 解析 domain-backend 的响应信封。
 *
 * @param {object} payload 原始 JSON（{resultCode,resultDesc,data}）
 * @param {string} action 操作名，拼进错误信息
 * @returns {any} data
 */
function assertDomainSuccess(payload, action) {
  if (payload?.resultCode === 401) {
    throw new Error(`${action}：登录态失效（401），请重新登录典枢`);
  }
  if (payload?.resultCode !== DOMAIN_RESULT_SUCCESS) {
    throw new Error(
      `${action} 失败：${payload?.resultDesc || `resultCode=${payload?.resultCode}`}`,
    );
  }
  return payload?.data;
}

/**
 * 造请求头。
 * @param {string} userAgent
 * @param {string} [token]
 * @returns {Record<string,string>}
 */
function domainHeaders(userAgent, token) {
  const headers = {
    "Content-Type": "application/json",
    // 后端按 Referer 判定请求来自客户端而不是浏览器页面
    Referer: "app://.",
    "User-Agent": userAgent,
  };
  if (token) headers.token = token;
  return headers;
}

/**
 * 发一个 JSON POST 并解析成对象。
 *
 * @param {object} p
 * @param {string} p.url 完整地址
 * @param {object} p.body 请求体
 * @param {Record<string,string>} p.headers 请求头
 * @param {AbortSignal} [p.signal]
 * @param {Function} [p.fetchImpl]
 * @returns {Promise<object>} 解析后的 JSON
 */
async function postJson({ url, body, headers, signal, fetchImpl = (...a) => globalThis.fetch(...a) }) {
  const resp = await fetchImpl(url, {
    method: "POST",
    headers,
    body: JSON.stringify(body ?? {}),
    signal,
  });
  const raw = await resp.text();
  if (!resp.ok) {
    throw new Error(`HTTP ${resp.status} ${url}：${raw.slice(0, 200)}`);
  }
  try {
    return JSON.parse(raw);
  } catch {
    throw new Error(`响应不是合法 JSON：${url}`);
  }
}

/**
 * 创建安全域服务集合。所有地址通过 getter 传入，便于运行期改配置。
 *
 * @param {object} opts
 * @param {() => string} opts.getDomainBackendUrl 域名服务地址，如 https://dsbox.dianshudata.com/api
 * @param {() => string} opts.getDsboxManagerUrl  dsbox-manager 地址，如 https://dsbox-manager.dianshudata.com/api
 * @param {() => string} opts.getKmsUrl           KMS/OpenBao 地址，如 https://kms.dianshudata.com
 * @param {() => Promise<string>|string} opts.getToken 典枢登录 token
 * @param {string} [opts.userAgent]
 * @param {Function} [opts.fetchImpl]
 * @param {(msg:string)=>void} [opts.log]
 * @returns {object} 域服务集合
 */
export function createDomainServices(opts) {
  const {
    getDomainBackendUrl,
    getDsboxManagerUrl,
    getKmsUrl,
    getToken,
    userAgent = "DianshuClient/1.0.0",
    fetchImpl = (...a) => globalThis.fetch(...a),
    log = () => {},
  } = opts;

  /**
   * 查当前用户是否已有安全域。
   * @param {AbortSignal} [signal]
   * @returns {Promise<{domainCode:string,domainPubKey:string,domainName?:string}|null>}
   */
  async function getDianshuDomain(signal) {
    const base = requireBase(getDomainBackendUrl?.(), "domainBackendUrl");
    const token = await getToken();
    if (!token) throw new Error("未登录：查询安全域需要典枢登录态");
    const payload = await postJson({
      url: joinUrl(base, "/domain/getDianshuDomain"),
      body: {},
      headers: domainHeaders(userAgent, token),
      signal,
      fetchImpl,
    });
    const data = assertDomainSuccess(payload, "getDianshuDomain");
    if (!data?.domainCode) return null;
    return {
      domainCode: String(data.domainCode),
      domainPubKey: String(data.domainPubKey ?? ""),
      domainName: data.domainName,
    };
  }

  /**
   * 新建安全域。
   *
   * @param {object} params
   * @param {string} params.domainPubKey 域公钥（未压缩 65 字节 hex，04 开头）
   * @param {string} params.domainPriKey 域私钥的 KMS 密文（Transit ciphertext，明文私钥绝不外传）
   * @param {AbortSignal} [signal]
   * @returns {Promise<{domainCode:string}>}
   */
  async function createDomain({ domainPubKey, domainPriKey }, signal) {
    const base = requireBase(getDomainBackendUrl?.(), "domainBackendUrl");
    const token = await getToken();
    if (!token) throw new Error("未登录：创建安全域需要典枢登录态");
    const payload = await postJson({
      url: joinUrl(base, "/domain/create"),
      body: {
        domainName: DIANSHU_DOMAIN_NAME,
        domainPubKey,
        domainPriKey,
        remarks: DIANSHU_DOMAIN_REMARKS,
        payType: 0,
        // 2 = 典枢安全域（客户端固定值）
        domainType: 2,
        visibleNames: [],
      },
      headers: domainHeaders(userAgent, token),
      signal,
      fetchImpl,
    });
    const data = assertDomainSuccess(payload, "createDomain");
    if (!data?.domainCode) throw new Error("createDomain 没有返回 domainCode");
    return { domainCode: String(data.domainCode) };
  }

  /**
   * 用 KMS Transit 加密域私钥：明文只在本进程内存里存在，发出去的是密文。
   *
   * 步骤（与客户端一致）：
   *   1) /v1/auth/jwt/login            JWT 换 Vault token + entity_id
   *   2) GET /v1/transit/keys/user-<id> 不存在则 POST 创建
   *   3) POST /v1/transit/encrypt/user-<id> { plaintext: base64(私钥 hex) }
   *
   * @param {string} privateKeyHex 域私钥 hex（64 字符）
   * @param {AbortSignal} [signal]
   * @returns {Promise<string>} ciphertext（形如 vault:v1:...）
   */
  async function encryptDomainPrivateKey(privateKeyHex, signal) {
    const base = requireBase(getKmsUrl?.(), "kmsUrl");
    const jwt = await getToken();
    if (!jwt) throw new Error("未登录：KMS 加密需要典枢登录态");

    // 1) 登录（缓存到 token 过期前 60 秒）
    // 缓存键必须带上登录身份：换账号后如果复用上一个账号的 Vault token/entity_id，
    // 新账号的域私钥会被包在别人的 Transit key 下，之后自己永远解不开。
    const jwtTag = createHash("sha256").update(jwt, "utf8").digest("hex").slice(0, 16);
    const cacheKey = `${base}|${KMS_ROLE}|${jwtTag}`;
    let cached = kmsLoginCache.get(cacheKey);
    if (!cached || cached.expiresAt <= Date.now() + 60_000) {
      const payload = await postJson({
        url: joinUrl(base, "/v1/auth/jwt/login"),
        body: { role: KMS_ROLE, jwt },
        headers: { "Content-Type": "application/json" },
        signal,
        fetchImpl,
      });
      const clientToken = payload?.auth?.client_token;
      const entityId = payload?.auth?.entity_id ?? "";
      if (!clientToken) throw new Error("KMS 登录失败：响应里没有 client_token");
      if (!entityId) {
        throw new Error("KMS 登录失败：响应里没有 entity_id，无法使用 Transit");
      }
      cached = {
        clientToken,
        entityId,
        expiresAt: Date.now() + (Number(payload?.auth?.lease_duration ?? 3600) * 1000),
      };
      kmsLoginCache.set(cacheKey, cached);
    }

    const keyPath = `/v1/transit/keys/user-${encodeURIComponent(cached.entityId)}`;
    const authHeaders = {
      "X-Vault-Token": cached.clientToken,
      "Content-Type": "application/json",
    };

    // 2) 确保 Transit key 存在（404 说明这个用户还没建过）
    const probe = await fetchImpl(joinUrl(base, keyPath), {
      method: "GET",
      headers: { "X-Vault-Token": cached.clientToken },
      signal,
    });
    if (probe.status === 404) {
      const created = await fetchImpl(joinUrl(base, keyPath), {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({}),
        signal,
      });
      if (!created.ok) throw new Error(`创建 Transit key 失败：HTTP ${created.status}`);
      log("已在 KMS 上创建用户 Transit key");
    } else if (!probe.ok) {
      throw new Error(`查询 Transit key 失败：HTTP ${probe.status}`);
    }

    // 3) 加密：明文是「私钥 hex 字符串」，按 utf8 转 base64 再发
    const payload = await postJson({
      url: joinUrl(base, `/v1/transit/encrypt/user-${encodeURIComponent(cached.entityId)}`),
      // 注意：这里直接用自己的 base64，不能走 postJson 的 JSON.stringify(body) 之外包装
      body: { plaintext: Buffer.from(privateKeyHex, "utf8").toString("base64") },
      headers: authHeaders,
      signal,
      fetchImpl,
    });
    const ciphertext = payload?.data?.ciphertext;
    if (!ciphertext) throw new Error("Transit 加密失败：响应里没有 ciphertext");
    return String(ciphertext);
  }

  /**
   * 把数据集绑定到安全域（dsbox-manager，注意**不带 token**）。
   *
   * @param {object} params
   * @param {string} params.datasetCode
   * @param {string} params.domainCode
   * @param {string} params.domainPubKey
   * @param {string} [params.domainPriKey] 仅「本次新建的域」才需要，且必须是 KMS 密文
   * @param {AbortSignal} [signal]
   * @returns {Promise<true>}
   */
  async function bindDomainToDataset(params, signal) {
    const base = requireBase(getDsboxManagerUrl?.(), "dsboxManagerUrl");
    const body = {
      datasetCode: String(params.datasetCode),
      domainCode: String(params.domainCode),
      domainPubKey: String(params.domainPubKey),
    };
    if (params.domainPriKey) body.domainPriKey = String(params.domainPriKey);

    const payload = await postJson({
      url: joinUrl(base, "/dsbox-manager/domain/bind"),
      body,
      headers: domainHeaders(userAgent),
      signal,
      fetchImpl,
    });
    const data = assertDomainSuccess(payload, "bindDomainToDataset");
    if (data !== true) {
      throw new Error(
        `绑定安全域失败：${payload?.resultDesc || JSON.stringify(payload).slice(0, 200)}`,
      );
    }
    return true;
  }

  return { getDianshuDomain, createDomain, encryptDomainPrivateKey, bindDomainToDataset };
}

/**
 * 准备安全域：有就复用，没有就新建（新建时私钥先过 KMS 再落服务端）。
 *
 * 新建域的私钥明文只在这里待一会儿——createDomain 成功后立刻只保留密文，
 * 内存里的明文变量随作用域结束，不再出现在任何日志或返回值里。
 *
 * @param {object} p
 * @param {object} p.services createDomainServices 的产物
 * @param {(msg:string)=>void} [p.log]
 * @param {AbortSignal} [p.signal]
 * @returns {Promise<{domainCode:string, domainPubKey:string, domainPriKeyCipher:string|null, isNewlyCreated:boolean}>}
 */
export async function prepareDianshuDomain({ services, log = () => {}, signal }) {
  const existing = await services.getDianshuDomain(signal);
  if (existing?.domainCode && existing.domainPubKey) {
    log(`复用已有安全域：${existing.domainCode}`);
    return {
      domainCode: existing.domainCode,
      domainPubKey: existing.domainPubKey,
      domainPriKeyCipher: null,
      isNewlyCreated: false,
    };
  }

  // 生成 secp256k1 密钥对：公钥是 04 开头的未压缩格式（与客户端一致）
  const privateKey = generatePrivateKey();
  const publicKey = publicKeyFromPrivate(privateKey);
  const domainPriKeyCipher = await services.encryptDomainPrivateKey(privateKey, signal);
  const { domainCode } = await services.createDomain(
    { domainPubKey: publicKey, domainPriKey: domainPriKeyCipher },
    signal,
  );
  log(`已创建安全域：${domainCode}`);
  // 刻意不返回私钥明文：绑定与后续步骤只需要密文
  return {
    domainCode,
    domainPubKey: publicKey,
    domainPriKeyCipher,
    isNewlyCreated: true,
  };
}
