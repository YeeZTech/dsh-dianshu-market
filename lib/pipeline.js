/**
 * 下载管线：KMS 解 keystore → 查任务 → （必要时）上链 → 下载 → 解密封。
 * Download pipeline: KMS → task → chain tx → CDN download → unseal.
 *
 * 所有外部依赖（client / chain / kms / fetch / fs / 时钟与定时器）均可注入，便于单测。
 * v0.6.0 修正：分步错误包装文案逐一对应；publishStatus 仅 0
 * 才提交链上交易（1=处理中不重发、3=直接失败）；下载与解密封改流式，
 * 大文件不再整段驻留内存；token 进 KMS 前做三段式 JWT 前置校验。
 *
 * Author: zhyyao
 */
import { Buffer } from "node:buffer";
import fs from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline as streamPipeline } from "node:stream/promises";
import { decryptKeystore } from "./keystore.js";
import { decryptForwardMessage, decryptInput, hexToBytes, toHex } from "./crypto.js";
import { siteBase } from "./env.js";
import { unsealToFile, sanitizeFileName } from "./sealed.js";

const CDN_BASE = "https://d.dianshudata.com/";

/**
 * 从任务对象里挑出第一个真实下载 URL。
 * downloadList 是「分片下标 → [{url}]」的对象，也可能是数组；
 * 任一层结构缺失都返回 null，由调用方回退。
 *
 * @param {object|null} task 任务行 / task row
 * @returns {string|null} absolute download URL
 */
function pickDownloadUrl(task) {
  const groups = task?.downloadList;
  if (!groups) return null;
  const buckets = Array.isArray(groups) ? groups : Object.values(groups);
  for (const bucket of buckets) {
    const list = Array.isArray(bucket) ? bucket : [bucket];
    for (const item of list) {
      const url = typeof item === "string" ? item : item?.url;
      if (typeof url === "string" && url) return url;
    }
  }
  return null;
}
const POLL_INTERVAL_MS = 2000; // 链上发布轮询节奏
const POLL_TIMEOUT_MS = 10 * 60 * 1000; // 10 分钟

/**
 * 解出任务的文件密钥：先按 forward(0x01) 解，失败再按 input(0x02) 解。
 * @returns {string} 文件密钥 hex
 */
export function decryptSealedKey(encryptedKeyHex, userPriKeyHex) {
  const encBytes = hexToBytes(encryptedKeyHex);
  if (encBytes.length < 12 + 64 + 16) throw new Error(`封装私钥长度异常: ${encBytes.length} bytes`);
  let decrypted;
  try {
    decrypted = decryptForwardMessage(userPriKeyHex, encBytes);
  } catch {
    decrypted = decryptInput(userPriKeyHex, encBytes); // 前缀回退
  }
  return toHex(decrypted);
}

/**
 * 执行完整下载管线。
 * @param {object} deps {client, chain, kms, fetchImpl, outputDir, log, signal, sleep, now}
 * @param {string} taskCode 任务编码（订单编码）
 * @returns {Promise<{outPath:string, size:number, blocks:number, task:object, keystore:'ok'|'skipped', warnings:string[]}>}
 */
export async function downloadTask(deps, taskCode) {
  const { client, chain, kms, fetchImpl = fetch, outputDir, log = () => {}, signal,
    sleep = (ms, sig) => new Promise((res, rej) => {
      const t = setTimeout(res, ms);
      sig?.addEventListener?.("abort", () => { clearTimeout(t); rej(sig.reason ?? new Error("已取消")); }, { once: true });
    }),
    now = Date.now } = deps;
  const warnings = [];

  // —— 1. keystore
  // 注意：上游在业务层先做 token 非空把关，JS 把
  // 等价校验放在这里（管线入口），并额外做三段式 JWT 检查——KMS/Vault 只
  // 认站点自己签发的 compact JWS，非三段直接给出定位性错误而不是 Vault 400。
  let userPriKeyHex = null;
  const keystoreState = "ok";
  // token 前置校验在 keystore 包装之外——保持裸文案。
  // Token pre-checks live OUTSIDE the keystore wrapper (bare wording).
  const token = await client.getToken();
  if (!token) throw new Error("未找到登录 token");
  const segments = String(token).split(".").length;
  if (segments !== 3) {
    throw new Error(
      `凭据非标准 JWT（段数=${segments}），KMS 无法校验；` +
      "请重新 dianshu_login（action=\"browser\"），或手动绑定站点 localStorage 的 token",
    );
  }
  try {
    const info = await client.getUserInfo(signal);
    if (!info?.privateKey) throw new Error("用户 keystore 为空");
    if (!info?.userNo) throw new Error("用户信息缺少 userNo"); // 字段名就是 userNo
    let kmsToken;
    try {
      kmsToken = await kms.login(token, signal);
    } catch (err) {
      throw new Error(`KMS 登录失败: ${err.message}`);
    }
    let password;
    try {
      password = await kms.getAuthPassword(info.userNo, kmsToken, signal);
    } catch (err) {
      throw new Error(`获取授权密码失败: ${err.message}`);
    }
    try {
      userPriKeyHex = decryptKeystore(info.privateKey, password);
    } catch (err) {
      throw new Error(`解密 keystore 失败: ${err.message}`);
    }
    log("keystore 解密成功");
  } catch (err) {
    throw new Error(`解密 keystore: ${err.message}`);
  }

  // —— 2. 查任务（含买方封装私钥）
  // client.listTasks 的契约是【数组】（内部已 unwrap .data，见 client.js:291）；
  // 这里曾误按 {data:[…]} 再取一层，永远查不到任务。按 code 查询直接
  // 用 TaskList.Data[0]，JS 侧等价写法就是数组下标。
  // listTasks already returns the unwrapped array — do NOT re-unwrap.
  const tasks = await client.listTasks({ pageNo: 1, pageSize: 1, orderCode: taskCode }, signal);
  const task = (tasks ?? [])[0];
  if (!task) throw new Error(`未找到任务 ${taskCode}`);
  if (!task.fileUrl) throw new Error(`任务 ${taskCode} 无可下载文件`);

  // privateKey：按上游语义——无条件调专用接口，返回值覆盖
  // 行上的 publishStatus；失败静默吞掉，JS 额外记一条
  // warning（信息只增不减，行为等价）。
  let encryptedKey = task.privateKey || "";
  try {
    const pk = await client.getTaskPrivateKey(task.id, signal);
    if (pk?.privateKey) encryptedKey = pk.privateKey;
    if (pk?.publishStatus !== undefined && pk?.publishStatus !== null) task.publishStatus = pk.publishStatus;
  } catch (err) {
    warnings.push(`查询封装私钥失败: ${err.message}`);
  }

  // —— 3. 仍缺失 → 上链申请
  if (!encryptedKey) {
    if (!userPriKeyHex) throw new Error("无法获取封装私钥：keystore 解密失败且任务未附带 privateKey");
    let status;
    try {
      status = await chain.checkTask(taskCode, signal);
    } catch (err) {
      throw new Error(`检查链上状态失败: ${err.message}`); // fail-closed
    }
    if (status === 3) throw new Error("链上交易失败(publishStatus=3)");
    if (status === 0) {
      log("任务尚未发布，提交链上交易申请封装私钥…");
      const init = await chain.initOffChainSkey(taskCode, signal);
      const { signOffChainSkeyTx } = await import("./chain.js");
      const signed = signOffChainSkeyTx(init, userPriKeyHex);
      await chain.sendTransaction(taskCode, signed, signal);
    }
    // 轮询：2s 间隔 / 10 分钟超时
    // 等待上限可被配置项覆盖（downloadPollTimeoutMs），缺省 10 分钟。
    // Configurable via downloadPollTimeoutMs; default 10 minutes.
    const deadline = now() + (Number(deps.pollTimeoutMs) > 0 ? Number(deps.pollTimeoutMs) : POLL_TIMEOUT_MS);
    for (;;) {
      if (signal?.aborted) throw signal.reason ?? new Error("已取消");
      await sleep(POLL_INTERVAL_MS, signal);
      if (now() > deadline) throw new Error("等待封装私钥超时");
      let pk;
      try { pk = await client.getTaskPrivateKey(task.id, signal); } catch { continue; }
      if (pk?.privateKey) { encryptedKey = pk.privateKey; break; }
      if (pk?.publishStatus === 3) throw new Error("链上交易失败(publishStatus=3)");
    }
  }

  // —— 4. 解出文件密钥
  let sealedKeyHex;
  try {
    sealedKeyHex = decryptSealedKey(encryptedKey, userPriKeyHex);
  } catch (err) {
    throw new Error(`解密封装私钥: ${err.message}`);
  }
  log("文件密钥已解出");

  // —— 5. 下载密封文件：流式写临时文件
  fs.mkdirSync(outputDir, { recursive: true });
  const sealedPath = path.join(outputDir, `_sealed_${now()}`);
  const outName = sanitizeFileName(task.datasetName || taskCode) + (task.pattern ? `.${task.pattern}` : "");
  const outPath = path.join(outputDir, outName);
  try {
    let dl;
    // 下载地址优先用服务端下发的 downloadList（真实客户端同款口径）：
    // fileUrl 只是对象名，CDN 域名（生产 cdn1 / 测试环境）由 downloadList 给出；
    // 只有它缺失时才退回历史写死的 CDN_BASE 拼接，避免测试环境被拼成生产域名。
    // Prefer the server-issued downloadList URL (what the official client uses);
    // fileUrl is only an object key, the CDN host comes from the payload.
    const dlUrl = pickDownloadUrl(task) ?? CDN_BASE + task.fileUrl;
    try {
      dl = await fetchImpl(dlUrl, {
        headers: { "User-Agent": "dianshu-mcp/1.0", Origin: siteBase(), Referer: `${siteBase()}/` },
        signal,
      });
    } catch (err) {
      throw new Error(`下载密封文件: ${err.message}`);
    }
    // 只接受 200/206，其余状态一律失败。
    if (dl.status !== 200 && dl.status !== 206) throw new Error(`下载密封文件: 返回异常状态 ${dl.status}`);
    try {
      if (dl.body) {
        await streamPipeline(Readable.fromWeb(dl.body), fs.createWriteStream(sealedPath));
      } else {
        // 测试替身或极简响应没有 Readable body：退回整段写入。
        await fs.promises.writeFile(sealedPath, Buffer.from(await dl.arrayBuffer()));
      }
    } catch (err) {
      throw new Error(`下载密封文件: ${err.message}`);
    }

    // —— 6. 解密封并落盘（流式逐块读写）
    //
    // 默认会校验「滚动哈希 == header.data_hash」。理论上服务端交付的就是发布时的
    // 密封文件，校验必然通过；但交付链路若做过重封装（外层密钥换过、内层 item 未变）
    // 仍应一致。真有头部被替换的情况，这里退一步重解一次并记警告，而不是让用户
    // 下载直接失败——数据能不能用比「头部自证」更重要。
    let unsealed;
    let hashMismatch = false;
    try {
      unsealed = await unsealToFile(sealedPath, outPath, sealedKeyHex);
    } catch (err) {
      if (!/校验失败/.test(String(err?.message))) {
        throw new Error(`解密密封文件: ${err.message}`); // 内含 解密块失败
      }
      unsealed = await unsealToFile(sealedPath, outPath, sealedKeyHex, { verifyHash: false });
      hashMismatch = true;
      warnings.push("密封文件头部哈希与内容不一致（文件仍已解开，请留意数据完整性）");
    }
    log(`完成: ${outPath} (${unsealed.bytes} 字节, ${unsealed.blocks} 块)`);
    return {
      outPath, size: unsealed.bytes, blocks: unsealed.blocks,
      sealedTrailingBytes: unsealed.trailing, sealedVerified: !hashMismatch, task,
      keystore: keystoreState, warnings,
    };
  } finally {
    await fs.promises.rm(sealedPath, { force: true }); // 临时密封文件必删
  }
}
