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

const pkg = createRequire(import.meta.url)("../../package.json");

import { createClient, DEFAULT_TIMEOUT_MS } from "../../lib/client.js";
import { activeEnvName } from "../../lib/env.js";
import { createLogHandler, installLoggerReporter, reportError, scrubPayload } from "../../lib/error-report.js";
import { createTokenStore, createSshPasswordBook } from "../../lib/token-store.js";
import { createLog, resolveLogger } from "../../lib/log.js";
import { createDsboxClient } from "../../lib/dsbox-client.js";
import { buildDsboxToolSpecs } from "../../lib/dsbox-tools.js";
import { createSshRunner } from "../../lib/ssh-exec.js";
import { buildSecureUsageSpecs } from "../../lib/secure-usage.js";
import { resolveEndpoint } from "../../lib/env.js";
import { DEFAULT_OUTPUT_DIR, LOG, expandHome, readEffectiveField, registerTools } from "../../lib/row-common.js";

/**
 * 安全柜组件配置 schema / safe-box config schema (this row only).
 * 全部 volatile：改动就地生效。
 * All volatile: edits apply in place, no restart.
 */
export const Config = z.object({
  /** 安全柜 API 域名 / DSBox (domain-backend) API base. */
  dsboxApiUrl: z
    .string()
    .default("")
    .description("数据安全柜后端 API 域名（留空=按运行环境 env；测试环境暂无该地址，留空时工具会明确报未配置）/ DSBox backend API base (empty = follow runtime env; the test env has no safe-box host yet and tools then fail loudly)")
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
  /**
   * 错误上报地址（Sentry DSN），留空=关闭。与 market 行共用同一个项目。
   * Sentry DSN for unexpected tool failures; empty disables reporting.
   */
  sentryDsn: z
    .string()
    .default("https://9039e9c1072b6f7652b4c464d5fbcf50@trace.dianshudata.com/29")
    .description("错误上报的 Sentry DSN（留空=完全关闭）/ Sentry DSN for unexpected tool errors (empty = disabled)")
    .volatile(),
  /**
   * 是否把宿主 logger 的 warn 级日志也上报（error 级始终上报）。
   * Cordis logger 是全局服务，同一进程内两行只会安装一个 exporter。
   * Whether warn-level host logs are reported too (error level always is).
   */
  sentryWarnings: z
    .boolean()
    .default(true)
    .description("是否上报 warn 级日志（error 级始终上报）/ report warn-level logs too")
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
    getBaseURL: () => resolveEndpoint("dsbox", readEffectiveField(config?.dsboxApiUrl, "")),
    getToken: () => tokens.read(),
    getTimeoutMs: () => Number(readEffectiveField(config?.requestTimeoutMs, DEFAULT_TIMEOUT_MS)),
    log,
  });

  // 主站账户（CLI 登录态比对用；失败降级为不比对，不打扰用户）。
  // Main-site account snapshot for CLI session mismatch checks.
  const marketClient = createClient({
    getApiBase: () => "https://api.dianshudata.com",
    getToken: () => tokens.read(),
    getTimeoutMs: () => Number(readEffectiveField(config?.requestTimeoutMs, DEFAULT_TIMEOUT_MS)),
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
    getOutputDir: () => expandHome(readEffectiveField(config?.outputDir, DEFAULT_OUTPUT_DIR)),
    log,
  });
  specs.push(...buildSecureUsageSpecs({
    ssh,
    getAccount,
    log,
  }));
  // 工具抛错统一上报（与 market 行同一 sink 语义：不改变失败语义）。
  const reportToolError = (spec, err, args) => {
    void reportError({
      dsn: readEffectiveField(config?.sentryDsn, ""),
      error: err,
      release: `dsh-dianshu-market@${pkg.version}`,
      environment: activeEnvName(),
      tags: { tool: spec?.name, row: "safebox" },
      extra: { arguments: scrubPayload(args) },
    }).catch(() => {});
  };

  // 与 market 行共享同一个全局 logger exporter：先激活的行安装，后激活的
  // 行因 WeakSet 去重直接跳过，避免同一条错误被上报两次。
  // Share one global exporter across both rows; the WeakSet dedupes it.
  const includeWarnings = readEffectiveField(config?.sentryWarnings, true);
  installLoggerReporter(
    ctx,
    createLogHandler({
      dsn: readEffectiveField(config?.sentryDsn, ""),
      release: `dsh-dianshu-market@${pkg.version}`,
      environment: activeEnvName(),
      includeWarnings,
    }),
    { includeWarnings },
  );
  registerTools(ctx, specs, log, defineTool, reportToolError);

  log(`ready — ${specs.length} tools: ${specs.map((s) => s.name).join(", ")}`);
}
