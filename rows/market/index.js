/**
 * 典枢数据市场组件模块（v0.9.7 三行模式中的【主行】）。
 * Dianshu MARKETPLACE module — the MAIN row of the v0.9.7 three-row layout.
 *
 * 架构沿革：v0.9.0 曾把三组件拆成三条【子路径 name】行
 * （dsh-dianshu-market/market、/kb、/safe）。但宿主
 * @deepseek-ai/dsh-client-modules 的 exactPackageSpecifier 只认裸包名或
 * @scope/名——带斜杠的行名会被静默跳过（不报错、不加载客户端），
 * 登录卡与配置区自 v0.9.0 起消失即此因。v0.9.6 收回一行；v0.9.7 恢复
 * 三组件展示，但只有【主行】用裸包名（id=dianshu、name=包名）——界面
 * 卡片（登录 + 下载目录）全挂主行；kb/safe 两行保持子路径名，纯宿主
 * 组件无界面（配置走聊天工具 dianshu_config），这是设计而非事故。
 * History: v0.9.0's three subpath rows lost the client UI (the host loader
 * silently skips non-bare names); v0.9.6 merged to one row; v0.9.7 restores
 * three components but keeps UI duties on THIS bare-name main row only.
 *
 * 本文件与根 index.js、rows/<name>/index.js 是仅有的允许 import 宿主包
 * （@deepseek-ai/*）的入口模块；lib/* 保持零宿主依赖以便独立单测。
 * Entry modules are the only host-importing files; lib/* stays host-free.
 */

import { defineTool } from "@deepseek-ai/dsh-tools";
import z from "@deepseek-ai/schemastery";
import { createRequire } from "node:module";

// 版本号单一来源 = package.json（避免日志里手写版本漂移）。
// createRequire 以本模块目录为基准，包根要往上跳两级。
// Single source for the version string; resolve two levels up from rows/market/.
const pkg = createRequire(import.meta.url)("../../package.json");

import { DEFAULT_TIMEOUT_MS, createClient } from "../../lib/client.js";
import { ENV_NAMES, activeEnv, activeEnvName, normalizeEnvName, readEnvValue, resolveEndpoint, setActiveEnv, setEnvProvider } from "../../lib/env.js";
import { buildToolSpecs } from "../../lib/tools.js";
import { createTokenStore } from "../../lib/token-store.js";
import { PackageSkillProvider } from "../../lib/skills.js";
import { createLog, resolveLogger } from "../../lib/log.js";
import { createChainClient } from "../../lib/chain.js";
import { createKmsClient } from "../../lib/kms.js";
import { createWorkspace } from "../../lib/workspace.js";
import { makeBridgeRoutes } from "../../lib/web-api.js";
import { makeConfigHandler } from "../../lib/config-api.js";
import { browserLogin } from "../../lib/browser-login.js";
// 兄弟模块的 Config schema：聊天工具 dianshu_config 聚合三行字段清单用，
// kb/safe 模块导入无副作用（apply 不在这里调用，它们各有自己的行）。
// Sibling schemas for the chat tool's three-row listing only; importing
// these modules is side-effect-free (their apply runs in their own rows).
import { Config as KB_CONFIG } from "../kb/index.js";
import { Config as SAFE_CONFIG } from "../safe/index.js";
import { DEFAULT_OUTPUT_DIR, LOG, expandHome, readEffectiveField, registerTools } from "../../lib/row-common.js";
import { createLogHandler, installLoggerReporter, reportError, scrubPayload } from "../../lib/error-report.js";


/**
 * 各服务默认地址统一由 lib/env.js 的 ENV_PRESETS 提供（production/test），
 * 这里不再保留本地常量副本，避免「切环境漏改一处」的老问题。
 * Endpoint defaults live in lib/env.js now — no local copies to forget.
 */

/**
 * 市场组件自身字段（先建局部，最后与 kb/safe 字段合并成 union）。
 * Market's own fields — merged with kb/safe into the union below.
 */
const MARKET_CONFIG = z.object({
  /**
   * 运行环境：production（默认）| test。
   * 决定站点/主 API/DOS/KMS/数据 API 的默认地址；显式填写的地址优先。
   * Runtime environment; explicit URL fields still win over the preset.
   */
  env: z
    .string()
    .default("production")
    .description(`运行环境：${ENV_NAMES.join(" / ")}（切换后站点、API、DOS、KMS、数据 API 全部跟着换；填错按 production 处理）/ runtime environment (${ENV_NAMES.join(" / ")}); invalid values fall back to production`)
    .volatile(),
  /** 主 API 域名（留空=按 env 预设）/ API base; empty means the env preset. */
  apiUrl: z
    .string()
    .default("")
    .description("典枢 API 域名（留空=按运行环境自动选择）/ Dianshu API base URL (empty = follow runtime environment)")
    .volatile(),
  /** 单请求超时毫秒 / per-request timeout in milliseconds. */
  requestTimeoutMs: z
    .natural()
    .min(1000)
    .default(DEFAULT_TIMEOUT_MS)
    .description("单请求超时（毫秒，≥1000）/ per-request timeout (ms, ≥1000)")
    .volatile(),
  /**
   * 错误上报地址（Sentry DSN）。留空 = 关闭上报。
   * 只上报工具未预期异常与脱敏后的参数名，不发 token / 文件内容。
   * Sentry DSN for unexpected tool failures; empty disables reporting.
   */
  sentryDsn: z
    .string()
    .default("https://9039e9c1072b6f7652b4c464d5fbcf50@trace.dianshudata.com/29")
    .description(
      "错误上报的 Sentry DSN（默认上报到公司 Sentry；留空=完全关闭）/ Sentry DSN for unexpected tool errors (empty = disabled)",
    )
    .volatile(),
  /**
   * 是否把宿主 logger 的 warn 级日志也上报（error 级始终上报）。
   * 日志风暴由内置节流控制：同一指纹 1 分钟去重、每分钟最多 20 条。
   * Whether warn-level host logs are reported too (error level always is).
   */
  sentryWarnings: z
    .boolean()
    .default(true)
    .description("是否上报 warn 级日志（error 级始终上报）/ report warn-level logs too")
    .volatile(),
  /** 下载输出目录 / download output directory. */
  outputDir: z
    .string()
    .default(DEFAULT_OUTPUT_DIR)
    .description("数据下载输出目录（解密文件落 <此目录>/downloads/，API 结果落 <此目录>/api-data/）/ downloads land in <dir>/downloads/, call_api results in <dir>/api-data/")
    .volatile(),
  /** 站点协助页回环登录（实验）/ experimental helper-page loopback login. */
  helperPage: z
    .boolean()
    .default(false)
    .description("站点部署 /dsh-login 协助页后开启回环回调登录；默认走本机浏览器窗口全自动链路 / enable the loopback callback flow only after the site ships /dsh-login; default is the local-browser automated capture")
    .volatile(),
  /** call_api 结果是否落盘 api-data/ / persist call_api results to disk. */
  apiDataKeep: z
    .boolean()
    .default(true)
    .description("数据 API 调用结果自动保存到输出目录的 api-data/ / save call_api results under <outputDir>/api-data/")
    .volatile(),
  /** DOS 对象存储地址（发布数据上传 .sealed/.meta.json 用）/ DOS upload base. */
  dosUrl: z
    .string()
    .default("")
    .description("DOS 对象存储地址（发布数据上传用，留空=按运行环境）/ DOS object storage base used when publishing (empty = follow runtime environment)")
    .volatile(),
  /** 安全域服务地址（安全可控发布用）/ domain-backend base. */
  domainBackendUrl: z
    .string()
    .default("")
    .description("安全域服务地址（安全可控发布用，留空=按运行环境；测试环境未配置该地址）/ domain backend base for secure-controllable publishing (empty = follow runtime environment)")
    .volatile(),
  /** 域绑定地址（dsbox-manager）/ dsbox-manager base used to bind dataset to domain. */
  dsboxManagerUrl: z
    .string()
    .default("")
    .description("域绑定服务地址（dsbox-manager，安全可控发布用，留空=按运行环境）/ dsbox-manager base for domain binding (empty = follow runtime environment)")
    .volatile(),
  /** KMS/OpenBao 地址（托管安全域私钥）/ KMS base that wraps the domain private key. */
  kmsUrl: z
    .string()
    .default("")
    .description("KMS/OpenBao 地址（托管安全域私钥，安全可控发布用，留空=按运行环境）/ KMS base for the domain key (empty = follow runtime environment)")
    .volatile(),
  /** 链上发布等待上限 / on-chain publish wait budget. */
  downloadPollTimeoutMs: z
    .natural()
    .min(10000)
    .default(600000)
    .description("下载时等待链上发布封装私钥的上限（毫秒，≥10000，默认 10 分钟）/ max wait for the on-chain sealed key during downloads (ms, ≥10000, default 10min)")
    .volatile(),
});

/**
 * 市场行配置 schema（v0.9.7 三行模式：每行各管各的字段）。
 * Marketplace row schema (v0.9.7: each row owns its own fields).
 *
 * 背景：宿主客户端加载器 exactPackageSpecifier 只认【裸包名】行 name，
 * 子路径行的客户端被静默跳过——所以只有本行（id=dianshu、name=包名）
 * 挂界面卡片；kb/safe 两行是纯宿主组件，没有卡片是设计如此。
 * 聊天工具 dianshu_config 通过配置桥聚合三行（见下方 configRows）。
 * Only this bare-name row can carry client UI; kb/safe rows are headless
 * by design. The chat tool aggregates all three rows via the bridge.
 */
export const Config = MARKET_CONFIG;

/**
 * 声明依赖的宿主服务缝 / host seams this row requires.
 * webServer 走延迟 ctx.inject（登录卡片桥），不进顶层声明——
 * 无头宿主没有这个缝，硬声明会直接激活失败。
 * webServer is attached lazily so headless hosts still activate.
 */
export const inject = ["tools", "credentials", "skills"];

/**
 * 市场组件激活：token 存储 → API 客户端 → 12 工具 + 技能 + 登录卡片桥。
 * Market activation: token store → client → 12 tools, skills, login bridge.
 * @param {import("@deepseek-ai/cordis").Context} ctx 宿主上下文 / host context
 * @param {object} config 本行配置 / this row's live config
 */
export function apply(ctx, config) {
  // 宿主 ctx.logger 两态兼容 + 可调用入口（详见 lib/log.js 头注释）。
  // Host logger comes as factory/object and is NEVER callable — normalize here.
  const log = createLog(resolveLogger(ctx, LOG), LOG);
  log(`activating dianshu component "market" (v${pkg.version})`);

  // credentials 缝取用时懒查（free-search 同款：服务可能后挂载）。
  // Fetch the credentials seam lazily — it may mount after us.
  // 注意键名：token-store 解构的是 getCredentials；写成 `credentials`
  // 属性名会静默落到「无凭据缝」默认值（v0.5.2 事故，勿再犯）。
  // NOTE: the store destructures `getCredentials`; a `credentials` getter
  // property silently degrades to "no seam" (v0.5.2 incident).
  const getCredentials = () => ctx.get("credentials");

  const tokens = createTokenStore({ getCredentials, log });

  // 客户端读配置走 readEffectiveField：volatile 改动即时生效，无需重启。
  // 环境档位：每次激活/热更新都重新落一次，站点、API、DOS、KMS、数据 API
  // 的默认地址随之切换；用户显式填的 URL 仍然优先（readEffectiveField 把 "" 当缺失）。
  // Pin the runtime environment on each activation; explicit URLs still win.
  // 注意 config.env 在宿主里是 volatile 的 `{get()}` 包装，必须用 readEnvValue
  // 解包；直接 normalizeEnvName(config?.env) 会把对象判成非法值、静默回退
  // production（2026-12-09 实测：设置里 test、页面链接却是生产域名）。
  setActiveEnv(readEnvValue(config?.env));
  // volation：`env` 是 volatile 字段，宿主改完不会重新 apply 本函数，
  // 只靠上面这一次 setActiveEnv 会出现「设置已是 test、请求还打生产」。
  // 注入 provider 让每次读环境都跟随配置最新值。
  setEnvProvider(() => readEnvValue(config?.env));
  // 诊断用：日志里能对照「配置里的 env」与「实际生效的环境」。
  // 这行不敏感，留着便于排查环境错配。
  log(`env config=${JSON.stringify(readEffectiveField(config?.env, null))} active=${activeEnvName()}`);

  // All client getters read live config so volatile edits take effect.
  const client = createClient({
    getApiBase: () => resolveEndpoint("api", readEffectiveField(config?.apiUrl, "")),
    getTimeoutMs: () => Number(readEffectiveField(config?.requestTimeoutMs, DEFAULT_TIMEOUT_MS)),
    getToken: () => tokens.read(),
    log,
  });

  // 下载配套：链客户端 / KMS / 工作区台账。
  // Chain & KMS clients share the token & API base; workspace tracks downloads.
  const chain = createChainClient({
    getBaseURL: () => resolveEndpoint("api", readEffectiveField(config?.apiUrl, "")),
    getToken: () => tokens.read(),
    log,
  });
  const kms = createKmsClient({
    log,
    // kmsUrl 显式值时优先，留空跟随运行环境（与 apiUrl/dosUrl 同一套口径）
    getKmsBase: () => resolveEndpoint("kms", readEffectiveField(config?.kmsUrl, "")),
  });
  // 用户在设置里可填 ~/ 前缀路径；宿主原样透传字符串，这里自行展开。
  // The host passes config strings verbatim, so expand a leading ~/ here.
  const getOutputDir = () => expandHome(readEffectiveField(config?.outputDir, DEFAULT_OUTPUT_DIR));
  const workspace = createWorkspace({ getOutputDir });

  // 登录实现包一层：helperPage 是 volatile 配置，调用时读最新值。
  // One wrapper; helperPage is read live per call.
  const loginImpl = (o = {}) =>
    browserLogin({ ...o, helperPage: Boolean(readEffectiveField(config?.helperPage, false)) });

  // 两个 volatile 开关现读现用：apiDataKeep 控制 call_api 落盘，
  // downloadPollTimeoutMs 控制链上等待上限。
  // Live-read toggles: api-data persistence & on-chain wait budget.
  const getApiDataKeep = () => readEffectiveField(config?.apiDataKeep, true) !== false;
  const getDownloadPollTimeoutMs = () =>
    Number(readEffectiveField(config?.downloadPollTimeoutMs, 600000)) || 600000;

  // 配置桥三件套：行字段元数据 + 编辑器懒取 + 纯逻辑分发器。
  // 同一份 handler 同时喂给设置页卡片（HTTP 桥）与聊天工具 dianshu_config。
  // One config dispatcher feeds both the settings-page card (HTTP bridge)
  // and the chat tool dianshu_config.
  // 配置桥：v0.9.7 三行聚合——设置页卡片只查本行（dianshu），聊天工具
  // dianshu_config 列全三行（kb/safe 行无界面，全靠聊天改）。
  // Config bridge: the settings card reads this row only; the chat tool
  // aggregates all three rows (kb/safe are headless, chat is their UI).
  const configRows = [
    { rowId: "dianshu", schema: Config },
    { rowId: "dianshu-lib", schema: KB_CONFIG },
    { rowId: "dianshu-safebox", schema: SAFE_CONFIG },
  ];
  const getConfigEditor = () => ctx.get("configEditor");
  const handleConfig = makeConfigHandler({ rows: configRows, getConfigEditor, log });

  const specs = buildToolSpecs({
    client, tokens, log, chain, kms, workspace, getOutputDir,
    // 发布链路要主站地址与 DOS 地址；两者都是 volatile，现读现用。
    // Publish needs both bases; both are volatile and read per call.
    getApiBase: () => readEffectiveField(config?.apiUrl, activeEnv().api),
    getDosBase: () => resolveEndpoint("dos", readEffectiveField(config?.dosUrl, "")),
    getDomainBackendUrl: () => resolveEndpoint("domainBackend", readEffectiveField(config?.domainBackendUrl, "")),
    getDsboxManagerUrl: () => resolveEndpoint("dsboxManager", readEffectiveField(config?.dsboxManagerUrl, "")),
    getKmsUrl: () => resolveEndpoint("kms", readEffectiveField(config?.kmsUrl, "")),
    browserLoginImpl: loginImpl,
    getApiDataKeep,
    getDownloadPollTimeoutMs,
    handleConfig,
  });
  // 工具抛错统一上报：DSN 留空即关闭；fires and forgets，绝不改变工具的失败语义。
  // Central tool-error sink; empty DSN disables it and failures never propagate.
  const reportToolError = (spec, err, args) => {
    void reportError({
      dsn: readEffectiveField(config?.sentryDsn, ""),
      error: err,
      release: `dsh-dianshu-market@${pkg.version}`,
      environment: activeEnvName(),
      tags: { tool: spec?.name, row: "market" },
      extra: { arguments: scrubPayload(args) },
    }).catch(() => {});
  };

  // 全局日志出口：把宿主 logger 的 error/warn 接到 Sentry。
  // 工具层只能捕获「工具执行时抛出的异常」，而宿主内部、后台任务、其他
  // 插件打的错误日志不经过工具层；logger exporter 是 Cordis 唯一的全局
  // 日志出口，挂在这里才算「所有错误都上报」。
  // 安装失败（宿主版本没有该 API）时静默跳过，不影响任何业务功能。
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

  // 注册内置技能（skills 缝缺失的老宿主：跳过并留痕，不影响工具）。
  // Older hosts without the skills seam degrade to tools-only.
  try {
    if (typeof ctx.skills?.registerProvider === "function") {
      ctx.skills.registerProvider(() => new PackageSkillProvider(undefined, log));
    } else {
      log("skills seam unavailable, skipping bundled skill provider");
    }
  } catch (err) {
    log(`skills provider failed: ${err?.message ?? err}`);
  }

  // 设置页登录卡片的服务端桥：webServer 用【延迟 ctx.inject】而非顶层
  // inject 声明——无头宿主（CLI/无 web 服务）没有这个缝，顶层声明会
  // 直接让插件激活失败；ctx.inject 则在缝出现时才装配（free-search 同款）。
  // The bridge uses deferred ctx.inject(["webServer"]): headless hosts
  // lack webServer and a hard requirement would break activation.
  ctx.inject(["webServer"], (sctx) => {
    const routes = makeBridgeRoutes({
      tokens,
      client,
      log,
      browserLoginImpl: loginImpl,
      // 配置桥：字段元数据来自各行自己的 Config schema；编辑器缝懒取。
      // Config bridge: metadata from each row's own schema; lazy seam.
      configRows,
      getConfigEditor,
    });
    const disposers = [];
    for (const route of routes) {
      try {
        // 显式声明 required：让 DSH 宿主认证层接管（cookie / token 校验），
        // 插件自带的 Origin 守卫保留作纵深防御。
        // Declare auth "required" so the DSH host authenticates every bridge
        // route (cookie/token); the plugin's own origin check stays as defense
        // in depth.
        const dispose = sctx.webServer.register({ ...route, auth: "required" });
        if (typeof dispose === "function") disposers.push(dispose);
      } catch (err) {
        log(`bridge route ${route.path} failed: ${err?.message ?? err}`);
      }
    }
    log(`bridge routes registered: ${routes.map((r) => r.path).join(", ")}`);
    return () => {
      for (const dispose of disposers) {
        try {
          dispose();
        } catch {}
      }
    };
  });

  log(`ready — ${specs.length} tools: ${specs.map((s) => s.name).join(", ")}`);
}
