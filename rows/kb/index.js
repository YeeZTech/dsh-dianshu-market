/**
 * 典枢知识库组件行（子路径入口 dsh-dianshu-market/kb）
 * Dianshu KNOWLEDGE-BASE component row (subpath entry).
 *
 * 预留状态（用户决定 2026-12-01）：官方测试环境未定版，本行激活
 * 不注册任何工具/卡片/路由——可安全禁用，不影响其他组件行。
 * 完整实现（lib-client / lib-tools / playwright lib 变体 / 登录卡片 /
 * docs/reserved/dianshu-kb 技能）全部保留在仓库里，站点转正后把
 * apply 恢复为注册 buildLibToolSpecs 即可。
 * Reserved per user decision: the row activates as a no-op placeholder.
 * The full KB implementation stays in the repo; restore registration
 * here once the official site ships.
 */

import z from "@deepseek-ai/schemastery";
import { createRequire } from "node:module";

const pkg = createRequire(import.meta.url)("../../package.json");

import { DEFAULT_LIB_BASE_URL } from "../../lib/lib-client.js";
import { createLog, resolveLogger } from "../../lib/log.js";

const LOG = "dianshu";

/**
 * 知识库组件配置 schema（转正后这些字段才真正生效）。
 * KB config schema (fields take effect once the component ships).
 */
export const Config = z.object({
  /** 知识库站点地址 / knowledge-base site base URL. */
  libBaseUrl: z
    .string()
    .default(DEFAULT_LIB_BASE_URL)
    .description("知识库（knowhere）站点地址，当前为测试环境 / KB site base URL (currently the test environment)")
    .volatile(),
});

/** 预留行不碰任何宿主缝；保留 credentials 声明便于转正时无改动。
 *  Declared seams; credentials kept so restoring the row needs no edits. */
export const inject = ["credentials"];

/** volatile 字段两态读取 / read field-object or plain value. */
function fieldVal(f, def) {
  if (f !== null && typeof f === "object" && typeof f.get === "function") {
    const v = f.get();
    return v === undefined || v === "" ? def : v;
  }
  return f === undefined || f === null || f === "" ? def : f;
}

/**
 * 预留占位激活：只读一次配置留痕，不注册能力。
 * Placeholder activation: reads config once for the log, registers nothing.
 * @param {import("@deepseek-ai/cordis").Context} ctx
 * @param {object} config
 */
export function apply(ctx, config) {
  const log = createLog(resolveLogger(ctx, LOG), LOG);
  const base = fieldVal(config?.libBaseUrl, DEFAULT_LIB_BASE_URL);
  log(`activating dianshu component "kb" (v${pkg.version}) — reserved placeholder, no tools registered (site base: ${base})`);
}
