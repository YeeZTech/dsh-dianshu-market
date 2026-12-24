/**
 * 发布数据管线：加密封装 → 上传 → 发布 → 上链。
 * Publish pipeline: seal → upload → publish → on-chain confirm.
 *
 * 与站点发布向导（选择文件 → 填写信息 → 选算法 → 加密 → 完成）一一对应，
 * 区别只是把浏览器里的点击换成一次工具调用：
 *
 *   1. 源文件（目录先打 zip）
 *   2. 解 keystore 拿用户私钥（KMS 取口令）
 *   3. 取托管算法公钥 PKEY + 评估算法 hash
 *   4. seal：逐块加密成 .sealed，产出 data_hash / hash_sig / shu_public_key
 *   5. .meta.json 落盘（明文三元组，公开可查）
 *   6. 两件都传 DOS，拿 dos:// 逻辑地址
 *   7. /dataset/new/save 建数据集（服务端记录 URI 与 MD5）
 *   8. createStaticData 上链，轮询到 publishStatus=2
 *
 * 两段式（强制，不可关闭）：
 *   preparePublish  只读体检 + 产出草案（不发任何写请求），给用户审
 *   publishFromDraft 用户确认后凭草案 id + 确认码真正执行
 * 也就是说工具层没有「一次调用直接发出去」的入口——发布一旦发生就不可撤销
 * （建数据集、上链、开始收钱），中间必须有人看过。
 *
 * 所有外部依赖可注入（fetch / chain / kms / uploader），便于单测。
 * Author: zhyyao
 */
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";

import { sitePage } from "./env.js";
import path from "node:path";
import { promisify } from "node:util";

import { decryptKeystore } from "./keystore.js";
import { publicKeyFromPrivate } from "./crypto.js";
import { sealFile } from "./seal.js";
import { verifySealedFile } from "./sealed.js";
import { buildAuditParam, buildEstimateAlgorithmList } from "./audit-param.js";
import { createPublishApi, md5File } from "./publish-api.js";
import { DATASET_STATUS, datasetStatusLabel } from "./dataset-status.js";
import { buildObjectId, createDosUploader } from "./dos-upload.js";
import { createDomainServices, prepareDianshuDomain } from "./domain.js";

import { buildCreateStaticDataDryRun, signCreateStaticDataTx } from "./chain.js";
import {
  DRAFT_TTL_MS,
  claimDraft,
  discardDraft,
  generateConfirmCode,
  generateDraftId,
  hashCode,
  loadDraft,
  saveDraft,
} from "./publish-draft.js";

/**
 * 数据集 pattern：站点存的是**文件后缀**（zip / csv / txt / docx…），
 * 不是「交付形态」下拉。站点 EditDataInfoForm 从文件名里截取：
 *   const fileSuffix = name.substring(name.lastIndexOf(".") + 1).toLowerCase()
 * 后端再用这个后缀去 estimate_algorithm 里匹配评估算法。
 *
 * @param {string} filePath
 * @returns {string}
 */
function inferPattern(filePath) {
  const ext = path.extname(String(filePath || "")).replace(/^\./, "").toLowerCase();
  // 没有后缀的裸文件（少见）：沿用站点下载型条目的写法，至少不会污染成乱码后缀
  return ext || "download";
}

const execFileAsync = promisify(execFile);

/** 最低售价（元）：平台侧一笔成交的下限，低于它直接拒绝而不是交给服务端 */
export const MIN_PRICE = 0.1;

/** 上链轮询：每 3 秒一次，最多 60 次（3 分钟） */
const POLL_INTERVAL_MS = 3000;
const POLL_MAX_TRIES = 60;

/**
 * 解出用户私钥：getUserInfo 拿 keystore → KMS 登录 → 取口令 → 本地解密。
 * 与下载管线同一套凭据链路，这里单独抽出来给发布用。
 *
 * @param {object} deps {client, kms, log, signal}
 * @returns {Promise<{privateKey:string, publicKey:string, userNo:string}>}
 */
export async function resolveUserKeys({ client, kms, log = () => {}, signal }) {
  const info = await client.getUserInfo(signal);
  if (!info?.privateKey) throw new Error("用户 keystore 为空：请先在典枢网站完成钱包初始化");
  if (!info?.userNo) throw new Error("用户信息缺少 userNo");

  const token = await client.getToken();
  const kmsToken = await kms.login(token, signal);
  const password = await kms.getAuthPassword(info.userNo, kmsToken, signal);
  const privateKey = decryptKeystore(info.privateKey, password);
  // 用户公钥有三种来源形态：128 位裸 hex、130 位带 04 的未压缩公钥、带 0x 前缀，
  // 甚至可能为空（老账号只回私钥）。统一收敛成 128 位小写裸 hex 再往下走——
  // 否则封装阶段会直接报「公钥格式异常」，而错误又发生在草案之后，非常误导。
  const rawPublic = String(info.publicKey ?? "").trim();
  const publicKey = barePkey(rawPublic || publicKeyFromPrivate(privateKey));
  if (!/^[0-9a-f]{128}$/.test(publicKey)) {
    throw new Error(
      `用户公钥格式异常（长度 ${publicKey.length}）：请到典枢网站检查钱包状态，或重新登录后再试`,
    );
  }
  log("keystore 解密成功（发布用）");
  return { privateKey, publicKey, userNo: String(info.userNo) };
}

/**
 * 把公钥统一成「128 位裸 hex」：去掉 0x、去掉 04 前缀（压缩/未压缩的包装）。
 *
 * 典公钥/商家公钥在接口里是 128 位；安全域公钥是 65 字节（04 开头）。
 * 这里只做收敛，不做有效性校验（真校验在 audit-param 里）。
 *
 * @param {any} hex
 * @returns {string}
 */
export function barePkey(hex) {
  const s = String(hex ?? "").trim().replace(/^0x/i, "");
  const bare = s.length === 130 && s.toLowerCase().startsWith("04") ? s.slice(2) : s;
  // 统一小写：封包头与哈希口径都按小写算，大小写混用会让后面的比对对不上
  return bare.toLowerCase();
}

/**
 * 标签分隔符：中英文逗号/分号、顿号、换行。
 * 不把普通空格当分隔符——标签内部允许带空格（如「用户 行为」不该被拆开）。
 */
const TAG_SPLIT = /[,，;；、\r\n]+/;

/** 平台数据集表 tag 列是 varchar(2000)，超了会被截断或直接报错 */
export const MAX_TAGS_LENGTH = 2000;

/**
 * 把用户写的标签串规范成平台契约：分号分隔。
 *
 * 平台后端只在末尾补 ";"，并不认逗号当分隔符——传 "a,b,c" 会原样存成
 * 一个标签 a,b,c（详情页、检索、ES 索引全都粘成一坨）。所以这里自己拆开、
 * 去空、去重，再用分号拼回去，让「逗号写法」和「分号写法」都得到同一结果。
 *
 * @param {any} input 用户给的标签串（可以是数组）
 * @returns {string|undefined} 如 "微博;社交媒体;用户行为分析"
 */
export function normalizeTags(input) {
  if (input === undefined || input === null) return undefined;
  const text = Array.isArray(input) ? input.join(";") : String(input);
  if (!text.trim()) return undefined;

  const seen = new Set();
  const tags = [];
  for (const raw of text.split(TAG_SPLIT)) {
    const tag = raw.trim();
    if (!tag || seen.has(tag)) continue;
    seen.add(tag);
    tags.push(tag);
  }
  if (!tags.length) return undefined;

  const joined = tags.join(";");
  if (joined.length > MAX_TAGS_LENGTH) {
    throw new Error(`标签总长度 ${joined.length} 超过平台上限 ${MAX_TAGS_LENGTH} 字符，请减少标签`);
  }
  return joined;
}

/**
 * 判定是不是「安全可控交付」。
 *
 * 入参可能是布尔，也可能是站点那种字符串枚举（controllable / securityLevel），
 * 三种写法都认，规则与客户端一致：SL_SECURED / SL_ADJUSTING / true / 1 都算可控。
 *
 * @param {object} args 工具入参
 * @returns {boolean}
 */
export function normalizeControllable(args) {
  if (args?.controllable === true || args?.controllable === 1 || args?.controllable === "1") return true;
  const level = String(args?.securityLevel ?? args?.controllable ?? "").trim().toUpperCase();
  return level === "SL_SECURED" || level === "SL_ADJUSTING" || level === "TRUE" || level === "1";
}

/**
 * 给封面列表算一个指纹。
 *
 * 审核的不仅是数据本身，封面长什么样也是被审的一部分：草案里看到的是 A 图，
 * 确认时却换成 B 图，等于把用户没审过的东西发了出去。本地封面用「大小 + 修改时间」
 * 判定（跟源快照同一套规则），URL 封面直接比字符串。
 *
 * @param {{kind:string,value:string,bytes?:number}[]} covers 封面条目
 * @returns {string} sha256 十六进制
 */
function fingerprintCovers(covers) {
  const hash = createHash("sha256");
  for (const c of covers ?? []) {
    if (c.kind === "url") {
      hash.update(`url|${c.value}\n`);
      continue;
    }
    const st = fs.existsSync(c.value) ? fs.statSync(c.value) : null;
    hash.update(`file|${c.value}|${st ? st.size : -1}|${st ? st.mtimeMs : -1}\n`);
  }
  return hash.digest("hex");
}

/**
 * 把目录打成 zip。站点允许发布文件夹，插件用系统 zip 工具打包成单文件再走加密封装。
 * @param {string} dir 目录绝对路径
 * @returns {Promise<{zipPath:string, cleanup:()=>void}>}
 */
async function zipDirectory(dir, signal) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dianshu-publish-"));
  const zipPath = path.join(tmpDir, `${path.basename(dir) || "dataset"}.zip`);
  // -r 递归 -q 静默；macOS/Linux 自带 zip，Windows 由用户改用单文件
  try {
    await execFileAsync("zip", ["-r", "-q", zipPath, "."], {
      cwd: dir,
      maxBuffer: 8 * 1024 * 1024,
      signal,
    });
  } catch (err) {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      /* 清理失败不掩盖打包错误 */
    }
    throw err;
  }
  return {
    zipPath,
    cleanup: () => {
      try {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      } catch {
        /* 临时目录留着也不影响发布 */
      }
    },
  };
}

/**
 * 上传封面图（若用户给的是本地文件）并整理成 imageList。
 *
 * @param {object} deps {api, cover}
 * @param {{api:object, cover?:string}} p
 * @returns {Promise<{imageUrl:string,imageOrder:number}[]>}
 */
async function resolveImageList({ api, cover, covers, signal }) {
  // 站点支持多张封面：covers 数组优先，单个 cover 兼容老写法
  const raw = Array.isArray(covers) && covers.length ? covers : cover ? [cover] : [];
  const out = [];
  for (const item of raw) {
    const c = String(item ?? "").trim();
    if (!c) continue;
    // 序号按「有效封面」从 1 开始，空串不能占位（否则首图会变成 2）
    const imageOrder = out.length + 1;
    if (/^https?:\/\//i.test(c)) {
      out.push({ imageUrl: c, imageOrder });
      continue;
    }
    if (!fs.existsSync(c)) throw new Error(`封面文件不存在：${c}`);
    // 本地图片先传到站点图床，拿回可访问的 URL
    out.push({ imageUrl: await api.uploadFile(c, signal), imageOrder });
  }
  return out;
}

/**
 * 执行一次完整的发布。
 *
 * @param {object} deps
 * @param {object} deps.client 主站客户端（取 token / 用户信息）
 * @param {object} deps.chain createChainClient 产物（可选，注入则复用其 http 封装）
 * @param {object} deps.kms KMS 客户端
 * @param {(msg:string)=>void} [deps.log]
 * @param {() => string} [deps.getApiBase] 主站 API 地址
 * @param {() => string} [deps.getDosBase] DOS 地址
 * @param {Function} [deps.fetchImpl] 注入 fetch
 * @param {AbortSignal} [deps.signal]
 * @param {object} [deps.uploaderFactory] 上传器工厂（测试替身）
 * @param {Function} [deps.sleep] 睡眠（测试注入）
 * @param {(p:number)=>void} [deps.onProgress] 0..1 粗进度
 * @param {object} args 工具入参
 * @returns {Promise<object>} 发布结果摘要
 */
export async function publishData(deps, args) {
  const {
    client, kms, log = () => {},
    getApiBase = () => undefined,
    getDosBase = () => undefined,
    getDomainBackendUrl = () => undefined,
    getDsboxManagerUrl = () => undefined,
    getKmsUrl = () => undefined,
    fetchImpl = (...a) => globalThis.fetch(...a),
    signal,
    uploaderFactory = createDosUploader,
    onProgress = () => {},
    sleep = (ms, sig) =>
      new Promise((res, rej) => {
        const t = setTimeout(res, ms);
        sig?.addEventListener?.("abort", () => {
          clearTimeout(t);
          rej(sig.reason ?? new Error("已取消"));
        }, { once: true });
      }),
  } = deps;

  const source = String(args?.source ?? "").trim();
  if (!source) throw new Error("缺少 source：请给出要发布的数据文件或目录的绝对路径");
  if (!fs.existsSync(source)) throw new Error(`源路径不存在：${source}`);

  const name = String(args?.name ?? "").trim();
  if (!name) throw new Error("缺少 name：数据集需要一个展示名称");
  const price = Number(args?.price ?? 0);
  if (!Number.isFinite(price) || price < MIN_PRICE) {
    throw new Error(`price 最低 ${MIN_PRICE} 元（单位：元）`);
  }

  // 分佣比例是百分比，越界会让服务端算错账，宁可在这里拦住
  const rcr = Number(args?.rcrFromSeller ?? 0);
  if (!Number.isFinite(rcr) || rcr < 0 || rcr > 100) {
    throw new Error("rcrFromSeller 必须是 0~100 之间的百分比（卖家分佣比例）");
  }
  if (args?.datasetChargeRatio !== undefined && args?.datasetChargeRatio !== null) {
    const dcr = Number(args.datasetChargeRatio);
    if (!Number.isFinite(dcr) || dcr < 0 || dcr > 100) {
      throw new Error("datasetChargeRatio 必须是 0~100 之间的百分比");
    }
  }
  // pattern 是文件后缀，必须等源文件（目录打包后）落定才知道，见下方步骤 0
  // 安全可控交付（SL_SECURED）：数据用用户公钥加密后，再把「购买者能否解密」交给
  // 典枢安全域来管。需要三条后端链路可用（domain-backend / dsbox-manager / KMS），
  // 所以先把地址取出来，缺一个就在动手前报清楚，别等传到一半才炸。
  const controllable = normalizeControllable(args);
  const domainBase = getDomainBackendUrl?.();
  const managerBase = getDsboxManagerUrl?.();
  const kmsBase = getKmsUrl?.();
  if (controllable) {
    const missing = [
      !domainBase && "domainBackendUrl",
      !managerBase && "dsboxManagerUrl",
      !kmsBase && "kmsUrl",
    ].filter(Boolean);
    if (missing.length) {
      throw new Error(
        `安全可控发布缺少配置：${missing.join(" / ")}（在配置里补齐后再试；公开交付不需要这些）`,
      );
    }
  }
  // 自有服务器审计：auditType=1 时 PKEY 用商家自己的公钥，审计参数也发给商家的服务器
  const auditType = Number(args?.auditType ?? 0) === 1 ? 1 : 0;
  const customServer = auditType === 1;
  const serverUrl = customServer ? String(args?.serverUrl ?? "").trim() : "";
  // 商家公钥原样下发给发布接口；审计参数里的 PKEY 才需要剥成 128 位裸公钥
  const serverPublicKeyRaw = customServer ? String(args?.serverPublicKey ?? "").trim() : "";
  const serverPublicKey = customServer ? barePkey(serverPublicKeyRaw) : "";
  if (customServer && (!serverUrl || !serverPublicKeyRaw)) {
    throw new Error("auditType=1（自有服务器审计）需要同时给 serverUrl 和 serverPublicKey");
  }

  const api = createPublishApi({ getApiBase, getToken: () => client.getToken(), fetchImpl, log });

  /** 中间产物清理栈 */
  const cleanups = [];
  try {
    // —— 0. 源文件（目录先压缩）
    let inputPath = source;
    const st = fs.statSync(source);
    if (st.isDirectory()) {
      const { zipPath, cleanup } = await zipDirectory(source, signal);
      inputPath = zipPath;
      cleanups.push(cleanup);
      log(`目录已打包：${zipPath}`);
      // 打包本身可能耗时数分钟：确认阶段验过快照，这里再验一次，防止「打包期间被改」
      if (args?.__expectDigest) {
        const after = snapshotSource(source);
        if (after.digest !== args.__expectDigest) {
          throw new Error("源数据在打包过程中发生了变化，本次不发布（请重新生成草案并审核）");
        }
      }
    }
    // 文件后缀即 pattern（目录压缩后是 zip），后端拿它匹配评估算法
    const pattern = String(args?.pattern ?? "").trim() || inferPattern(inputPath);
    const plainSize = fs.statSync(inputPath).size;
    if (!plainSize) throw new Error("源文件为空，无法发布");
    onProgress(0.05);

    // —— 1. 用户密钥
    const keys = await resolveUserKeys({ client, kms, log, signal });
    onProgress(0.1);

    // —— 2. 托管算法公钥 PKEY + 评估算法
    // 托管的典公钥只在「平台审计」模式用；自有服务器审计时换成商家公钥
    let pkey = customServer ? serverPublicKey : barePkey(args?.pkey);
    if (!pkey) {
      const algorithms = await api.getAlgorithmList(signal);
      pkey = barePkey(algorithms?.[0]?.publicKey);
    }
    if (!pkey) {
      throw new Error("没有可用的托管算法公钥（/data/trusteeship/list 返回为空），无法生成审计参数");
    }
    // 评估算法按文件后缀查；安全可控/公开要带 securityLevel（与站点 SelectAlgorithm 一致）。
    // 必须过滤掉 algorithmName 为空的平台内部占位条目（如 pattern=download 时的 305
    // 「发布数据的算法」），拿它当评估算法会让评估任务跑空、报告生成失败。
    const securityLevel = controllable ? "SL_SECURED" : "SL_PERMISSIVE";
    const assessList = (await api.getAssessmentAlgorithm(pattern, securityLevel, signal)).filter(
      (a) => a && (a.algorithmName || a.name),
    );
    const wanted = Number(args?.algorithmId ?? 0);
    const picked = wanted ? assessList.find((a) => Number(a.id) === wanted) : assessList[0];
    if (!picked?.hash) {
      const available = assessList.map((a) => `${a.id}:${a.algorithmName}`).join(" / ") || "无";
      throw new Error(
        wanted
          ? `评估算法 ${wanted} 不可用（文件类型 ${pattern} 的可用算法：${available}）`
          : `文件类型 ${pattern} 没有可用的评估算法（后端未配置该类文件的评估程序），无法发布`,
      );
    }
    // 主审计参数里的算法 hash 固定用平台全局「下载型」主算法（与站点 initGlobals 的
    // DIANSHU_ALGORITHM_HASH 一致），不随文件类型变化。
    const mainAlgorithmList = await api.getAssessmentAlgorithm("download", undefined, signal);
    const mainAlgorithmHash = String(mainAlgorithmList?.[0]?.hash || picked.hash);
    onProgress(0.15);

    // —— 3. 加密封装（中间产物放临时目录：源目录可能只读，也不能污染用户数据目录）
    const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "dianshu-seal-"));
    cleanups.push(() => fs.rmSync(workDir, { recursive: true, force: true }));
    const baseName = path.basename(inputPath) || "dataset";
    const sealedPath = path.join(workDir, `${baseName}.sealed`);
    const metaPath = path.join(workDir, `${baseName}.meta.json`);

    log(`开始加密封装：${inputPath}`);
    const sealed = await sealFile({
      inPath: inputPath,
      outPath: sealedPath,
      publicKey: keys.publicKey,
      privateKey: keys.privateKey,
      signal,
      onProgress: (p) => onProgress(0.15 + Math.min(1, p) * 0.25),
    });

    // —— 3.2 自检：封装完立刻反向解一遍。
    // 上传一次很贵（大文件几十分钟 + 建集不可撤销），在这里花一点 CPU 换「保证能解开」
    // 很划算。skipSelfCheck 只留给明确不需要的场景（比如调试）。
    if (args?.skipSelfCheck !== true) {
      log("校验密封文件可解性…");
      const check = await verifySealedFile(sealedPath, keys.privateKey, { signal });
      if (!check.verified) {
        throw new Error(
          `密封文件自检失败：解出的滚动哈希与头部不一致（${check.bytes} 字节 / ${check.items} 块），` +
            "这份文件发出去买家也解不开，已中止",
        );
      }
      if (check.bytes !== plainSize) {
        throw new Error(`密封文件自检失败：解出 ${check.bytes} 字节，源文件 ${plainSize} 字节`);
      }
      onProgress(0.41);
    }

    // —— 3.5 安全域（仅安全可控）：复用已有域，没有就现建一个并用 KMS 包住私钥
    let domainInfo = null;
    if (controllable) {
      const domainServices = createDomainServices({
        getDomainBackendUrl: () => domainBase,
        getDsboxManagerUrl: () => managerBase,
        getKmsUrl: () => kmsBase,
        getToken: () => client.getToken(),
        fetchImpl,
        log,
      });
      domainInfo = await prepareDianshuDomain({ services: domainServices, log, signal });
      onProgress(0.44);
    }

    // .meta.json：明文三元组，任何人都能下载来校验哈希
    const metaObj = {
      data_hash: sealed.dataHash,
      hash_sig: sealed.hashSig,
      shu_public_key: sealed.shuPublicKey,
    };
    fs.writeFileSync(metaPath, JSON.stringify(metaObj), "utf8");
    onProgress(0.42);

    // —— 4. 审计参数（主参数 + 各评估算法）
    const auditParam = buildAuditParam({
      dataHash: metaObj.data_hash,
      publicKey: metaObj.shu_public_key,
      privateKey: keys.privateKey,
      pkey,
      algorithmHash: mainAlgorithmHash,
    });
    const estAlgorithms = Array.isArray(args?.estimateAlgorithmIds) && args.estimateAlgorithmIds.length
      ? assessList.filter((a) => args.estimateAlgorithmIds.map(Number).includes(Number(a.id)))
      : [picked];
    const estimateAlgorithmList = buildEstimateAlgorithmList({
      algorithms: estAlgorithms,
      dataHash: metaObj.data_hash,
      publicKey: metaObj.shu_public_key,
      privateKey: keys.privateKey,
      pkey,
    });
    onProgress(0.46);

    // —— 5. 上传两件（.sealed 与 .meta.json）
    // 上传地址只认插件配置：允许入参改写等于把登录 token 和整份数据发到任意主机
    const dosBase = String(getDosBase() ?? "").trim();
    if (!dosBase) throw new Error("未配置 DOS 上传地址（dosUrl）");
    const uploader = uploaderFactory({ getBaseUrl: () => dosBase, getToken: () => client.getToken(), fetchImpl, log });
    const stamp = Date.now();
    const sealedObjectId = buildObjectId({ userNo: keys.userNo, filePathOrName: path.basename(sealedPath), timestampMs: stamp });
    const metaObjectId = buildObjectId({ userNo: keys.userNo, filePathOrName: path.basename(metaPath), timestampMs: stamp });

    // 本地先算 MD5：finishUploadObject 要它做完整性校验，发布接口也要求与文件一致。
    // 只算一次，两处复用（省一次整文件读）。
    const sealedMd5 = await md5File(sealedPath);
    const metaMd5 = await md5File(metaPath);

    const sealedUp = await uploader.putObject({
      objectId: sealedObjectId,
      filePath: sealedPath,
      contentHash: sealedMd5,
      onProgress: (p) => onProgress(0.46 + p.percent * 0.3),
      signal,
    });
    const metaUp = await uploader.putObject({
      objectId: metaObjectId,
      filePath: metaPath,
      contentHash: metaMd5,
      signal,
    });
    onProgress(0.78);

    // —— 6. 建数据集
    const imageList = await resolveImageList({ api, cover: args?.cover, covers: args?.covers, signal });
    const sealedSize = fs.statSync(sealedPath).size;
    const publishBody = {
      datasetName: name,
      price,
      pattern,
      datasetSize: sealedSize,
      datasetActualSize: plainSize,
      tag: normalizeTags(args?.tag),
      description: args?.description ? String(args.description) : undefined,
      descFormat: args?.descFormat === "markdown" ? "markdown" : "html",
      descriptionTxt: args?.descriptionTxt ? String(args.descriptionTxt) : undefined,
      imageList,
      estimateAlgorithmList,
      metaJson: JSON.stringify(metaObj),
      auditParam: JSON.stringify(auditParam),
      auditType,
      serverType: customServer ? 1 : 0,
      serverUrl,
      serverPublicKey: serverPublicKeyRaw,
      rcrFromSeller: Number(args?.rcrFromSeller ?? 0) || 0,
      // null 表示「不设置、走站点默认」，不能当成 0% 下发
      ...(args?.datasetChargeRatio !== undefined && args?.datasetChargeRatio !== null
        ? { datasetChargeRatio: Number(args.datasetChargeRatio) || 0 }
        : {}),
      securityLevel: controllable ? "SL_SECURED" : "SL_PERMISSIVE",
      sealedFileUri: sealedUp.objectUrl,
      metaFileUri: metaUp.objectUrl,
      sealedFileHash: sealedMd5,
      metaFileHash: metaMd5,
    };
    const saved = await api.putData(publishBody, signal);
    const datasetId = Number(saved?.datasetId ?? saved ?? 0);
    const datasetCode = String(saved?.datasetCode ?? "");
    if (!datasetId || !datasetCode) throw new Error("发布接口没有返回 datasetId/datasetCode");
    onProgress(0.85);
    log(`数据集已创建：#${datasetId} ${datasetCode}`);

    /** 上链结果（建集后的 try 块内赋值，供 finally 之外组装返回值） */
    let txResult;
    // 建集之后出错：数据集已经建好且不可撤销，错误必须带上 id/code，
    // 否则用户只会看到「上链失败」，既不知道要不要重发，也没法去网站核对。
    try {
    // —— 6.5 绑定安全域（仅安全可控）：新建的域才把密文私钥一起带上
    if (controllable && domainInfo) {
      const domainServices = createDomainServices({
        getDomainBackendUrl: () => domainBase,
        getDsboxManagerUrl: () => managerBase,
        getKmsUrl: () => kmsBase,
        getToken: () => client.getToken(),
        fetchImpl,
        log,
      });
      await domainServices.bindDomainToDataset(
        {
          datasetCode,
          domainCode: domainInfo.domainCode,
          domainPubKey: domainInfo.domainPubKey,
          ...(domainInfo.isNewlyCreated ? { domainPriKey: domainInfo.domainPriKeyCipher } : {}),
        },
        signal,
      );
      log(`数据集已绑定安全域：${domainInfo.domainCode}`);
    }

    // —— 7. 上链
    txResult = await confirmOnChain({ api, args, sealed, keys, price, datasetCode, log, signal, sleep });
    onProgress(1);
    } catch (err) {
      const detail = String(err?.message ?? err);
      throw new Error(
        `${detail}（注意：数据集已创建且不可撤销——id=${datasetId} code=${datasetCode}，` +
          `请先到 ${sitePage(`/dataDetail/${datasetId}`)} 核对状态，不要直接重复发布）`,
      );
    }

    return {
      datasetId,
      datasetCode,
      datasetName: name,
      datasetSize: sealedSize,
      datasetActualSize: plainSize,
      securityLevel: publishBody.securityLevel,
      domain: domainInfo
        ? { domainCode: domainInfo.domainCode, isNewlyCreated: domainInfo.isNewlyCreated }
        : undefined,
      sealedFileUri: sealedUp.objectUrl,
      metaFileUri: metaUp.objectUrl,
      dataHash: metaObj.data_hash,
      transaction: txResult,
      url: sitePage(`/dataDetail/${datasetId}`),
    };
  } finally {
    // 逆序清理中间产物（.sealed / .meta.json / 临时 zip）
    for (const fn of cleanups.reverse()) {
      try {
        fn();
      } catch {
        /* 清理失败不掩盖主流程结果 */
      }
    }
  }
}

/**
 * 上链：init → dry-run → 重新 init → 签名 → 广播 → 轮询
 * （dry-run 会消耗 nonce，必须重新取一次，站点客户端也是这个顺序）
 *
 * @returns {Promise<{txHash:string, publishStatus:number}>}
 */
async function confirmOnChain({ api, args, sealed, keys, price, datasetCode, log, signal, sleep }) {
  const fields = {
    hash: sealed.dataHash,
    metaJson: JSON.stringify({
      data_hash: sealed.dataHash,
      hash_sig: sealed.hashSig,
      shu_public_key: sealed.shuPublicKey,
    }),
    price,
    publicKey: sealed.shuPublicKey,
    hashSig: sealed.hashSig,
  };

  let init = await api.initDataTransaction(signal);
  const dry = buildCreateStaticDataDryRun(init, fields);
  await api.dryRunDataTransaction(dry, signal);
  init = await api.initDataTransaction(signal);

  const signedTransactionTx = signCreateStaticDataTx(init, fields, keys.privateKey);
  const sent = await api.sendDataTransaction(
    { UUID: datasetCode, signedTransactionTx },
    signal,
  );
  const txHash = String(sent?.transactionHash ?? sent?.txHash ?? sent ?? "");
  log(`链上交易已广播：${txHash || "(无回执 hash)"}`);

  // 轮询：2=已发布，3=失败，其他继续等
  for (let i = 0; i < POLL_MAX_TRIES; i++) {
    if (signal?.aborted) throw new Error("上链确认已取消");
    const st = await api.checkDatasetStatus(datasetCode, signal);
    const s = Number(st?.publishStatus);
    if (s === 2) return { txHash, publishStatus: s };
    if (s === 3) throw new Error(`链上发布失败（publishStatus=3），数据集 ${datasetCode} 已创建但未完成发布`);
    await sleep(POLL_INTERVAL_MS, signal);
  }
  throw new Error(`上链确认超时（3 分钟），数据集 ${datasetCode} 已创建，可在网站查看发布状态`);
}

/* ========================================================================
 * 两段式发布：草案（只读体检）→ 确认执行
 * Two-step publish: draft (read-only preflight) → confirmed execution.
 * ===================================================================== */

/** 密封文件头长度：magic(4)+version(4)+blockNumber(4)+itemNumber(8)+dataHash(32)+reserved(16) */
const SEAL_HEADER_BYTES = 68;
/** 密封文件分块大小：64 KiB 明文一块，每块带 8 字节报头 */
const SEAL_BLOCK_BYTES = 64 * 1024;

/**
 * 估算密封后大小：头 + 明文 + 每块 8 字节报头。
 *
 * 草案阶段不真的加密（大文件可能几十 GB，出草案就得等半天），所以给估算值；
 * 真实大小在确认执行后才知道，两者差几十字节，用户审核时够用了。
 *
 * @param {number} plainBytes 明文字节数
 * @returns {number}
 */
export function estimateSealedSize(plainBytes) {
  const blocks = Math.ceil(Math.max(0, Number(plainBytes) || 0) / SEAL_BLOCK_BYTES) + 1;
  return SEAL_HEADER_BYTES + (Number(plainBytes) || 0) + 132 * blocks;
}

/**
 * 给源路径做一份轻量快照：文件数、总字节、以及「相对路径+大小+修改时间」的清单哈希。
 *
 * 用途有二：
 *   1. 草案里展示「这次到底要发多少个文件、多大」；
 *   2. 确认执行前比对——用户在审草案的这几分钟里如果又改了数据，
 *      那就不是他审过的那份了，必须重新出草案。
 *
 * @param {string} source 文件或目录绝对路径
 * @returns {{fileCount:number, bytes:number, digest:string, sourceType:"file"|"directory"}}
 */
export function snapshotSource(source) {
  const st = fs.statSync(source);
  const hash = createHash("sha256");
  let fileCount = 0;
  let bytes = 0;
  if (st.isDirectory()) {
    // 递归遍历；排序保证两个进程算出来的顺序一致（否则哈希对不上）
    const walk = (dir, prefix) => {
      const entries = fs.readdirSync(dir, { withFileTypes: true });
      entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
      for (const ent of entries) {
        const abs = path.join(dir, ent.name);
        const rel = prefix ? `${prefix}/${ent.name}` : ent.name;
        // zip 会跟随符号链接把目标内容打进去，但快照只统计普通文件——两边不一致，
        // 等于「审的是一套、发的是另一套」。直接拒绝，让用户先处理掉链接。
        if (ent.isSymbolicLink()) {
          throw new Error(`源目录里包含符号链接：${abs}（请先移走或换成实体文件再发布）`);
        }
        if (ent.isDirectory()) {
          walk(abs, rel);
        } else if (ent.isFile()) {
          const s = fs.statSync(abs);
          fileCount += 1;
          bytes += s.size;
          // mtimeMs 保留亚毫秒精度：同一秒内改文件也能被发现（floor 会漏掉）
          hash.update(`${rel}|${s.size}|${s.mtimeMs}\n`);
        }
        // 其余（设备文件/管道等）跳过：发布的是数据，不是挂载点
      }
    };
    walk(source, "");
    if (!fileCount) throw new Error(`目录里没有可发布的文件：${source}`);
    return { fileCount, bytes, digest: hash.digest("hex"), sourceType: "directory" };
  }
  fileCount = 1;
  bytes = st.size;
  hash.update(`${path.basename(source)}|${bytes}|${st.mtimeMs}\n`);
  return { fileCount, bytes, digest: hash.digest("hex"), sourceType: "file" };
}

/**
 * 把任意公钥收拾成「前 8 位…后 8 位」的短码，草案里给人看。
 * @param {string} hex
 * @returns {string}
 */
function shortKey(hex) {
  const s = String(hex ?? "").trim().replace(/^0x/i, "");
  if (!s) return "";
  return s.length <= 20 ? s : `${s.slice(0, 8)}…${s.slice(-8)}`;
}

/**
 * 第一段：只读体检 + 生成发布草案。
 *
 * 这一步**不会**加密、上传、建数据集、上链，只会：
 *   · 校验入参（源/名称/价格/封面/审计模式/三条安全域地址）
 *   · 读一次账号（确认已登录、keystore 就绪）
 *   · 读评估算法列表（确认 pattern 有可用算法，拿到算法名与 hash）
 *   · 安全可控时读一次安全域（有就显示，没有就标「将新建」）
 *   · 统计源文件数/大小，估算密封后大小
 *   · 生成 6 位确认码，草案落盘
 *
 * @param {object} deps 与 publishData 相同的依赖，外加 getOutputDir
 * @param {object} args 工具入参
 * @returns {Promise<object>} 草案（含 draftId / confirmCode / summary）
 */
export async function preparePublish(deps, args = {}) {
  const {
    client,
    kms,
    log = () => {},
    getApiBase = () => undefined,
    getDosBase = () => undefined,
    getDomainBackendUrl = () => undefined,
    getDsboxManagerUrl = () => undefined,
    getKmsUrl = () => undefined,
    getOutputDir = () => "",
    fetchImpl = (...a) => globalThis.fetch(...a),
    signal,
  } = deps;

  // —— 1. 入参校验（与执行阶段同一套规则；这里早报错，省得用户白审一遍）
  const source = String(args?.source ?? "").trim();
  if (!source) throw new Error("缺少 source：请给出要发布的数据文件或目录的绝对路径");
  if (!fs.existsSync(source)) throw new Error(`源路径不存在：${source}`);

  const name = String(args?.name ?? "").trim();
  if (!name) throw new Error("缺少 name：数据集需要一个展示名称");
  const price = Number(args?.price ?? 0);
  if (!Number.isFinite(price) || price < MIN_PRICE) {
    throw new Error(`price 最低 ${MIN_PRICE} 元（单位：元）`);
  }

  // 分佣比例是百分比，越界会让服务端算错账，宁可在这里拦住
  const rcr = Number(args?.rcrFromSeller ?? 0);
  if (!Number.isFinite(rcr) || rcr < 0 || rcr > 100) {
    throw new Error("rcrFromSeller 必须是 0~100 之间的百分比（卖家分佣比例）");
  }
  if (args?.datasetChargeRatio !== undefined && args?.datasetChargeRatio !== null) {
    const dcr = Number(args.datasetChargeRatio);
    if (!Number.isFinite(dcr) || dcr < 0 || dcr > 100) {
      throw new Error("datasetChargeRatio 必须是 0~100 之间的百分比");
    }
  }
  // 草案阶段还没打包目录：目录发布最终是 zip，单文件按后缀推断
  const pattern =
    String(args?.pattern ?? "").trim() ||
    (fs.statSync(source).isDirectory() ? "zip" : inferPattern(source));
  const controllable = normalizeControllable(args);
  const domainBase = getDomainBackendUrl?.();
  const managerBase = getDsboxManagerUrl?.();
  const kmsBase = getKmsUrl?.();
  if (controllable) {
    const missing = [
      !domainBase && "domainBackendUrl",
      !managerBase && "dsboxManagerUrl",
      !kmsBase && "kmsUrl",
    ].filter(Boolean);
    if (missing.length) {
      throw new Error(
        `安全可控发布缺少配置：${missing.join(" / ")}（在配置里补齐后再试；公开交付不需要这些）`,
      );
    }
  }
  const auditType = Number(args?.auditType ?? 0) === 1 ? 1 : 0;
  const customServer = auditType === 1;
  const serverUrl = customServer ? String(args?.serverUrl ?? "").trim() : "";
  const serverPublicKeyRaw = customServer ? String(args?.serverPublicKey ?? "").trim() : "";
  if (customServer && (!serverUrl || !serverPublicKeyRaw)) {
    throw new Error("auditType=1（自有服务器审计）需要同时给 serverUrl 和 serverPublicKey");
  }

  // 封面：本地文件必须真的存在（站点强制至少一张，缺了执行阶段一定失败）
  const coverItems = (Array.isArray(args?.covers) && args.covers.length
    ? args.covers
    : args?.cover
      ? [args.cover]
      : []
  )
    .map((x) => String(x ?? "").trim())
    .filter(Boolean);
  const covers = [];
  for (const c of coverItems) {
    if (/^https?:\/\//i.test(c)) {
      covers.push({ kind: "url", value: c });
    } else if (fs.existsSync(c)) {
      // 只收图片扩展名：防止把私钥/配置/压缩包之类误当封面传到站点公开图床
      const ext = path.extname(c).toLowerCase();
      if (![".png", ".jpg", ".jpeg", ".webp", ".gif"].includes(ext)) {
        throw new Error(`封面只支持 png / jpg / jpeg / webp / gif（当前：${c}）`);
      }
      const st = fs.statSync(c);
      if (st.size > 10 * 1024 * 1024) throw new Error(`封面文件过大（上限 10MB）：${c}`);
      covers.push({ kind: "file", value: c, bytes: st.size });
    } else {
      throw new Error(`封面文件不存在：${c}`);
    }
  }
  if (!covers.length) {
    throw new Error("缺少封面：数据集至少需要一张封面（cover 或 covers，本地图片路径或 https 地址）");
  }

  const coversDigest = fingerprintCovers(covers);

  // —— 2. 账号自检（只读）：没登录/没 keystore 现在就说，别等执行到一半
  const info = await client.getUserInfo(signal);
  if (!info?.privateKey) throw new Error("用户 keystore 为空：请先在典枢网站完成钱包初始化");
  if (!info?.userNo) throw new Error("用户信息缺少 userNo");

  // —— 3. 审计公钥 + 评估算法（都只读）
  const api = createPublishApi({ getApiBase, getToken: () => client.getToken(), fetchImpl, log });
  let pkey = customServer ? barePkey(serverPublicKeyRaw) : barePkey(args?.pkey);
  let pkeySource = customServer ? "自有服务器公钥" : args?.pkey ? "入参 pkey" : "";
  if (!pkey) {
    const algorithms = await api.getAlgorithmList(signal);
    pkey = barePkey(algorithms?.[0]?.publicKey);
    pkeySource = "托管算法列表第一条";
  }
  if (!pkey) {
    throw new Error("没有可用的托管算法公钥（/data/trusteeship/list 返回为空），无法生成审计参数");
  }

  // 过滤平台内部占位条目（algorithmName 为空），只留真正能跑的评估程序
  const securityLevel = controllable ? "SL_SECURED" : "SL_PERMISSIVE";
  const assessList = (await api.getAssessmentAlgorithm(pattern, securityLevel, signal)).filter(
    (a) => a && (a.algorithmName || a.name),
  );
  const wanted = Number(args?.algorithmId ?? 0);
  const picked = wanted ? assessList.find((a) => Number(a.id) === wanted) : assessList[0];
  if (!picked?.hash) {
    const available = assessList.map((a) => `${a.id}:${a.algorithmName}`).join(" / ") || "无";
    throw new Error(
      wanted
        ? `评估算法 ${wanted} 不可用（文件类型 ${pattern} 的可用算法：${available}）`
        : `文件类型 ${pattern} 没有可用的评估算法（后端未配置该类文件的评估程序），无法发布。可用：${available}`,
    );
  }
  // 主审计参数的算法 hash 固定是平台全局「下载型」主算法（与站点 initGlobals 一致）
  const mainAlgorithmList = await api.getAssessmentAlgorithm("download", undefined, signal);
  const mainAlgorithmHash = String(mainAlgorithmList?.[0]?.hash || picked.hash);
  // 附属评估算法：用户点名的那几个必须真的存在，否则执行时才静默丢掉的会是一份「少评了」的数据
  const estimateIds = Array.isArray(args?.estimateAlgorithmIds)
    ? args.estimateAlgorithmIds.map((x) => Number(x)).filter((x) => Number.isFinite(x))
    : [];
  const estimateAlgorithms = estimateIds.map((id) => {
    const a = assessList.find((x) => Number(x.id) === id);
    if (!a?.hash) throw new Error(`评估算法 ${id} 不可用（pattern=${pattern}），请重新选择`);
    return { id: Number(a.id), name: String(a.name ?? a.algorithmName ?? ""), hash: String(a.hash) };
  });

  // —— 4. 安全可控：只读查一次安全域（有则复用，无则标「将新建」，真正建域留到执行阶段）
  let domain = null;
  if (controllable) {
    const services = createDomainServices({
      getDomainBackendUrl: () => domainBase,
      getDsboxManagerUrl: () => managerBase,
      getKmsUrl: () => kmsBase,
      getToken: () => client.getToken(),
      fetchImpl,
      log,
    });
    const existing = await services.getDianshuDomain(signal);
    domain = existing
      ? { domainCode: existing.domainCode, isNewlyCreated: false, domainPubKey: existing.domainPubKey }
      : { domainCode: "", isNewlyCreated: true, domainPubKey: "" };
  }

  // —— 5. 源快照 + 体积估算
  const snap = snapshotSource(source);
  const sealedBytes = estimateSealedSize(snap.bytes);

  // —— 6. 生成确认码 + 草案落盘
  const confirmCode = generateConfirmCode();
  const draft = {
    version: 1,
    draftId: generateDraftId(),
    codeHash: hashCode(confirmCode),
    createdAt: Date.now(),
    expiresAt: Date.now() + DRAFT_TTL_MS,
    source,
    sourceType: snap.sourceType,
    fileCount: snap.fileCount,
    plainBytes: snap.bytes,
    sealedBytesEstimate: sealedBytes,
    snapshotDigest: snap.digest,
    coversDigest,
    coverItems: covers,
    // 原始入参原样存下来：确认时按这一份执行，避免「审的和发的不是一回事」
    args: {
      ...args,
      source,
      name,
      price,
      pattern,
      // 审过的是哪个算法、哪个 PKEY，就按这个发：执行阶段不再重新挑
      pkey,
      algorithmId: Number(picked.id ?? 0),
      algorithmHash: mainAlgorithmHash,
      ...(estimateAlgorithms.length ? { estimateAlgorithmIds: estimateAlgorithms.map((a) => a.id) } : {}),
      // 归一化后的封面（去掉空串），执行侧与草案侧看到的是同一份
      covers: covers.map((c) => c.value),
      // 目录打包后再校验一次快照用
      __expectDigest: snap.digest,
    },
  };
  const saved = saveDraft({ getOutputDir, draft });
  log(`发布草案已生成：${saved.draftId}`);

  return {
    draftId: saved.draftId,
    confirmCode,
    createdAt: draft.createdAt,
    expiresAt: draft.expiresAt,
    file: saved.file,
    summary: {
      // 审草案的人需要知道「这是往哪个环境发」，测试/生产切错是最贵的失误
      env: { api: String(getApiBase?.() ?? ""), dos: String(getDosBase?.() ?? "") },
      name,
      price,
      pattern,
      description: args?.description ? String(args.description) : "",
      tag: normalizeTags(args?.tag) ?? "",
      descFormat: args?.descFormat === "markdown" ? "markdown" : "html",
      covers,
      source,
      sourceType: snap.sourceType,
      fileCount: snap.fileCount,
      plainBytes: snap.bytes,
      sealedBytesEstimate: sealedBytes,
      controllable,
      securityLevel: controllable ? "SL_SECURED" : "SL_PERMISSIVE",
      auditType,
      auditMode: customServer ? "自有服务器审计" : "平台审计",
      serverUrl,
      serverPublicKey: shortKey(serverPublicKeyRaw),
      pkey: shortKey(pkey),
      pkeySource,
      algorithm: { id: Number(picked.id ?? 0), name: String(picked.name ?? picked.algorithmName ?? ""), hash: String(picked.hash) },
      estimateAlgorithms,
      domain,
      rcrFromSeller: Number(args?.rcrFromSeller ?? 0) || 0,
      // null / 不传都按「不设置」展示，避免草案里出现一个假的 0%
      datasetChargeRatio:
        args?.datasetChargeRatio === undefined || args?.datasetChargeRatio === null
          ? null
          : Number(args.datasetChargeRatio) || 0,
    },
  };
}

/**
 * 第二段：凭草案 id + 确认码执行真正的发布。
 *
 * 三道闸：
 *   1. 草案必须存在且未过期（默认 30 分钟）；
 *   2. 确认码必须与草案里存的哈希一致；
 *   3. 源数据快照必须没变（改了就得重新出草案，审过的才作数）。
 * 核销是原子的：同一份草案只能执行一次，连点也不会重复发布。
 *
 * @param {object} deps 与 publishData 相同（需 getOutputDir）
 * @param {{draftId:string, confirmCode:string}} p
 * @returns {Promise<object>} 发布结果（含 draftId）
 */
/**
 * 草案所依据的东西是否还是原样（源数据 + 封面）。
 *
 * 抽出来是为了「先验后烧」：核销之前先验一遍，被改动就原地拒绝、草案还能用；
 * 核销之后再验一遍，防止验完到执行之间被改（时间窗尽量窄）。
 *
 * @param {object} draft 草案
 * @throws {Error} 源或封面变了
 */
function assertDraftUnchanged(draft) {
  const now = snapshotSource(draft.source);
  if (now.digest !== draft.snapshotDigest) {
    throw new Error(
      "源数据在生成草案后发生了变化（文件内容/大小/修改时间不同），请重新生成草案并重新审核后再发布",
    );
  }
  // 封面也是审核内容的一部分：草案里是这张，确认时不能换成另一张
  if (draft.coversDigest && fingerprintCovers(draft.coverItems ?? []) !== draft.coversDigest) {
    throw new Error("封面在生成草案后发生了变化，请重新生成草案并重新审核后再发布");
  }
}

export async function publishFromDraft(deps, { draftId, confirmCode } = {}) {
  const { getOutputDir = () => "", log = () => {} } = deps;

  // 核销前先体检：源/封面被改过就直接拒绝，别把草案白白烧成 .running
  const peek = loadDraft({ getOutputDir, draftId });
  if (!peek) throw new Error("发布草案不存在或已过期（默认 30 分钟），请重新生成草案再确认");
  assertDraftUnchanged(peek.draft);

  // 密钥自检：keystore / KMS 口令 / 用户公钥任何一环坏了，都在核销之前暴露。
  // 以前这类错误要等到 publishData 里封装阶段才炸，草案已被烧成 .running，
  // 用户修好之后连重试都做不了——这道闸就是防这个。
  await resolveUserKeys({ client: deps.client, kms: deps.kms, log, signal: deps.signal });

  const { draft, runningFile } = claimDraft({ getOutputDir, draftId, confirmCode });
  // 核销后再验一遍（确认码验过才走到这里）
  assertDraftUnchanged(draft);

  log(`草案 ${draftId} 已确认，开始发布：${draft.source}`);
  // 注意：publishData 失败时故意保留 .running 文件——那次执行可能已经建了数据集，
  // 不能再让同一份草案重放，需要重新出草案（人工去网站确认状态）。
  const result = await publishData(deps, draft.args);
  discardDraft(runningFile);
  return { ...result, draftId };
}

/**
 * 上架 / 下架已发布的数据集。
 *
 * 站点行为（与 myData 列表页一致）：
 * - 下架：`/system/dataset/delist`，立即生效，市场不可见；
 * - 上架：先取详情、再 `save`（带 id）重新提交，状态变「待审核」，
 *   审核通过后自动上架，不是立即恢复。
 * 这里把「取详情 + 前置状态校验」都收在 API 层，工具层只负责文案。
 *
 * @param {object} deps
 * @param {object} deps.client  站点 client（取 token）
 * @param {() => string} deps.getApiBase  主站地址
 * @param {Function} [deps.fetchImpl]  注入 fetch（测试用）
 * @param {(msg:string)=>void} [deps.log]
 * @param {number} datasetId
 * @param {"offline"|"online"} action
 * @param {AbortSignal} [signal]
 * @returns {Promise<{datasetId:number, action:string}>}
 */
export async function setDatasetListing(deps, datasetId, action, signal) {
  const { client, getApiBase, fetchImpl, log = () => {} } = deps;
  const api = createPublishApi({ getApiBase, getToken: () => client.getToken(), fetchImpl, log });
  const id = Number(datasetId);
  if (!Number.isInteger(id) || id <= 0) {
    throw new Error("datasetId 必须是正整数（可在 dianshu_search scope=mine 的结果里查到）");
  }
  if (action === "offline") {
    await api.delistDataset(id, signal);
    return { datasetId: id, action };
  }
  if (action === "online") {
    await api.relistDataset(id, signal);
    return { datasetId: id, action };
  }
  if (action === "delete") {
    await api.deleteDataset(id, signal);
    return { datasetId: id, action };
  }
  throw new Error(`未知操作：${action}（只支持 offline / online / delete）`);
}

/**
 * 编辑数据集 · 第一步：出草案（只读，绝不提交）。
 *
 * 与发布同款的两段式闸门：编辑会触发重新审核（实测状态 1→3），属于
 * 「用户必须看过再放行」的操作。这一步取线上详情做基线，把「哪个字段
 * 从什么改成什么」摆出来，配 6 位确认码落盘；确认执行见 editDatasetFromDraft。
 *
 * v0.11.2-dianshu_dataset_edit
 *
 * @param {object} deps
 * @param {object} deps.client 站点 client（取 token）
 * @param {() => string} deps.getApiBase 主站地址
 * @param {Function} [deps.fetchImpl] 注入 fetch（测试用）
 * @param {(msg:string)=>void} [deps.log]
 * @param {() => string} [deps.getOutputDir] 草案落盘目录
 * @param {object} args 用户入参：datasetId 必填，其余全可选
 * @returns {Promise<{draftId:string, confirmCode:string, summary:object}>}
 */
export async function prepareEditDataset(deps, args = {}) {
  const {
    client, getApiBase, fetchImpl, log = () => {},
    getOutputDir = () => "", signal,
  } = deps;
  const api = createPublishApi({ getApiBase, getToken: () => client.getToken(), fetchImpl, log });

  const id = Number(args.datasetId);
  if (!Number.isInteger(id) || id <= 0) {
    throw new Error("datasetId 必须是正整数（先用 dianshu_search scope=mine 查到要编辑的数据集 ID）");
  }
  // 至少要改一个字段，空编辑也会触发重审，没意义
  const touched = ["datasetName", "price", "tag", "description", "imageUrls", "rcrFromSeller"].filter(
    (k) => args[k] !== undefined && args[k] !== null && args[k] !== "" &&
      !(Array.isArray(args[k]) && args[k].length === 0),
  );
  if (!touched.length) {
    throw new Error("没有任何要修改的字段（datasetName / price / tag / description / imageUrls / rcrFromSeller 至少给一个）");
  }

  // 字段校验与 Go 侧 service.EditDataset 同规则
  if (args.datasetName != null && !String(args.datasetName).trim()) {
    throw new Error("datasetName 不能改成空串；不改名就别传这个字段");
  }
  if (args.price != null) {
    const p = Number(args.price);
    if (!Number.isFinite(p) || p < 0.1) throw new Error(`price 最小 0.1 元（站点同规则），收到 ${args.price}`);
  }
  let tag;
  if (args.tag != null && args.tag !== "") tag = normalizeTags(args.tag);
  if (args.description != null && String(args.description) === "") {
    throw new Error("description 不能改成空串；不改说明就别传这个字段");
  }
  if (args.descFormat != null && !["html", "markdown"].includes(args.descFormat)) {
    throw new Error(`descFormat 只支持 html / markdown，收到 ${JSON.stringify(args.descFormat)}`);
  }
  if (args.rcrFromSeller != null) {
    const r = Number(args.rcrFromSeller);
    if (!Number.isFinite(r) || r < 0 || r > 90) throw new Error(`rcrFromSeller 取值范围 0~90（站点同规则），收到 ${args.rcrFromSeller}`);
  }
  // 封面：URL 或本地图片路径都收；本地文件在确认阶段上传图床（与发布一致）
  const covers = [];
  for (const c of Array.isArray(args.imageUrls) ? args.imageUrls : []) {
    const v = String(c ?? "").trim();
    if (!v) continue;
    if (/^https?:\/\//i.test(v)) {
      covers.push({ kind: "url", value: v });
      continue;
    }
    if (!fs.existsSync(v)) throw new Error(`第 ${covers.length + 1} 张封面既不是 URL 也不是存在的本地文件：${v}`);
    covers.push({ kind: "file", value: v, bytes: fs.statSync(v).size });
  }
  if (Array.isArray(args.imageUrls) && args.imageUrls.length && !covers.length) {
    throw new Error("imageUrls 里没有一个有效封面");
  }

  const detail = await api.getMyDatasetDetail(id, signal);
  const status = Number(detail.datasetStatus);
  // 审核中的数据改了对审核结果没意义（api.editDataset 里还会拦一道，这里提前拒绝出草案）
  if (status === DATASET_STATUS.PENDING) {
    throw new Error("数据集正在审核中，不能编辑；请等审核结束后再出草案");
  }

  const confirmCode = generateConfirmCode();
  const draft = {
    version: 1,
    type: "edit",
    draftId: generateDraftId(),
    codeHash: hashCode(confirmCode),
    createdAt: Date.now(),
    expiresAt: Date.now() + DRAFT_TTL_MS,
    datasetId: id,
    coversDigest: fingerprintCovers(covers),
    coverItems: covers,
    // 审的是什么就执行什么：确认阶段只读这份归一化后的改动集
    args: {
      datasetId: id,
      ...(args.datasetName != null && String(args.datasetName).trim() ? { datasetName: String(args.datasetName).trim() } : {}),
      ...(args.price != null ? { price: Number(args.price) } : {}),
      ...(tag != null ? { tag } : {}),
      ...(args.description != null && String(args.description) !== "" ? { description: String(args.description) } : {}),
      ...(args.descFormat != null ? { descFormat: args.descFormat } : {}),
      ...(args.rcrFromSeller != null ? { rcrFromSeller: Number(args.rcrFromSeller) } : {}),
      // 本地封面在确认时才上传，草案里存的是原路径（fingerprintCovers 已防被换图）
      ...(covers.length ? { coverItems: covers } : {}),
    },
  };
  const saved = saveDraft({ getOutputDir, draft });
  log(`编辑草案已生成：${saved.draftId}（数据集 ${id}）`);

  const clip = (s, n = 80) => {
    const str = String(s ?? "");
    return str.length > n ? `${str.slice(0, n)}…（共 ${str.length} 字）` : str;
  };
  const changes = [];
  const push = (field, label, from, to) => changes.push({ field, label, from, to });
  if (draft.args.datasetName != null) push("datasetName", "名称", detail.datasetName, draft.args.datasetName);
  if (draft.args.price != null) push("price", "价格", `¥${detail.price}`, `¥${draft.args.price}`);
  if (draft.args.tag != null) push("tag", "标签", detail.tag || "（无）", draft.args.tag);
  if (draft.args.description != null) {
    push("description", "说明", clip(detail.description), clip(draft.args.description));
    push("descFormat", "说明格式", detail.descFormat || "（未标注）",
      draft.args.descFormat ?? "按正文形态自动判定");
  } else if (draft.args.descFormat != null) {
    push("descFormat", "说明格式", detail.descFormat || "（未标注）", draft.args.descFormat);
  }
  if (covers.length) {
    const cur = (Array.isArray(detail.imageList) ? detail.imageList : []).map((i) => i.imageUrl).join("；") || "（无）";
    const next = covers.map((c) => (c.kind === "file" ? `${c.value}（本地 ${c.bytes ?? "?"} B，确认时上传图床）` : c.value)).join("；");
    push("imageList", "封面", clip(cur, 100), clip(next, 160));
  }
  if (draft.args.rcrFromSeller != null) push("rcrFromSeller", "卖家佣金%", detail.rcrFromSeller ?? "（未设置）", draft.args.rcrFromSeller);

  return {
    draftId: saved.draftId,
    confirmCode,
    createdAt: draft.createdAt,
    expiresAt: draft.expiresAt,
    file: saved.file,
    summary: {
      env: { api: String(getApiBase?.() ?? "") },
      datasetId: id,
      datasetName: detail.datasetName,
      statusLabel: datasetStatusLabel(status),
      pattern: detail.pattern,
      changes,
    },
  };
}

/**
 * 编辑数据集 · 第二步：凭草案与确认码真正提交。
 *
 * @param {object} deps 同 prepareEditDataset
 * @param {{draftId:string, confirmCode:string}} p
 * @returns {Promise<object>} save 返回的 data（datasetId / datasetCode / reChainFlag…）
 */
export async function editDatasetFromDraft(deps, { draftId, confirmCode } = {}) {
  const {
    client, getApiBase, fetchImpl, log = () => {},
    getOutputDir = () => "", signal,
  } = deps;

  const peek = loadDraft({ getOutputDir, draftId });
  if (!peek) throw new Error("编辑草案不存在或已过期（默认 30 分钟），请重新生成草案再确认");
  if (peek.draft.type !== "edit") throw new Error("这份草案不是编辑草案（可能是发布草案），请核对 draftId");
  // 封面被换过就拒绝：审的图和执行必须一致（本地文件内容也按指纹比对）
  if (peek.draft.coversDigest && fingerprintCovers(peek.draft.coverItems ?? []) !== peek.draft.coversDigest) {
    throw new Error("封面在生成草案后发生了变化，请重新生成草案并重新审核");
  }

  const { draft, runningFile } = claimDraft({ getOutputDir, draftId, confirmCode });
  const api = createPublishApi({ getApiBase, getToken: () => client.getToken(), fetchImpl, log });

  // 本地封面先上传图床换成 URL（与发布确认阶段同款处理）
  let imageUrls;
  if (Array.isArray(draft.args.coverItems) && draft.args.coverItems.length) {
    imageUrls = [];
    for (const c of draft.args.coverItems) {
      imageUrls.push(c.kind === "url" ? c.value : await api.uploadFile(c.value, signal));
    }
  }

  log(`编辑草案 ${draftId} 已确认，提交数据集 ${draft.args.datasetId}`);
  // 执行失败时故意保留 .running：save 可能已经生效（重审已触发），
  // 同一份草案不能重放，需要重新出草案（去网站确认当前状态）。
  const result = await api.editDataset(
    draft.args.datasetId,
    { ...draft.args, imageUrls },
    signal,
  );
  discardDraft(runningFile);
  return { ...(result ?? {}), draftId, datasetId: draft.args.datasetId };
}
