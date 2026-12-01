/**
 * 下载工作区：outputDir 的登记簿与文件索引。
 * Download workspace: registry + file index under the output directory.
 *
 * 在 outputDir 维护 .dianshu-workspace.json，记录每次下载
 * {taskCode, outPath, size, blocks, at}；分析类工具凭它把「任务编码」
 * 解析成本地文件路径。所有解析都限制在 outputDir 内（绝对路径除外），
 * 防止模型传入 ../.. 乱翻文件系统。
 *
 * A JSON ledger maps task codes to downloaded files; path resolution is
 * sandboxed to the output directory unless an absolute path is supplied.
 *
 * Author: zhyyao
 */
import fs from "node:fs";
import path from "node:path";

export const LEDGER_FILE = ".dianshu-workspace.json";

/**
 * @param {object} deps {getOutputDir: () => string}
 */
export function createWorkspace({ getOutputDir }) {
  const ledgerPath = () => path.join(getOutputDir(), LEDGER_FILE);

  /** 读登记簿（坏文件视作空）/ load ledger, tolerate corruption */
  function load() {
    try {
      const j = JSON.parse(fs.readFileSync(ledgerPath(), "utf8"));
      return Array.isArray(j?.downloads) ? j : { downloads: [] };
    } catch {
      return { downloads: [] };
    }
  }
  function save(j) {
    fs.mkdirSync(getOutputDir(), { recursive: true });
    fs.writeFileSync(ledgerPath(), JSON.stringify(j, null, 2));
  }

  return {
    /** 登记一次下载 / record a completed download */
    record(entry) {
      const j = load();
      j.downloads = j.downloads.filter((d) => d.taskCode !== entry.taskCode); // 同任务覆盖
      j.downloads.unshift({ ...entry, at: new Date().toISOString() });
      j.downloads = j.downloads.slice(0, 200); // 台账上限
      save(j);
      return j.downloads[0];
    },
    /** 按任务编码查最近一次下载 / lookup by task code */
    find(taskCode) {
      return load().downloads.find((d) => d.taskCode === String(taskCode)) ?? null;
    },
    /** 全部台账 / all entries */
    entries: () => load().downloads,
    /** 删除台账（可只删某任务）/ forget entries */
    forget(taskCode) {
      const j = load();
      const before = j.downloads.length;
      j.downloads = taskCode ? j.downloads.filter((d) => d.taskCode !== String(taskCode)) : [];
      save(j);
      return before - j.downloads.length;
    },
    /**
     * 把用户/模型给的路径解析成绝对路径。
     * 相对名只在 outputDir 内查找；含 `..` 的相对路径直接拒绝。
     */
    resolve(nameOrPath) {
      const out = getOutputDir();
      if (path.isAbsolute(nameOrPath)) return nameOrPath;
      const s = String(nameOrPath || "");
      if (s.split(/[/\\]/).includes("..")) throw new Error("路径不允许 .. / parent refs forbidden");
      return path.join(out, s);
    },
    /**
     * 列数据文件（跳过台账与 _sealed 临时件）/ list data files.
     * v0.6.0 起下载落 {outputDir}/downloads；旧版直接落 outputDir 的文件仍能找到（回退扫描）。
     * Scans the downloads/ subdir first; falls back to the legacy base dir.
     */
    listFiles() {
      const base = getOutputDir();
      const dirs = [path.join(base, "downloads"), base];
      for (const out of dirs) {
        let names;
        try { names = fs.readdirSync(out); } catch { continue; }
        const files = [];
        for (const n of names) {
          if (n === LEDGER_FILE || n.startsWith("_sealed_")) continue;
          try {
            const st = fs.statSync(path.join(out, n));
            if (st.isFile()) files.push({ name: n, sizeBytes: st.size, mtime: st.mtime.toISOString() });
          } catch { /* 忽略坏条目 */ }
        }
        if (files.length) {
          files.sort((a, b) => (a.mtime < b.mtime ? 1 : -1)); // 新→旧
          return { outputDir: out, files };
        }
      }
      return { outputDir: base, files: [] };
    },
  };
}

/**
 * 读取文本文件前 N 行（带总行数采样，避免整读大文件）。
 * Read the first N lines with a sampled total-line count for big files.
 * @param {string} filePath
 * @param {number} lines
 * @returns {{text:string, totalLines:number, sampled:boolean}}
 */
export function readFileWindow(filePath, lines = 50) {
  const cap = 8 * 1024 * 1024; // 采样上限 8MiB / sample cap
  const fd = fs.openSync(filePath, "r");
  let b, size, len;
  try {
    size = fs.fstatSync(fd).size;
    len = Math.min(size, cap);
    b = Buffer.alloc(len);
    fs.readSync(fd, b, 0, len, 0);
  } finally {
    fs.closeSync(fd);
  }
  const all = b.toString("utf8").replace(/^\uFEFF/, "");
  const text = all.split(/\r?\n/).slice(0, Math.max(1, lines)).join("\n");
  // 数 \n 估计总行数；采样截断时给近似值 / newline count, approx when sampled
  let n = 0;
  for (let i = 0; i < b.length; i++) if (b[i] === 0x0a) n++;
  const sampled = len < size;
  return { text, totalLines: sampled ? n + 1 : n + (all.endsWith("\n") ? 0 : 1), sampled };
}
