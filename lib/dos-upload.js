/**
 * DOS 对象存储上传（自实现，不依赖厂商 SDK）。
 * DOS object-storage upload without vendor SDK.
 *
 * 为什么手写：插件侧只装了 axios，没有 @yeez-tech/dos-sdk，也不允许为此加依赖。
 * 上传协议只有三件事：
 *   1) getUploadEndpoint  向 DOS 要上传通道（返回 tus 协议 + uploadUrl）
 *   2) TUS 协议按 2MiB 分块 PUT 文件内容（可断点续传：HEAD 读已传字节数）
 *   3) finishUploadObject 收敛成逻辑地址 dos://...，发布接口要的就是这个 URI
 *
 * objectId 契约：dianshu/{userNo}/{timestampMs}/{fileName}
 *  —— 服务端按这个路径规则做归属校验，业务段固定 dianshu。
 *
 * Author: zhyyao
 */
import { Buffer } from "node:buffer";
import { createHash, createHmac } from "node:crypto";
import fs from "node:fs";

import { md5File } from "./publish-api.js";

/** 单块上传大小：2 MiB（与官方客户端一致，太大会被网关掐） */
export const TUS_CHUNK_SIZE = 2 * 1024 * 1024;
/** TUS 协议版本头 */
const TUS_VERSION = "1.0.0";
/** DOS REST 路径前缀 */
const DOS_API_PREFIX = "/dos/api";
/** objectId 里的业务段，固定值 */
export const DOS_BUSINESS_SEGMENT = "dianshu";

/**
 * 清理 objectId 片段：斜杠、反斜杠、控制字符都不能出现，否则会被服务端当成路径注入。
 * @param {string} raw
 * @returns {string}
 */
export function sanitizeObjectIdSegment(raw) {
  const s = String(raw ?? "")
    .trim()
    .replace(/[/\\]+/g, "_")
    .replace(/[\u0000-\u001f]+/g, "");
  return s || "unknown";
}

/**
 * 生成 objectId。
 * @param {object} opts
 * @param {string} opts.userNo 用户编号
 * @param {string} opts.filePathOrName 本地文件名（或路径，只取 basename）
 * @param {number} [opts.timestampMs] 时间戳，默认当前时间
 * @returns {string} 形如 dianshu/10001/1733558400000/foo.zip.sealed
 */
export function buildObjectId(opts) {
  const userNo = sanitizeObjectIdSegment(opts.userNo);
  const ts = opts.timestampMs ?? Date.now();
  const base = String(opts.filePathOrName ?? "file").split(/[/\\]/).pop() || "file";
  const name = sanitizeObjectIdSegment(base);
  return `${DOS_BUSINESS_SEGMENT}/${userNo}/${ts}/${name}`;
}

/**
 * 创建 DOS 上传客户端。
 *
 * @param {object} opts
 * @param {() => string} opts.getBaseUrl DOS 服务地址，如 https://dos.dianshudata.com
 * @param {() => Promise<string>|string} opts.getToken 登录 token（与主站同一个）
 * @param {Function} [opts.fetchImpl] 注入 fetch
 * @param {(msg:string)=>void} [opts.log] 日志
 * @param {Partial<Record<string,string>>} [opts.endpoints] 覆盖默认 REST 路径（后端改路由时用）
 * @returns {{putObject: Function, cancel: Function}}
 */
export function createDosUploader(opts) {
  const {
    getBaseUrl,
    getToken,
    fetchImpl = (...a) => globalThis.fetch(...a),
    log = () => {},
    endpoints = {},
  } = opts;

  const paths = {
    getUploadEndpoint: `${DOS_API_PREFIX}/getUploadEndpoint`,
    startUploadObject: `${DOS_API_PREFIX}/startUploadObject`,
    finishUploadObject: `${DOS_API_PREFIX}/finishUploadObject`,
    ...endpoints,
  };

  /**
   * 发一个 DOS JSON 请求。
   * @param {string} path
   * @param {object} body
   * @param {AbortSignal} [signal]
   * @returns {Promise<any>} 信封里的 data
   */
  async function call(path, body, signal) {
    const token = await (typeof getToken === "function" ? getToken() : "");
    if (!token) throw new Error("未登录：上传需要典枢登录态");
    const url = String(getBaseUrl()).replace(/\/$/, "") + path;
    const resp = await fetchImpl(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        token,
        // DOS 侧按客户端标识判定来源，沿用官方客户端的 Referer
        Referer: "app://.",
        Accept: "application/json",
      },
      body: JSON.stringify(body ?? {}),
      signal,
    });
    const raw = await resp.text();
    if (resp.status !== 200) throw new Error(`DOS ${path} HTTP ${resp.status}: ${raw.slice(0, 200)}`);
    let json;
    try {
      json = JSON.parse(raw);
    } catch {
      throw new Error(`DOS ${path} 响应不是合法 JSON`);
    }
    // DOS 成功码与主站不同：200 / 100 都出现过，两者都放行
    if (json?.resultCode !== undefined && ![100, 200].includes(json.resultCode)) {
      throw new Error(`DOS ${path} 失败：${json?.resultDesc || json?.message || "未知错误"}`);
    }
    return json?.data ?? json;
  }

  /**
   * 上传一个本地文件到 DOS。
   *
   * @param {object} params
   * @param {string} params.objectId 逻辑对象 id（见 buildObjectId）
   * @param {string} params.filePath 本地文件绝对路径
   * @param {string} [params.businessCode] 业务编码，默认 dianshu
   * @param {"COS"|"TUS"} [params.storagePreference] 指定通道；默认交给服务端决定
   * @param {string} [params.contentHash] 预计算的文件 MD5，省略则现场算
   * @param {(p:{percent:number,uploaded:number,total:number})=>void} [params.onProgress] 进度（0..1）
   * @param {AbortSignal} [params.signal]
   * @returns {Promise<{objectId:string,objectUrl:string,size:number,hash:string,protocol:string}>}
   */
  async function putObject(params) {
    const {
      objectId,
      filePath,
      businessCode = DOS_BUSINESS_SEGMENT,
      storagePreference,
      contentHash,
      onProgress = () => {},
      signal,
    } = params;
    if (!objectId) throw new Error("objectId 不能为空");
    const stat = fs.statSync(filePath);
    const total = stat.size;
    if (!total) throw new Error("待上传文件为空 / empty file");

    // 1) 要上传通道：协议可能是 cos（分块直传）也可能是 tus（可续传）
    const endpoint = await call(
      paths.getUploadEndpoint,
      { objectId, businessCode, ...(storagePreference ? { storagePreference } : {}) },
      signal,
    );
    const protocol = String(endpoint?.protocol ?? "cos").toLowerCase();
    const parameter = endpoint?.parameter ?? {};

    // 2) 登记对象（部分环境由 finish 兜底创建，失败不致命但记日志）
    try {
      await call(paths.startUploadObject, { objectId, businessCode }, signal);
    } catch (err) {
      log(`[dos] startUploadObject 忽略错误：${err?.message ?? err}`);
    }

    // 3) 按协议上传
    log(`[dos] 开始上传 ${objectId}（${(total / 1024 / 1024).toFixed(1)} MiB，${protocol}）`);
    if (protocol === "cos") {
      await cosUpload({ endpoint, filePath, total, objectId, onProgress, signal, getToken, fetchImpl, log });
    } else if (protocol === "tus") {
      await tusUpload({
        uploadUrl: parameter.uploadUrl,
        headers: parameter.headers,
        filePath,
        total,
        objectId,
        onProgress,
        signal,
        fetchImpl,
      });
    } else {
      throw new Error(`不支持的 DOS 上传协议：${protocol}`);
    }

    // 4) 收敛成逻辑地址：必须报真实长度与 MD5，服务端会拿它做完整性校验
    const hash = contentHash || (await md5File(filePath));
    const done = await call(
      paths.finishUploadObject,
      { objectId, businessCode, contentLength: total, contentHash: hash },
      signal,
    );
    const objectUrl = done?.objectUrl ?? done?.url;
    if (!objectUrl) throw new Error("DOS finishUploadObject 未返回 objectUrl");
    log(`[dos] 上传完成 ${objectId} → ${objectUrl}`);
    return { objectId, objectUrl, size: total, hash, protocol };
  }

  /**
   * 取消/清理一个未完成的对象。
   * @param {string} objectId
   * @param {AbortSignal} [signal]
   */
  async function cancel(objectId, signal) {
    // 没有专用删除接口时，这里只做本地日志：残留对象由 DOS 侧 TTL 清理
    log(`[dos] 取消上传 ${objectId}（远端残留由服务端 TTL 回收）`);
    void signal;
  }

  return { putObject, cancel };
}

/**
 * TUS 1.0.0 上传实现。
 *
 * 流程：
 *   HEAD  上传地址 → 读 upload-offset 判断是否可续传
 *   POST  创建上传会话，返回 Location（真正的目标地址）
 *   PATCH 从 offset 起逐块推 Content-Type application/offset-octet-stream
 *
 * @param {object} p
 * @param {string} p.uploadUrl 服务端给的初始地址
 * @param {string} p.filePath 本地文件
 * @param {number} p.total 总字节数
 * @param {string} p.objectId 仅用于日志
 * @param {Function} p.onProgress
 * @param {AbortSignal} [p.signal]
 * @param {Function} [p.fetchImpl] 注入 fetch（TUS 的三条请求都走它）
 * @returns {Promise<string>} 最终 Location
 */
async function tusUpload({ uploadUrl, headers = {}, filePath, total, objectId, onProgress, signal, fetchImpl = fetch }) {
  if (!uploadUrl) throw new Error("DOS getUploadEndpoint 未返回 uploadUrl（tus）");
  const extra = headers && typeof headers === "object" ? { ...headers } : {};
  // 已传字节数（HEAD 探测）
  let offset = 0;
  let location = uploadUrl;
  try {
    const head = await fetchImpl(uploadUrl, {
      method: "HEAD",
      headers: { ...extra, "Tus-Resumable": TUS_VERSION },
      signal,
    });
    const off = head.headers.get("upload-offset");
    if (head.ok && off != null && Number(off) > 0 && Number(off) < total) {
      offset = Number(off);
      location = head.headers.get("location") || uploadUrl;
    }
  } catch {
    offset = 0; // 探测失败就当新上传
  }

  if (offset === 0) {
    // 创建会话
    const createResp = await fetchImpl(uploadUrl, {
      method: "POST",
      headers: {
        ...extra,
        "Tus-Resumable": TUS_VERSION,
        "Upload-Length": String(total),
        "Upload-Metadata": `objectId ${Buffer.from(objectId, "utf8").toString("base64")}`,
      },
      signal,
    });
    if (![200, 201].includes(createResp.status)) {
      throw new Error(`TUS 创建上传失败：HTTP ${createResp.status}`);
    }
    const loc = createResp.headers.get("location");
    if (loc) location = new URL(loc, uploadUrl).toString();
  }
  // 续传分支不要再把 location 覆盖回初始地址：HEAD 返回的 Location 才是会话地址，
  // 拿初始地址 PATCH 会 404/405（原来的写法把断点续传废掉了）。

  const fd = fs.openSync(filePath, "r");
  try {
    while (offset < total) {
      if (signal?.aborted) throw new Error("上传已取消 / aborted");
      const len = Math.min(TUS_CHUNK_SIZE, total - offset);
      const buf = Buffer.allocUnsafe(len);
      fs.readSync(fd, buf, 0, len, offset);

      const patchResp = await fetchImpl(location, {
        method: "PATCH",
        headers: {
          ...extra,
          "Tus-Resumable": TUS_VERSION,
          "Upload-Offset": String(offset),
          "Content-Type": "application/offset-octet-stream",
          "Content-Length": String(len),
        },
        body: buf,
        signal,
      });
      if (!patchResp.ok && patchResp.status !== 204) {
        throw new Error(`TUS 分块上传失败：HTTP ${patchResp.status}`);
      }
      const next = patchResp.headers.get("upload-offset");
      if (next != null) {
        const n = Number(next);
        if (!Number.isFinite(n) || n <= offset) throw new Error("TUS 返回的 offset 没有前进，终止");
        offset = n;
      } else {
        offset += len;
      }
      onProgress({ percent: Math.min(1, offset / total), uploaded: offset, total });
    }
  } finally {
    fs.closeSync(fd);
  }
  onProgress({ percent: 1, uploaded: total, total });
  return location;
}

// ---------------------------------------------------------------------------
// COS 直传（腾讯云对象存储私有协议）
// ---------------------------------------------------------------------------

/** COS 单次分片大小：5 MiB（SDK 默认值，小于它走单次 PUT） */
export const COS_SLICE_SIZE = 5 * 1024 * 1024;

/**
 * COS 要求的 URL 编码（比 encodeURIComponent 更严格一点）。
 * @param {string} s
 * @returns {string}
 */
function cosEncode(s) {
  return encodeURIComponent(String(s))
    .replace(/!/g, "%21")
    .replace(/'/g, "%27")
    .replace(/\(/g, "%28")
    .replace(/\)/g, "%29")
    .replace(/\*/g, "%2A");
}

/**
 * 生成 COS 请求签名（q-sign-algorithm=sha1）。
 *
 * 这套签名是 COS 的私有格式，步骤固定：
 *   signKey      = HMAC-SHA1(SecretKey, keyTime)
 *   formatString = method\n/path\nquery串\nheader串\n
 *   stringToSign = "sha1"\nkeyTime\nSHA1(formatString)\n
 *   signature    = HMAC-SHA1(signKey, stringToSign)
 *
 * @param {object} p
 * @param {string} p.secretId
 * @param {string} p.secretKey
 * @param {string} [p.sessionToken] 临时密钥必带
 * @param {string} p.method GET/PUT/POST/DELETE
 * @param {string} p.key COS 对象路径（不含前导 /）
 * @param {string} p.bucket
 * @param {string} p.region
 * @param {Record<string,string>} [p.query] 参与签名的 query
 * @param {number} [p.expires] 签名有效期秒数
 * @param {string} [p.keyTime] 覆盖 keyTime（"start;end" 秒），测试或复用签名时用
 * @returns {string} Authorization 头的值
 */
export function cosAuthorization(p) {
  const { secretId, secretKey, sessionToken, method, key, bucket, region } = p;
  const query = p.query ?? {};
  const expires = p.expires ?? 900;
  const now = Math.floor(Date.now() / 1000) - 1;
  const keyTime = p.keyTime ?? `${now};${now + expires}`;

  // Host 必须进签名，否则服务端算出来的 header 串对不上
  const headers = { host: `${bucket}.cos.${region}.myqcloud.com` };
  if (sessionToken) headers["x-cos-security-token"] = sessionToken;

  // COS 的规范：header 与 query 的名字一律按**小写**参与签名（partNumber → partnumber），
  // 但实际请求的 URL 仍用原大小写。SDK 就是这么做的，照抄。
  const lowerQuery = {};
  for (const [k, v] of Object.entries(query)) lowerQuery[k.toLowerCase()] = v;

  const sortedHeaders = Object.keys(headers).sort();
  const sortedQuery = Object.keys(lowerQuery).sort();
  const headerStr = sortedHeaders.map((k) => `${cosEncode(k)}=${headers[k]}`).join("&");
  const queryStr = sortedQuery.map((k) => `${cosEncode(k)}=${cosEncode(lowerQuery[k] ?? "")}`).join("&");

  const formatString = [method.toLowerCase(), `/${key}`, queryStr, headerStr, ""].join("\n");
  const stringToSign = ["sha1", keyTime, createHash("sha1").update(formatString, "utf8").digest("hex"), ""].join("\n");
  const signKey = createHmac("sha1", secretKey).update(keyTime).digest("hex");
  const signature = createHmac("sha1", signKey).update(stringToSign).digest("hex");

  return [
    "q-sign-algorithm=sha1",
    `q-ak=${secretId}`,
    `q-sign-time=${keyTime}`,
    `q-key-time=${keyTime}`,
    `q-header-list=${sortedHeaders.join(";")}`,
    `q-url-param-list=${sortedQuery.join(";")}`,
    `q-signature=${signature}`,
  ].join("&");
}

/**
 * 取一份临时密钥。COS 的 secretId/secretKey 是短期的，每次上传单独换。
 *
 * @param {object} p
 * @param {string} p.url dynamicData.url
 * @param {string} p.cosKey
 * @param {AbortSignal} [p.signal]
 * @param {Function} [p.fetchImpl]
 * @returns {Promise<{secretId:string,secretKey:string,sessionToken?:string,bucket:string,region:string,cosKey:string}>}
 */
async function fetchCosCredential({ url, cosKey, token, signal, fetchImpl }) {
  // 这个接口同样要登录态：不带 token 时服务端回 HTTP 200 + resultCode 401 + data:null，
  // 只判 HTTP 状态码会把「没登录」误报成「临时密钥缺字段」，非常难查。
  const headers = { "Content-Type": "application/json", Accept: "application/json" };
  if (token) headers.token = token;
  const resp = await fetchImpl(url, {
    method: "POST",
    headers,
    body: JSON.stringify({ cosKey }),
    signal,
  });
  const raw = await resp.text();
  if (!resp.ok) throw new Error(`取 COS 临时密钥失败：HTTP ${resp.status} ${raw.slice(0, 200)}`);
  let json;
  try {
    json = JSON.parse(raw);
  } catch {
    throw new Error("取 COS 临时密钥的响应不是合法 JSON");
  }
  // 先看信封再看字段：失败原因（token 无效 / cosKey 不合法）比「缺少字段」有用得多
  if (json?.resultCode !== undefined && ![100, 200].includes(json.resultCode)) {
    throw new Error(`取 COS 临时密钥失败：${json?.resultDesc || json?.message || `resultCode=${json.resultCode}`}`);
  }
  const data = json?.data ?? json;
  if (!data?.secretId || !data?.secretKey) throw new Error("COS 临时密钥缺少 secretId/secretKey");
  return {
    secretId: String(data.secretId),
    secretKey: String(data.secretKey),
    sessionToken: data.sessionToken ? String(data.sessionToken) : undefined,
    bucket: String(data.bucket ?? ""),
    region: String(data.region ?? ""),
    cosKey: String(data.cosKey ?? cosKey),
  };
}

/**
 * 从 XML 里抠一个标签内容（COS 的响应就是那种小 XML）。
 * @param {string} xml
 * @param {string} tag
 * @returns {string}
 */
function xmlTag(xml, tag) {
  const m = new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`).exec(xml);
  return m ? m[1] : "";
}

/**
 * COS 大文件分块上传：init → 逐片 PUT → complete。
 *
 * @param {object} p
 * @param {object} p.credential
 * @param {Record<string,string>} p.headers 公共请求头（含 Authorization）
 * @param {string} p.filePath
 * @param {number} p.total
 * @param {Function} p.onProgress
 * @param {AbortSignal} [p.signal]
 * @param {Function} p.fetchImpl
 * @param {Function} p.log
 * @returns {Promise<string>} 最终 ETag
 */
async function cosMultipartUpload({ credential, headers, filePath, total, onProgress, signal, fetchImpl, log }) {
  const { bucket, region, cosKey } = credential;
  const host = `${bucket}.cos.${region}.myqcloud.com`;
  const urlPath = String(cosKey).split("/").map(encodeURIComponent).join("/");
  const base = `https://${host}/${urlPath}`;

  const initResp = await fetchImpl(`${base}?uploads`, {
    method: "POST",
    headers: { ...headers, "Content-Length": "0" },
    signal,
  });
  const initXml = await initResp.text();
  if (!initResp.ok) throw new Error(`COS 初始化分块上传失败：HTTP ${initResp.status} ${initXml.slice(0, 200)}`);
  const uploadId = xmlTag(initXml, "UploadId");
  if (!uploadId) throw new Error("COS 初始化分块上传没有返回 UploadId");

  const parts = [];
  const fd = fs.openSync(filePath, "r");
  let offset = 0;
  try {
    let partNumber = 1;
    while (offset < total) {
      if (signal?.aborted) throw new Error("上传已取消 / aborted");
      const len = Math.min(COS_SLICE_SIZE, total - offset);
      const buf = Buffer.allocUnsafe(len);
      fs.readSync(fd, buf, 0, len, offset);

      // 分片的 query 也要进签名
      const partAuth = cosAuthorization({
        secretId: credential.secretId,
        secretKey: credential.secretKey,
        sessionToken: credential.sessionToken,
        method: "PUT",
        key: cosKey,
        bucket,
        region,
        query: { partNumber: String(partNumber), uploadId },
      });
      const putResp = await fetchImpl(`${base}?partNumber=${partNumber}&uploadId=${encodeURIComponent(uploadId)}`, {
        method: "PUT",
        headers: { ...headers, Authorization: partAuth, "Content-Length": String(len) },
        body: buf,
        signal,
      });
      if (!putResp.ok) {
        throw new Error(`COS 上传分片 ${partNumber} 失败：HTTP ${putResp.status}`);
      }
      const etag = putResp.headers.get("etag") || putResp.headers.get("ETag") || "";
      parts.push({ partNumber, etag: etag.replace(/"/g, "") });
      offset += len;
      partNumber += 1;
      onProgress({ percent: Math.min(1, offset / total), uploaded: offset, total });
      log(`[cos] 分片 ${partNumber - 1} 完成 ${(offset / 1024 / 1024).toFixed(1)} MiB`);
    }
  } finally {
    fs.closeSync(fd);
  }

  const completeBody =
    "<CompleteMultipartUpload>" +
    parts
      .sort((a, b) => a.partNumber - b.partNumber)
      .map((x) => `<Part><PartNumber>${x.partNumber}</PartNumber><ETag>"${x.etag}"</ETag></Part>`)
      .join("") +
    "</CompleteMultipartUpload>";
  const completeAuth = cosAuthorization({
    secretId: credential.secretId,
    secretKey: credential.secretKey,
    sessionToken: credential.sessionToken,
    method: "POST",
    key: cosKey,
    bucket,
    region,
    query: { uploadId },
  });
  // complete 的签名里 query 必须含 uploadId；body 参与校验但不参与签名
  const completeResp = await fetchImpl(`${base}?uploadId=${encodeURIComponent(uploadId)}`, {
    method: "POST",
    headers: { ...headers, Authorization: completeAuth, "Content-Type": "application/xml" },
    body: completeBody,
    signal,
  });
  const completeXml = await completeResp.text();
  if (!completeResp.ok) {
    throw new Error(`COS 合并分片失败：HTTP ${completeResp.status} ${completeXml.slice(0, 200)}`);
  }
  return xmlTag(completeXml, "ETag");
}

/**
 * 走 COS 协议上传一个文件（小文件单 PUT，大文件分块）。
 *
 * @param {object} p
 * @param {object} p.endpoint getUploadEndpoint 的返回
 * @param {string} p.filePath
 * @param {number} p.total
 * @param {string} p.objectId 仅用于日志
 * @param {Function} p.onProgress
 * @param {AbortSignal} [p.signal]
 * @param {Function} p.fetchImpl
 * @param {Function} p.log
 * @returns {Promise<void>}
 */
export async function cosUpload({ endpoint, filePath, total, objectId, onProgress, signal, getToken, fetchImpl = (...a) => globalThis.fetch(...a), log = () => {} }) {
  const parameter = endpoint?.parameter ?? {};
  const dynamicUrl = parameter?.dynamicData?.url;
  if (!dynamicUrl) throw new Error("COS 通道缺少 dynamicData.url（临时密钥地址）");

  const token = typeof getToken === "function" ? await getToken() : "";
  const credential = await fetchCosCredential({ url: dynamicUrl, cosKey: parameter.cosKey, token, signal, fetchImpl });
  const { bucket, region, cosKey } = credential;
  if (!bucket || !region) throw new Error("COS 临时密钥缺少 bucket/region");
  const host = `${bucket}.cos.${region}.myqcloud.com`;

  const publicHeaders = credential.sessionToken
    ? { "x-cos-security-token": credential.sessionToken }
    : {};

  if (total > COS_SLICE_SIZE) {
    const auth = cosAuthorization({
      secretId: credential.secretId,
      secretKey: credential.secretKey,
      sessionToken: credential.sessionToken,
      method: "POST",
      key: cosKey,
      bucket,
      region,
      query: { uploads: "" },
    });
    // 用带 uploads 的签名做 init：cosMultipartUpload 内部还会为每片重新签名
    await cosMultipartUpload({
      credential,
      headers: { ...publicHeaders, Authorization: auth },
      filePath,
      total,
      onProgress,
      signal,
      fetchImpl,
      log,
    });
  } else {
    const auth = cosAuthorization({
      secretId: credential.secretId,
      secretKey: credential.secretKey,
      sessionToken: credential.sessionToken,
      method: "PUT",
      key: cosKey,
      bucket,
      region,
    });
    const buf = fs.readFileSync(filePath);
    const resp = await fetchImpl(`https://${host}/${String(cosKey).split("/").map(encodeURIComponent).join("/")}`, {
      method: "PUT",
      headers: {
        ...publicHeaders,
        Authorization: auth,
        "Content-Type": "application/octet-stream",
        "Content-Length": String(buf.length),
      },
      body: buf,
      signal,
    });
    if (!resp.ok) {
      const text = await resp.text();
      throw new Error(`COS 单文件上传失败：HTTP ${resp.status} ${text.slice(0, 200)}`);
    }
    onProgress({ percent: 1, uploaded: total, total });
  }
  log(`[cos] 上传完成 ${objectId}（${cosKey}）`);
}
