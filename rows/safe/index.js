/**
 * 典枢数据安全柜组件行（子路径入口 dsh-dianshu-market/safe）
 * Dianshu SAFE-BOX component row (subpath entry).
 *
 * 职责：账户余额/流水/订单/账单 PDF（dsbox-api，复用主站同一账户 token）
 * + 买家命令服务器上的 dv 安全域/实例/审计 CLI + 官方 dianshu CLI 的
 * 安全可控数据使用（v0.9.0 起 dianshu_secure_usage 从市场行移到这里——
 * SSH 命令服务器配置就在本行，功能与配置同处一行才不迷惑）。
 * Billing via dsbox-api (shared main-site token); dv domains & the
 * official dianshu CLI run over SSH on the buyer's command server —
 * the SSH config fields live on THIS row, so the CLI tools moved here
 * from the market row in v0.9.0.
 *
 * 与 market 行一样：本入口模块 import 宿主包，lib/* 零宿主依赖。
 * Entry module imports host packages; lib/* stays host-free.
 */

import { defineTool } from "@deepseek-ai/dsh-tools";
import z from "@deepseek-ai/schemastery";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";

const pkg = createRequire(import.meta.url)("../../package.json");

import { createClient, DEFAULT_TIMEOUT_MS } from "../../lib/client.js";
import { createTokenStore, createSshPasswordBook } from "../../lib/token-store.js";
import { createLog, resolveLogger } from "../../lib/log.js";
import { createDsboxClient, DEFAULT_DSBOX_BASE_URL } from "../../lib/dsbox-client.js";
import { buildDsboxToolSpecs } from "../../lib/dsbox-tools.js";
import { createSshRunner } from "../../lib/ssh-exec.js";
import { buildSecureUsageSpecs } from "../../lib/secure-usage.js";

/** 日志器命名（与 market 行同 scope，宿主日志按插件归组）/ logger scope. */
const LOG = "dianshu";

/** 默认输出目录（账单 PDF 等产物落此目录的 dsbox-bills/ 子目录）。
 *  Default output dir; billing PDFs land in its dsbox-bills/ subdir. */
const DEFAULT_OUTPUT_DIR = path.join(os.homedir(), "Downloads", "dianshu-market");

/** 展开开头的 ~ / expand a leading ~ to the home directory. */
function expandHome(p) {
  if (typeof p !== "string" || !p) return p;
  if (p === "~") return os.homedir();
  if (p.startsWith("~/") || p.startsWith("~\\")) return path.join(os.homedir(), p.slice(2));
  return p;
}

/**
 * 安全柜组件配置 schema / safe-box config schema (this row only).
 * 全部 volatile：改动就地生效。
 * All volatile: edits apply in place, no restart.
 */
export const Config = z.object({
  /** 安全柜 API 域名 / DSBox (domain-backend) API base. */
  dsboxApiUrl: z
    .string()
    .default(DEFAULT_DSBOX_BASE_URL)
    .description("数据安全柜后端 API 域名 / DSBox backend API base URL")
    .volatile(),
  /** 命令服务器不再进配置（v0.9.9，用户 m07173）：多台服务器按次在
   * 会话里传 host，SSH 密码按主机存凭据记录 `dianshu/ssh-<slug>`。
   * Command servers are per-call now (no host/user config fields). */
  /** 产物输出目录 / artifacts output directory. */
  outputDir: z
    .string()
    .default(DEFAULT_OUTPUT_DIR)
    .description("账单 PDF 等本组件产物的输出目录（落 <此目录>/dsbox-bills/）/ output dir for billing PDFs and other artifacts (<dir>/dsbox-bills/)")
    .volatile(),
  /** 单请求超时毫秒 / per-request timeout in milliseconds. */
  requestTimeoutMs: z
    .natural()
    .min(1000)
    .default(DEFAULT_TIMEOUT_MS)
    .description("单请求超时（毫秒，≥1000）/ per-request timeout (ms, ≥1000)")
    .volatile(),
});

/** 本行所需宿主缝 / host seams (no skills/bridge on this row). */
export const inject = ["tools", "credentials"];

/** volatile 字段两态读取 / read field-object or plain value. */
function fieldVal(f, def) {
  if (f !== null && typeof f === "object" && typeof f.get === "function") {
    const v = f.get();
    return v === undefined || v === "" ? def : v;
  }
  return f === undefined || f === null || f === "" ? def : f;
}

/**
 * 逐个注册（撞「already registered」跳过告警，不崩激活——同 market 行
 * 注释；旧 profile 行未重装时的兜底）。
 * Register with collision-skip fallback (same rationale as the market row).
 * @param {any} ctx
 * @param {Array<object>} specs
 * @param {(msg: string) => void} log
 */
function registerTools(ctx, specs, log) {
  for (const spec of specs) {
    try {
      ctx.tools.register(defineTool(spec));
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
 * 安全柜组件激活。
 * Safe-box activation: token stores → SSH runner → dsbox client → 7 tools.
 * @param {import("@deepseek-ai/cordis").Context} ctx
 * @param {object} config 本行配置 / this row's live config
 */
export function apply(ctx, config) {
  const log = createLog(resolveLogger(ctx, LOG), LOG);
  log(`activating dianshu component "safebox" (v${pkg.version})`);

  // credentials 缝懒查 + 键名教训同 market 行（getCredentials，勿写成
  // credentials 属性）。
  // Lazy credentials seam; key-name lesson shared with the market row.
  const getCredentials = () => ctx.get("credentials");

  // 主站 token：与 market 行共用同一凭据记录（典枢一账户通全站）。
  // Main-site token record shared with the market row (one account).
  const tokens = createTokenStore({ getCredentials, log });

  // SSH 密码簿：按主机存 `dianshu/ssh-<slug>`（v0.9.9，用户 m07173：
  // 多台服务器场景；旧单键读时兼容）。绝不回显。
  // Per-host SSH password book; never echoed.
  const sshPasswords = createSshPasswordBook({ getCredentials, log });
  const ssh = createSshRunner({
    getPassword: (host) => sshPasswords.read(host),
    log,
  });

  const dsbox = createDsboxClient({
    getBaseURL: () => fieldVal(config?.dsboxApiUrl, DEFAULT_DSBOX_BASE_URL),
    getToken: () => tokens.read(),
    getTimeoutMs: () => Number(fieldVal(config?.requestTimeoutMs, DEFAULT_TIMEOUT_MS)),
    log,
  });

  // 主站账户（CLI 登录态比对用；失败降级为不比对，不打扰用户）。
  // Main-site account snapshot for CLI session mismatch checks.
  const marketClient = createClient({
    getApiBase: () => "https://api.dianshudata.com",
    getToken: () => tokens.read(),
    getTimeoutMs: () => Number(fieldVal(config?.requestTimeoutMs, DEFAULT_TIMEOUT_MS)),
    log,
  });
  const getAccount = async () => {
    try { return await marketClient.getUserInfo(); } catch { return null; }
  };
  const specs = buildDsboxToolSpecs({
    client: dsbox,
    tokens,
    ssh,
    sshPasswords,
    getAccount,
    getOutputDir: () => expandHome(fieldVal(config?.outputDir, DEFAULT_OUTPUT_DIR)),
    log,
  });
  specs.push(...buildSecureUsageSpecs({
    ssh,
    getAccount,
    log,
  }));
  registerTools(ctx, specs, log);

  log(`ready — ${specs.length} tools: ${specs.map((s) => s.name).join(", ")}`);
}
