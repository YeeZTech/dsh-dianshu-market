/**
 * 发布草案的落盘存储（两段式发布的第一段）。
 * On-disk store for publish drafts (stage one of the two-step publish flow).
 *
 * 为什么要有这一层：
 * 发布是不可撤销的（会真的建数据集、真的上链、真的开始收钱），所以插件不允
 * 许「一次调用直接发出去」。每次发布必须先产出一份草案（人可读的参数摘要 +
 * 一个 6 位确认码），用户看过、明确同意之后，再带着确认码调用确认接口执行。
 *
 * 草案存哪儿：<outputDir>/publish-drafts/<draftId>.json
 * 确认码明文不落盘，只存 sha256；这样配置文件被人看到也拿不到确认码。
 *
 * 生命周期：
 *   .json      草案待确认
 *   .running   已核销、正在执行（防止重复执行；成功删除，失败保留供排查）
 * 过期（默认 30 分钟）后自动作废，必须重新出草案（避免「三天前的草案」被误发）。
 *
 * Author: zhyyao
 */
import { createHash, createHmac, randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/** 草案默认有效期：30 分钟 */
export const DRAFT_TTL_MS = 30 * 60 * 1000;

/**
 * 确认码字符集：去掉了容易看错的 0/O、1/I，只剩 32 个字符。
 * 用户是照着屏幕手抄/口述的，能不歧义就别歧义。
 */
const CODE_ALPHABET = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";

/**
 * 生成 6 位确认码。
 * @returns {string}
 */
export function generateConfirmCode() {
  const buf = randomBytes(6);
  let out = "";
  for (let i = 0; i < 6; i++) out += CODE_ALPHABET[buf[i] % CODE_ALPHABET.length];
  return out;
}

/**
 * 生成草案 id（16 字节随机 hex，URL/文件名都安全）。
 * @returns {string}
 */
export function generateDraftId() {
  return randomBytes(16).toString("hex");
}

/**
 * 确认码哈希：只存哈希，不存明文。
 * @param {string} code
 * @returns {string}
 */
export function hashCode(code) {
  return createHash("sha256").update(String(code ?? "").trim().toUpperCase(), "utf8").digest("hex");
}

/**
 * 草案目录：优先用配置的输出目录，没配就落到系统临时目录。
 * @param {() => string} [getOutputDir]
 * @returns {string}
 */
export function draftDir(getOutputDir = () => "") {
  const base = String(getOutputDir?.() ?? "").trim();
  const root = base || path.join(os.tmpdir(), "dianshu-market");
  return path.join(root, "publish-drafts");
}

/**
 * 草案签名用的本机密钥文件。
 *
 * 单存一个 sha256(确认码) 并不构成保护：6 位码只有约 30 bit 空间，拿到文件就能
 * 离线枚举。这里用一份 0600 的本机随机密钥给整份草案做 HMAC——草案被手改或
 * 伪造（例如偷偷换掉 source / 塞一个外部 dosUrl）在加载时就会被识破。
 *
 * @param {() => string} [getOutputDir]
 * @returns {string} 密钥文件路径
 */
function keyFile(getOutputDir) {
  const dir = path.dirname(draftDir(getOutputDir));
  return path.join(dir, ".publish-draft-key");
}

/**
 * 读本机签名密钥（不存在就生成一份）。
 * @param {() => string} [getOutputDir]
 * @returns {Buffer}
 */
function readKey(getOutputDir) {
  const file = keyFile(getOutputDir);
  try {
    const hex = fs.readFileSync(file, "utf8").trim();
    if (/^[a-f0-9]{64}$/i.test(hex)) return Buffer.from(hex, "hex");
  } catch {
    /* 没有就新建 */
  }
  ensureDir(path.dirname(file));
  const key = randomBytes(32);
  fs.writeFileSync(file, key.toString("hex"), { encoding: "utf8", mode: 0o600 });
  return key;
}

/**
 * 给草案内容算 HMAC。
 * @param {object} body 不含 sig 的草案对象
 * @param {() => string} [getOutputDir]
 * @returns {string}
 */
function signDraft(body, getOutputDir) {
  return createHmac("sha256", readKey(getOutputDir)).update(JSON.stringify(body), "utf8").digest("hex");
}

/**
 * 确保草案目录存在。
 * @param {string} dir
 */
function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
}

/**
 * 落盘一份草案。
 *
 * @param {object} p
 * @param {() => string} [p.getOutputDir]
 * @param {object} p.draft 草案内容（不含确认码明文）
 * @returns {{draftId:string, file:string}} 草案 id 与文件路径
 */
export function saveDraft({ getOutputDir, draft }) {
  const dir = draftDir(getOutputDir);
  ensureDir(dir);
  const draftId = String(draft.draftId || generateDraftId());
  const file = path.join(dir, `${draftId}.json`);
  const body = { ...draft, draftId };
  // 整份草案带 HMAC：手改 source / 偷偷塞 dosUrl 之类，加载时就会被拒
  const signed = { ...body, sig: signDraft(body, getOutputDir) };
  // 0600：草案里有源路径、价格、公钥等，别让同机其他用户随便读
  fs.writeFileSync(file, JSON.stringify(signed, null, 2), { encoding: "utf8", mode: 0o600 });
  return { draftId, file };
}

/**
 * 读一份草案。
 *
 * 过期即作废：顺手把文件删掉，避免目录里堆一堆没用的草案。
 *
 * @param {object} p
 * @param {() => string} [p.getOutputDir]
 * @param {string} p.draftId
 * @returns {{draft:object, file:string}|null} 不存在或过期返回 null
 */
export function loadDraft({ getOutputDir, draftId }) {
  const id = String(draftId ?? "").trim();
  // 只接受 32 位 hex：防止 ../ 之类的路径穿越
  if (!/^[a-f0-9]{32}$/i.test(id)) return null;
  const dir = draftDir(getOutputDir);
  const file = path.join(dir, `${id}.json`);
  if (!fs.existsSync(file)) return null;
  let draft;
  try {
    draft = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
  // 验签：没有签名或签名对不上 = 被改过/不是本机出的草案，直接作废
  const sig = draft.sig;
  const body = { ...draft };
  delete body.sig;
  if (!sig || sig !== signDraft(body, getOutputDir)) {
    try {
      fs.rmSync(file, { force: true });
    } catch {
      /* 删不掉也不影响判定 */
    }
    return null;
  }
  if (Number(draft.expiresAt) <= Date.now()) {
    // 过期了：删掉，免得以后被误用
    try {
      fs.rmSync(file, { force: true });
    } catch {
      /* 删不掉也不影响判定 */
    }
    return null;
  }
  return { draft, file };
}

/**
 * 核销一份草案：校验确认码 → 原子改名占用 → 返回草案内容。
 *
 * 先占用再执行，是为了防重复执行：同一份草案只能被执行一次，
 * 即使连点两次也只会有一个进程拿到 .running 文件。
 *
 * @param {object} p
 * @param {() => string} [p.getOutputDir]
 * @param {string} p.draftId
 * @param {string} p.confirmCode 用户确认后回传的 6 位码
 * @returns {{draft:object, runningFile:string, file:string}}
 * @throws {Error} 草案不存在/已过期/已执行/确认码不对
 */
export function claimDraft({ getOutputDir, draftId, confirmCode }) {
  const loaded = loadDraft({ getOutputDir, draftId });
  if (!loaded) {
    throw new Error("发布草案不存在或已过期（默认 30 分钟），请重新生成草案再确认");
  }
  const { draft, file } = loaded;
  if (draft.codeHash !== hashCode(confirmCode)) {
    // 限制试错次数：确认码只有 30 bit，放任狂试等于没有闸门
    const fails = Number(draft.codeFails ?? 0) + 1;
    if (fails >= 5) {
      try {
        fs.rmSync(file, { force: true });
      } catch {
        /* 删不掉也不影响判定 */
      }
      throw new Error("确认码连续输错 5 次，这份草案已作废；请重新生成草案");
    }
    const body = { ...draft, codeFails: fails };
    delete body.sig;
    fs.writeFileSync(file, JSON.stringify({ ...body, sig: signDraft(body, getOutputDir) }, null, 2), {
      encoding: "utf8",
      mode: 0o600,
    });
    throw new Error(
      `确认码不正确：请把草案里给出的 6 位确认码原样传入（大小写不敏感；还剩 ${5 - fails} 次机会）`,
    );
  }
  const runningFile = file.replace(/\.json$/, ".running");
  try {
    // rename 在同目录内是原子的：抢不到说明已被执行过
    fs.renameSync(file, runningFile);
  } catch {
    throw new Error("这份草案已经执行过或正在执行，不能重复发布（请重新生成草案）");
  }
  return { draft, file, runningFile };
}

/**
 * 执行成功后清理草案文件（.running 一起删）。
 * @param {string} runningFile
 */
export function discardDraft(runningFile) {
  try {
    fs.rmSync(runningFile, { force: true });
  } catch {
    /* 清理失败不影响结果 */
  }
}
