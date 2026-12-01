/**
 * 数据分析与探查：格式识别、CSV 解析、列统计、SQLite 内存库 SQL 查询。
 * Data analysis & profiling: format detection, CSV parsing, column stats,
 * and read-only SQL over downloaded files via the built-in node:sqlite.
 *
 * 设计取舍 / design notes:
 *  - 零依赖：CSV 手写解析（RFC4180 子集），SQL 用 Node 内置 SQLite。
 *    Zero deps: hand-rolled CSV (RFC4180 subset) + node:sqlite for SQL.
 *  - 所有表列一律 TEXT 存原值，避免类型猜测失真；聚合时 SQL 里用 CAST()。
 *    Columns are stored as TEXT to keep values lossless; CAST in SQL if needed.
 *  - SQL 仅允许只读语句（SELECT/WITH/EXPLAIN/PRAGMA）。
 *    Only read-only SQL statements are allowed.
 *
 * Author: zhyyao
 */
import { Buffer } from "node:buffer";
import fs from "node:fs";
import path from "node:path";

const DEFAULT_PREVIEW_ROWS = 5;
const DEFAULT_MAX_DISTINCT = 50; // 列基数统计上限 / distinct-count cap
const MAX_INSPECT_BYTES = 64 * 1024 * 1024; // 探查采样上限 64MiB

// ---------- 格式识别 ----------
/**
 * 按扩展名+内容猜格式。
 * @param {string} filePath
 * @param {string} [head] 文件开头文本（可选）
 * @returns {"csv"|"tsv"|"json"|"jsonl"|"txt"}
 */
export function detectFormat(filePath, head) {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === ".tsv") return "tsv";
  if (ext === ".csv") return "csv";
  if (ext === ".json") return "json";
  if (ext === ".jsonl" || ext === ".ndjson") return "jsonl";
  if (head) {
    const h = head.trimStart();
    if (h.startsWith("{") || h.startsWith("[")) {
      // 整体能 JSON.parse → json；否则逐行是对象 → jsonl
      try { JSON.parse(h); return "json"; } catch { /* fallthrough */ }
      const lines = h.split(/\r?\n/).filter((l) => l.trim().startsWith("{"));
      if (lines.length) {
        try { JSON.parse(lines[0]); return "jsonl"; } catch { /* not jsonl */ }
      }
    }
    const firstLine = head.split(/\r?\n/, 1)[0];
    if (countOf(firstLine, "\t") >= 1 && countOf(firstLine, ",") <= countOf(firstLine, "\t")) return "tsv";
    if (countOf(firstLine, ",") >= 1) return "csv";
  }
  return "txt";
}
function countOf(s, ch) {
  let n = 0;
  for (let i = s.indexOf(ch); i !== -1; i = s.indexOf(ch, i + 1)) n++;
  return n;
}

// ---------- CSV 解析（RFC4180 子集）----------
/**
 * 解析分隔符分隔文本（支持引号、转义引号、\r\n）。
 * Parse delimited text honoring quoted fields ("") escapes.
 * @param {string} text
 * @param {string} delim 单字符分隔符 / delimiter char
 * @returns {string[][]} 行数组（含表头行）/ rows incl. header
 */
export function parseDelimited(text, delim = ",") {
  const rows = [];
  let row = [];
  let field = "";
  let inQuotes = false;
  const s = text.replace(/^\uFEFF/, ""); // BOM
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (inQuotes) {
      if (ch === '"') {
        if (s[i + 1] === '"') { field += '"'; i++; } // 转义引号
        else inQuotes = false;
      } else field += ch;
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === delim) {
      row.push(field); field = "";
    } else if (ch === "\n") {
      row.push(field); field = ""; rows.push(row); row = [];
    } else if (ch !== "\r") {
      field += ch;
    }
  }
  if (field !== "" || row.length) { row.push(field); rows.push(row); }
  return rows;
}

/** 猜分隔符：取首行里出现最多的候选 / sniff delimiter */
export function sniffDelimiter(text) {
  const line = text.replace(/^\uFEFF/, "").split(/\r?\n/, 1)[0] ?? "";
  let best = ",", bestN = -1;
  for (const d of [",", "\t", ";", "|"]) {
    const n = countOf(line, d);
    if (n > bestN) { best = d; bestN = n; }
  }
  return best;
}

// ---------- JSON 规整 ----------
/**
 * JSON 对象数组 → 行数组（表头=键并集）。
 * JSON array of objects → rectangular rows (header = union of keys).
 * @param {any} parsed
 * @returns {{rows:string[][], note:string}}
 */
export function jsonToRows(parsed) {
  // 统一成对象数组；对象本身 → 单行（键值对表）
  let arr;
  if (Array.isArray(parsed)) arr = parsed;
  else if (parsed && typeof parsed === "object") arr = [parsed];
  else return { rows: [["value"], [String(parsed)]], note: "顶层是标量，已包成单列" };

  const scalars = arr.filter((x) => x === null || typeof x !== "object");
  if (scalars.length === arr.length && arr.length) {
    return { rows: [["value"], ...arr.map((x) => [String(x)])], note: "顶层是标量数组" };
  }
  const header = [];
  const seen = new Set();
  const objs = arr.filter((x) => x && typeof x === "object" && !Array.isArray(x));
  for (const o of objs) for (const k of Object.keys(o)) if (!seen.has(k)) { seen.add(k); header.push(k); }
  const rows = [header];
  for (const o of arr) {
    rows.push(header.map((k) => stringifyCell(k in (o ?? {}) ? o[k] : undefined)));
  }
  return { rows, note: objs.length < arr.length ? `含 ${arr.length - objs.length} 个非标量行已展平为 null` : "" };
}
function stringifyCell(v) {
  if (v === null || v === undefined) return "";
  if (typeof v === "object") return JSON.stringify(v); // 嵌套对象/数组存 JSON 文本
  return String(v);
}

/** JSONL → 行数组 */
export function jsonlToRows(text) {
  const lines = text.replace(/^\uFEFF/, "").split(/\r?\n/).filter((l) => l.trim());
  const parsed = [];
  for (const l of lines) {
    try { parsed.push(JSON.parse(l)); } catch { /* 跳过坏行 */ }
  }
  return jsonToRows(parsed.length ? parsed : []);
}

// ---------- 列统计 ----------
/**
 * 对行数组做列画像。
 * Profile columns of a rectangular table (row 0 = header).
 * @param {string[][]} rows
 * @param {object} [opts] {maxDistinct}
 */
export function profileColumns(rows, opts = {}) {
  const maxDistinct = opts.maxDistinct ?? DEFAULT_MAX_DISTINCT;
  if (!rows.length) return [];
  const header = rows[0];
  const data = rows.slice(1);
  return header.map((name, ci) => {
    let nulls = 0, numLike = 0, boolLike = 0, min, max, sum = 0n, ints = 0n, nCount = 0;
    const distinct = new Set();
    let overflow = false;
    const examples = [];
    for (const r of data) {
      const raw = r[ci];
      const v = raw === undefined ? "" : String(raw).trim();
      if (v === "" || v.toLowerCase() === "null" || v === "\\N") { nulls++; continue; }
      if (distinct.size < maxDistinct) distinct.add(v); else if (!distinct.has(v)) overflow = true;
      if (examples.length < 3 && !examples.includes(v)) examples.push(v);
      if (/^-?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/.test(v)) {
        numLike++; nCount++;
        const f = Number(v);
        if (min === undefined || f < min) min = f;
        if (max === undefined || f > max) max = f;
      } else if (/^(true|false)$/i.test(v)) boolLike++;
    }
    const total = data.length;
    const type = total && numLike / Math.max(1, total - nulls) > 0.8 ? "number"
      : total && boolLike / Math.max(1, total - nulls) > 0.8 ? "boolean" : "text";
    const col = {
      name: name || `column_${ci + 1}`,
      type,
      nulls,
      distinct: overflow ? `${distinct.size}+` : distinct.size,
    };
    if (type === "number" && nCount) { col.min = min; col.max = max; }
    col.examples = examples;
    return col;
  });
}

// ---------- 文件级入口 ----------
/**
 * 读取并探查文件。
 * Read + profile a local file (csv/tsv/json/jsonl/txt).
 * @param {string} filePath
 * @param {object} [opts] {previewRows, maxBytes}
 * @returns {{format:string, path:string, sizeBytes:number, rowCount:number|null,
 *            delimiter?:string, columns:object[], preview:string[][], note:string}}
 */
export function inspectFile(filePath, opts = {}) {
  const previewRows = opts.previewRows ?? DEFAULT_PREVIEW_ROWS;
  const stat = fs.statSync(filePath);
  const cap = opts.maxBytes ?? MAX_INSPECT_BYTES;
  // 只读头部采样，大文件不整读 / sample head only for big files
  const fd = fs.openSync(filePath, "r");
  const readLen = Math.min(stat.size, cap);
  const headBuf = Buffer.alloc(readLen);
  fs.readSync(fd, headBuf, 0, readLen, 0);
  fs.closeSync(fd);
  const head = headBuf.toString("utf8");
  const sampled = stat.size > readLen;

  const format = detectFormat(filePath, head);
  let rows = [];
  let delimiter;
  let note = sampled ? `文件较大，仅探查前 ${fmtBytes(readLen)}` : "";

  if (format === "csv" || format === "tsv") {
    delimiter = format === "tsv" ? "\t" : sniffDelimiter(head);
    if (delimiter === "\t") note += (note ? "；" : "") + "按 TSV 解析";
    rows = parseDelimited(head, delimiter);
    if (format === "csv" && delimiter === "\t") note += (note ? "；" : "") + "检测到实际分隔符为制表符";
  } else if (format === "json") {
    try {
      const parsed = JSON.parse(head);
      rows = jsonToRows(parsed).rows;
      if (!rows.length) rows = [["value"], ["(空 JSON)"]];
    } catch (e) { rows = []; note += (note ? "；" : "") + `JSON 解析失败: ${e.message}`; }
  } else if (format === "jsonl") {
    rows = jsonlToRows(head);
  } else {
    const lines = head.replace(/^\uFEFF/, "").split(/\r?\n/);
    rows = [["line"], ...lines.slice(0, 1000).map((l, i) => [l])];
    if (!note) note = "纯文本，按行预览（最多前 1000 行）";
    return {
      format, path: filePath, sizeBytes: stat.size,
      rowCount: countLines(headBuf, stat.size, lines.length, sampled), columns: [], preview: rows.slice(0, previewRows + 1).map((r) => r), note,
    };
  }

  const columns = profileColumns(rows.length ? rows : [["value"]]);
  const preview = rows.slice(0, previewRows + 1);
  return {
    format, path: filePath, sizeBytes: stat.size,
    rowCount: format === "txt" ? null : Math.max(0, rows.length - 1),
    delimiter, columns, preview, note,
  };
}
function countLines(buf, size, already, sampled) {
  // 未采样时直接数 \n / count \n when fully read
  if (!sampled) {
    let n = 0;
    for (let i = 0; i < buf.length; i++) if (buf[i] === 0x0a) n++;
    return n;
  }
  return already || null;
}

// ---------- SQLite 装载 + 查询 ----------
/**
 * 把若干数据文件装进内存 SQLite。
 * Load data files into an in-memory SQLite DB (all columns TEXT).
 * @param {Array<{name:string, filePath:string}>} files name=表名
 * @param {object} opts {DatabaseSync 注入替身（测试用）, log}
 * @returns {{db:object, tables:Array<{name:string, rowCount:number, columns:string[]}>}}
 */
export function loadToSqlite(files, opts = {}) {
  const { DatabaseSync, log = () => {} } = opts;
  const DB = DatabaseSync ?? require_sqlite().DatabaseSync;
  const db = new DB(":memory:");
  const tables = [];
  for (const f of files) {
    const info = inspectFile(f.filePath, { previewRows: 0, maxBytes: opts.maxBytes });
    if (!info.columns.length) { log(`跳过 ${f.name}：无法解析`); continue; }
    const table = sanitizeIdent(f.name);
    const cols = info.columns.map((c) => sanitizeIdent(c.name));
    db.exec(`CREATE TABLE "${table}" (${cols.map((c) => `"${c}" TEXT`).join(", ")})`);
    // 重新取全部行（previewRows=0 时 inspect 没给数据行——用 rows 再解析一次）
    const rows = tableRowsFromFile(f.filePath, info);
    const stmt = db.prepare(`INSERT INTO "${table}" VALUES (${cols.map(() => "?").join(",")})`);
    let n = 0;
    for (const r of rows.slice(1)) { // 跳过表头
      stmt.run(...cols.map((_, i) => (r[i] === undefined ? null : String(r[i]))));
      n++;
      if (n >= (opts.maxRowsPerTable ?? 500_000)) break;
    }
    tables.push({ name: table, rowCount: n, columns: cols });
  }
  return { db, tables };
}

/** 复用 inspect 的解析逻辑取全表行 / full rows from file per detected format */
function tableRowsFromFile(filePath, info) {
  const text = fs.readFileSync(filePath, "utf8").replace(/^\uFEFF/, "");
  if (info.format === "csv" || info.format === "tsv") return parseDelimited(text, info.delimiter ?? (info.format === "tsv" ? "\t" : ","));
  if (info.format === "json") return jsonToRows(safeParse(text)).rows;
  if (info.format === "jsonl") return jsonlToRows(text);
  return [["line"], ...text.split(/\r?\n/).map((l) => [l])];
}
function safeParse(s) { try { return JSON.parse(s); } catch { return []; } }

/**
 * 只读查询。
 * Run a read-only SQL query. Throws on mutating statements.
 * @param {object} db DatabaseSync 实例
 * @param {string} sql
 * @param {object} [opts] {maxRows}
 */
export function runQuery(db, sql, opts = {}) {
  const maxRows = Math.min(opts.maxRows ?? 200, 5000);
  const first = String(sql).trim().toLowerCase();
  if (!/^(select|with|explain|pragma)/.test(first)) {
    throw new Error("仅支持只读语句（SELECT/WITH/EXPLAIN/PRAGMA）/ read-only SQL only");
  }
  if (/;/.test(first.replace(/pragma[^;]*$/i, ""))) {
    // 允许多语句里最后一个分号——但为安全起见禁止语句拼接注入
    // allow a single trailing semicolon only
    const mid = String(sql).trim().replace(/;\s*$/, "");
    if (mid.includes(";")) throw new Error("不允许多条语句 / multiple statements forbidden");
  }
  const stmt = db.prepare(String(sql));
  const rows = [];
  let truncated = false;
  for (const r of stmt.iterate()) {
    if (rows.length >= maxRows) { truncated = true; break; }
    rows.push(r);
  }
  return { rows, truncated, maxRows };
}

/** 标识符消毒：字母数字下划线中文，首字符非数字 / sanitize SQL identifiers */
export function sanitizeIdent(name) {
  let s = String(name).trim().replace(/[^\p{L}\p{N}_]/gu, "_").replace(/^(\d)/, "_$1");
  if (!s) s = "t";
  return s.slice(0, 64);
}

/** 人类可读体积 / human bytes */
export function fmtBytes(n) {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KiB`;
  if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(2)} MiB`;
  return `${(n / 1024 / 1024 / 1024).toFixed(2)} GiB`;
}

// node:sqlite 是内置模块；单独函数包装以便测试注入替身，
// 且延迟到真正装载 SQL 时才加载（避免插件启动即打出 ExperimentalWarning）。
// node:sqlite is built-in; loaded lazily so plugin start-up stays quiet.
let sqliteModule;
function require_sqlite() {
  if (!sqliteModule) {
    sqliteModule = createRequire(import.meta.url)("node:sqlite");
  }
  return sqliteModule;
}
import { createRequire } from "node:module";
