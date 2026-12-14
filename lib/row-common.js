/**
 * 组件行（`rows/<name>/index.js`）共用的小工具。
 * Shared helpers for component rows.
 *
 * 宿主会把本包的三个组件行分别加载，三份入口原先各抄了一遍
 * `LOG` / `DEFAULT_OUTPUT_DIR` / `expandHome` / `fieldVal` / `registerTools`，
 * 改一处忘两处是迟早的事（v0.9 起已经踩过一次默认目录漂移）。
 * 这里只收「纯配置/日志」的公共件，行级业务仍留在各自入口。
 * The host loads each component row separately; these tiny helpers used to
 * be duplicated in every entry. Keep only config/log primitives here.
 *
 * 本文件不 import 任何宿主包——`node --test` 可独立运行。
 * No host imports; runs standalone under `node --test`.
 */
import os from "node:os";
import path from "node:path";

/** 日志器命名（宿主按此归组日志；三行同 scope）/ logger scope name. */
export const LOG = "dianshu";

/**
 * 默认输出目录 / default output dir.
 * v0.7.0 起默认目录更名为 dianshu-market（与插件名对齐；旧名目录里
 * 已下载的文件不受影响——workspace 台账扫描仍会兜底找旧路径）。
 * Renamed to match the plugin; the downloads ledger still scans the old dir.
 */
export const DEFAULT_OUTPUT_DIR = path.join(os.homedir(), "Downloads", "dianshu-market");

/**
 * 展开开头的 ~ / expand a leading ~ to the home directory.
 * @param {string} p 原始路径 / raw path
 * @returns {string} 展开后的路径 / expanded path
 */
export function expandHome(p) {
  if (typeof p !== "string" || !p) return p;
  if (p === "~") return os.homedir();
  if (p.startsWith("~/") || p.startsWith("~\\")) return path.join(os.homedir(), p.slice(2));
  return p;
}

/**
 * 读「生效值」：宿主的 volatile 字段可能给 `{get()}` 包装，且运行期
 * 空串/缺省都表示「跟随 env 预设」，因此这里把 `""` 也视为缺失。
 * Read the effective value: volatile fields may arrive wrapped as
 * `{get()}`; an empty string or missing value means "follow the env preset".
 *
 * 注意与 `lib/config-api.js` 的 `fieldVal` 区分：那个用于「把当前值显示到
 * 设置页」，空串是用户的真实输入，不能回落默认值。
 * Not the same as config-api's `fieldVal` (display path: "" is a real value).
 * @template T
 * @param {{get?: () => T}|T|undefined} f 配置字段 / config field
 * @param {T} def 缺省值 / fallback
 * @returns {T}
 */
export function readEffectiveField(f, def) {
  if (f !== null && typeof f === "object" && typeof f.get === "function") {
    const v = f.get();
    return v === undefined || v === "" ? def : v;
  }
  return f === undefined || f === null || f === "" ? def : f;
}

/**
 * 逐个注册工具；撞上「already registered」（旧 profile 行没重装、
 * 多行仍指向同一入口）时跳过并告警，而不是让整个组件行激活失败——
 * 激活失败会污染 profile 重载流程，连无关插件的更新都会被拖住。
 * Register tools one by one; an "already registered" collision (stale
 * profile rows not refreshed by reinstall) is skipped with a warning
 * instead of failing activation, which would pollute the reload flow.
 * @param {any} ctx 宿主上下文 / host context
 * @param {Array<object>} specs tool 定义（未经 defineTool 的规格）
 * @param {(msg: string) => void} log 日志函数 / logger
 * @param {(spec: object) => object} defineTool 宿主的 defineTool / host's defineTool
 * @param {(spec: object, err: unknown, args: unknown) => void} [onToolError]
 *   工具抛错时的上报钩子（可选）；必须同步且不抛 / optional sync sink for thrown tool errors
 */
export function registerTools(ctx, specs, log, defineTool, onToolError) {
  for (const spec of specs) {
    try {
      ctx.tools.register(defineTool(onToolError ? wrapToolExecute(spec, onToolError) : spec));
    } catch (err) {
      const msg = String(err?.message ?? err);
      if (msg.includes("already registered")) {
        log(`tool ${spec.name} already registered by another row — skipped (reinstall the plugin to refresh component rows)`);
        continue;
      }
      throw err;
    }
  }
}

/**
 * 给 execute 包一层「抛错先上报、再原样抛出」。
 * Wrap execute so a thrown error is reported first and rethrown unchanged.
 * 上报本身绝不能改变工具的失败语义，也不能因为上报失败而掩盖原始异常。
 * Reporting must not change failure semantics or mask the original error.
 * @param {object} spec 未包装的工具规格 / raw tool spec
 * @param {(spec: object, err: unknown, args: unknown) => void} onToolError 上报钩子
 * @returns {object} 包装后的规格 / wrapped spec
 */
function wrapToolExecute(spec, onToolError) {
  return {
    ...spec,
    async execute(args, exec) {
      try {
        return await spec.execute(args, exec);
      } catch (err) {
        try {
          onToolError(spec, err, args);
        } catch {
          /* 上报失败不能影响工具结果 / reporting never masks the tool error */
        }
        throw err;
      }
    },
  };
}
