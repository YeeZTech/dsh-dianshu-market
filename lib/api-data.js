// lib/api-data.js — 数据 API 调用结果落盘
// Data-API result persistence.
//
// 为什么需要它：call_api 的返回可能非常大（模型直接吃会被截断/烧 token），
// 所以每次调用结果按「API 名_时间戳.json」存到 {outputDir}/api-data/，
// 同时把全文返回给调用方。落盘失败只记日志、不影响结果返回。
// Why: API call results can be huge; every result is saved to
// {outputDir}/api-data/{safeName}_{timestamp}.json and the full text is
// still returned. Disk errors are logged, never fatal.

import fs from "node:fs";
import path from "node:path";

/**
 * 计算 api-data 目录。api-data dir = OutputDir + "/api-data".
 * @param {string} outputDir 插件输出根目录 / plugin output root
 * @returns {string} api-data 目录 / the api-data directory
 */
export function apiDataDir(outputDir) {
  return path.join(outputDir, "api-data");
}

/**
 * 把 Date 格式化成本地时间 "20060102_150405"。
 * Format a Date as local "YYYYMMDD_HHMMSS" (local "YYYYMMDD_HHMMSS").
 * @param {Date} d
 * @returns {string}
 */
function stampLocal(d) {
  const p = (n, w = 2) => String(n).padStart(w, "0");
  return (
    `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}` +
    `_${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`
  );
}

/**
 * 文件名清洗：/ \ : * ? " < > | 替换成下划线。
 * Sanitize the API name for filesystem use — same character class as the official client.
 * @param {string} name 原始 API 名 / raw API name
 * @returns {string} 安全名（空名回退 "api"）/ safe name ("api" fallback)
 */
export function safeFileName(name) {
  const cleaned = String(name ?? "").replace(/[/\\:*?"<>|]/g, "_").trim();
  return cleaned || "api";
}

/**
 * 美化结果文本：能按 JSON 解析就 MarshalIndent 两空格；
 * 若解析结果本身是字符串（双重编码），解开再美化一层。
 * Pretty-print the result: JSON.parse → (unwrap double-encoded string) →
 * JSON.stringify with 2-space indent. Anything unparseable is kept verbatim.
 * @param {string} text 原始结果文本 / raw result text
 * @returns {string} 落盘内容 / content to write
 */
export function beautifyResult(text) {
  let content = String(text ?? "");
  try {
    const first = JSON.parse(content);
    if (typeof first === "string") content = first; // 双重编码 unwrap
    const second = JSON.parse(content);
    return JSON.stringify(second, null, 2);
  } catch {
    return content; // 非 JSON 保持原样 / keep as-is
  }
}

/**
 * 保存一次 call_api 的结果。
 * Persist one call_api result. Returns the written path, or null on any
 * failure (failures are logged with `log.warn`, never thrown —
 * where saveAPIData only logs).
 *
 * @param {object} opts
 * @param {string} opts.outputDir 插件输出根目录 / plugin output root
 * @param {string} opts.apiName API 展示名（来自详情，可空）/ display name from detail
 * @param {string} opts.resultText 结果全文 / full result text
 * @param {() => Date} [opts.now] 时钟注入（测试用）/ injectable clock
 * @param {(dir: string, opts: object) => Promise<unknown>} [opts.mkdir] fs.mkdir 注入
 * @param {(file: string, data: string) => Promise<unknown>} [opts.writeFile] fs.writeFile 注入
 * @param {{ warn?: (m: string) => void }} [opts.log] 日志器 / logger
 * @returns {Promise<string|null>} 落盘路径或 null / written path or null
 */
export async function saveAPIData(opts) {
  const {
    outputDir,
    apiName,
    resultText,
    now = () => new Date(),
    mkdir = (d, o) => fs.promises.mkdir(d, o),
    writeFile = (f, data) => fs.promises.writeFile(f, data, "utf8"),
    log = {},
  } = opts ?? {};
  try {
    if (!outputDir) throw new Error("缺少 outputDir");
    const dir = apiDataDir(outputDir);
    await mkdir(dir, { recursive: true });
    const file = path.join(dir, `${safeFileName(apiName)}_${stampLocal(now())}.json`);
    await writeFile(file, beautifyResult(resultText));
    return file;
  } catch (err) {
    // 落盘失败只 warn，结果照常返回。
    // 落盘失败只记日志，结果照常返回。
    (log.warn ?? log.log ?? console.warn)?.(`保存 API 结果失败: ${err?.message ?? err}`);
    return null;
  }
}
