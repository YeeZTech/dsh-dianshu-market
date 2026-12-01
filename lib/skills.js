/**
 * 插件内置技能提供者（ctx.skills.registerProvider 契约）
 * Plugin-bundled skill provider (ctx.skills.registerProvider contract).

 * 参考实现：dsh-skill-mcp-panel 的 NestedSkillProvider（宿主 profile 内
 * 可见的同款 provider，list()/get() 返回形状对齐其约定）。
 * Modeled on dsh-skill-mcp-panel's NestedSkillProvider — the candidate
 * and skill shapes below follow the same contract that package proves.
 *
 * 与文件监视版不同：本 provider 读的是「插件包内」的静态 skills/ 目录，
 * 安装即带、无需 watcher，list() 时按需解析 frontmatter。
 * Unlike the watched variant, this serves the plugin's own bundled
 * skills/ directory: shipped with the package, parsed on demand.
 */

import { readFile, readdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/** 本文件所在包根（skills/ 的父目录）/ package root that hosts skills/. */
const PKG_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));

/** 技能根目录 / skills root directory. */
export const SKILLS_DIR = join(PKG_ROOT, "skills");

/** provider 注册名（也是候选里的 provider 字段）/ provider id in the registry. */
export const PROVIDER_NAME = "dianshu-plugin";

/**
 * 排序权重：宿主约定 user-roots 是 400/500、插件嵌套 300。
 * 插件内置技能与用户技能内容不同名，取 350 表示「低于用户手放、高于嵌套发现」。
 * Rank convention: below user roots (400/500), above nested scans (300).
 */
export const PROVIDER_RANK = 350;

/**
 * 解析 Markdown 头部 frontmatter：`---` 块里的 key: value，
 * 支持 `key: |` 后跟缩进多行（与 SKILL.md 的写法兼容）。
 * Minimal frontmatter parser: flat key: value, plus `key: |` block scalars.
 * @param {string} raw
 * @returns {{name?:string, description?:string, body:string}|undefined}
 */
export function parseFrontmatter(raw) {
  if (!raw.startsWith("---")) return undefined;
  const end = raw.indexOf("\n---", 3);
  if (end < 0) return undefined;
  const head = raw.slice(3, end);
  const body = raw.slice(end + 4).replace(/^\r?\n/, "");
  /** @type {Record<string,string>} */
  const fields = {};
  const lines = head.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const m = /^([A-Za-z][\w-]*):\s*(.*)$/.exec(lines[i]);
    if (!m) continue;
    const key = m[1];
    let val = m[2].trim();
    if (val === "|" || val === ">") {
      // 块标量：吃掉后续缩进行 / block scalar: consume indented lines
      const parts = [];
      while (i + 1 < lines.length && /^\s+\S/.test(lines[i + 1])) {
        parts.push(lines[++i].trim());
      }
      val = parts.join(" ");
    }
    // 去掉包裹引号 / strip surrounding quotes
    fields[key] = val.replace(/^["'](.*)["']$/, "$1");
  }
  if (!fields.name) return undefined;
  return { name: fields.name, description: fields.description ?? "", body };
}

/**
 * 技能提供者：扫描 skills/<name>/SKILL.md 一层目录结构。
 * Provider: scans skills/<name>/SKILL.md (one level of directories).
 */
export class PackageSkillProvider {
  /**
   * @param {string} [dir] 技能根目录（测试可注入临时目录）/ skills root
   * @param {(msg:any)=>void} [log] 非法条目留痕 / sink for skipped entries
   */
  constructor(dir = SKILLS_DIR, log = () => {}) {
    this.name = PROVIDER_NAME;
    this.rank = PROVIDER_RANK;
    this.dir = dir;
    this.log = log;
  }

  /**
   * 列出候选（宿主会缓存/合并；每次现扫目录，容忍安装后新增）。
   * 递归扫描：skills/<a>/SKILL.md 与 skills/<a>/<b>/SKILL.md 都算。
   * List candidates; recursive walk so nested sub-skills
   * (skills/a/b/SKILL.md) are discovered.
   * @param {{signal?:AbortSignal}} [options]
   * @returns {Promise<object[]>}
   */
  async list(options = {}) {
    options.signal?.throwIfAborted?.();
    // 宿主校验先例（dsh-mnemon-source-skills）：/^[a-z0-9]+(?:-[a-z0-9]+)*$/
    // 且 ≤64；返回非法名会让宿主【每轮】抛错刷屏（0.3.2 装用失败 #4），
    // 所以这里自己拦：非法名 = 跳过 + 留痕，绝不进候选列表。
    // Host rule proven from dsh-mnemon-source-skills: flat kebab names only.
    const isValidName = (v) =>
      typeof v === "string" && v.length <= 64 && /^[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(v);
    /** @type {object[]} */
    const out = [];
    /**
     * 深度优先遍历（限深 4 层，防御异常目录）。
     * Depth-first walk, capped depth to stay defensive.
     * @param {string} dir 当前目录 / current dir
     * @param {number} depth 当前深度 / current depth
     */
    const walk = async (dir, depth) => {
      if (depth > 4) return;
      let entries;
      try {
        entries = await readdir(dir, { withFileTypes: true });
      } catch {
        return; // 目录缺失（开发态）：安静返回 / missing dir: keep going
      }
      const path = join(dir, "SKILL.md");
      let parsed;
      try {
        parsed = parseFrontmatter(await readFile(path, "utf8"));
      } catch {
        parsed = undefined; // 本级没有 SKILL.md / none at this level
      }
      if (parsed) {
        if (!isValidName(parsed.name)) {
          this.log(`skip invalid skill name "${parsed.name}" at ${path}`);
        } else out.push({
          name: parsed.name,
          description: parsed.description,
          invocation: { modelInvocable: true, userInvocable: true },
          provider: this.name,
          source: "plugin",
          rank: this.rank,
          locator: { path, directory: dir },
          resourceBase: { kind: "directory", path: dir },
          path,
        });
      }
      for (const e of entries) {
        if (e.isDirectory()) await walk(join(dir, e.name), depth + 1);
      }
    };
    await walk(this.dir, 0);
    return out;
  }

  /**
   * 取技能全文（content = frontmatter 之后的正文，宿主约定字段）。
   * Materialize one skill: content is the body after the frontmatter.
   * @param {object} candidate list() 产出的候选 / candidate from list()
   * @param {{signal?:AbortSignal}} [options]
   * @returns {Promise<object|undefined>}
   */
  async get(candidate, options = {}) {
    options.signal?.throwIfAborted?.();
    const raw = await readFile(candidate.locator.path, "utf8");
    const parsed = parseFrontmatter(raw);
    if (!parsed) return undefined;
    return {
      name: parsed.name,
      description: parsed.description,
      invocation: candidate.invocation,
      provider: this.name,
      source: candidate.source,
      resourceBase: candidate.resourceBase,
      path: candidate.locator.path,
      content: parsed.body,
    };
  }
}
