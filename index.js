/**
 * dsh-dianshu-market — 典枢数据平台 DSH 插件入口
 * Dianshu marketplace plugin for DeepSeek Harness (host entry).
 *
 * 形态：官方 host-plugin 的 apply 函数式（非 service-class 式，二者不可混用）。
 * Form: the official function-style host plugin (apply/Config/inject).
 *
 * 宿主注入的服务（inject 声明，老版 Cordis 会拒绝未声明访问）：
 *  - tools: 工具注册缝（ctx.tools.register(defineTool(...))）
 *  - credentials: 凭据缝（token 存储，见 lib/token-store.js）
 *  - skills: 技能提供者注册缝（ctx.skills.registerProvider）
 *  webServer 走延迟 ctx.inject（设置页登录卡片桥，见 lib/web-api.js），
 * 不进顶层声明——无头宿主没有这个缝。
 * Declared seams; undeclared access is refused by older Cordis. The
 * webServer seam is attached lazily so headless hosts still activate.
 *
 * 本文件是唯一允许 import 宿主包（@deepseek-ai/*）的地方；lib/* 保持
 * 零宿主依赖以便独立单测。约定来源：dsh-free-search / dsh-ssh-ops 等
 * 已发布 bundle 的实测结构（见 docs/dsh-plugin-design.md 附录）。
 * Only this file imports host packages; lib/* stays host-free for tests.
 */

import { defineTool } from "@deepseek-ai/dsh-tools";
import z from "@deepseek-ai/schemastery";
import { createRequire } from "node:module";

// 版本号单一来源 = package.json（避免日志里手写版本漂移）。
// Single source for the version string logged at activation.
const pkg = createRequire(import.meta.url)("./package.json");

import { DEFAULT_API_BASE, DEFAULT_TIMEOUT_MS, createClient } from "./lib/client.js";
import { buildToolSpecs } from "./lib/tools.js";
import { createTokenStore, LIB_TOKEN_RECORD_KEY, LIB_TOKEN_ENV_NAME, SSH_TOKEN_RECORD_KEY, SSH_TOKEN_ENV_NAME } from "./lib/token-store.js";
import { PackageSkillProvider } from "./lib/skills.js";
import { createLog, resolveLogger } from "./lib/log.js";
import { createChainClient } from "./lib/chain.js";
import { createKmsClient } from "./lib/kms.js";
import { createWorkspace } from "./lib/workspace.js";
import { makeBridgeRoutes, makeLibBridgeRoutes } from "./lib/web-api.js";
import { browserLogin } from "./lib/browser-login.js";
import { playwrightLogin, PAGE_LIB_TOKEN_FN } from "./lib/playwright-login.js";
import { createLibClient, DEFAULT_LIB_BASE_URL } from "./lib/lib-client.js";
import { buildLibToolSpecs } from "./lib/lib-tools.js";
import { createDsboxClient, DEFAULT_DSBOX_BASE_URL } from "./lib/dsbox-client.js";
import { buildDsboxToolSpecs } from "./lib/dsbox-tools.js";
import { createSshRunner } from "./lib/ssh-exec.js";
import { buildSecureUsageSpecs } from "./lib/secure-usage.js";
import os from "node:os";
import path from "node:path";

/** 日志器命名（宿主按此归组日志）/ logger scope name. */
const LOG = "dianshu";

/**
 * 默认下载输出目录 / default download output dir.
 * v0.7.0 起默认目录更名为 dianshu-market（与插件名对齐；旧名目录里
 * 已下载的文件不受影响——workspace 台账扫描仍会兜底找旧路径）。
 * Renamed to match the plugin; the downloads ledger still scans the old dir.
 */
const DEFAULT_OUTPUT_DIR = path.join(os.homedir(), "Downloads", "dianshu-market");

/**
 * 插件配置 schema（schemastery/zod 风格，渲染进设置页）。
 * Plugin config schema — rendered into the settings UI by the host.
 *
 * 两个字段都标 .volatile()：值改动就地生效、不重启插件
 * （configuration.md 语义），运行期用 config.field.get() 现读。
 * Both fields are volatile: edits apply in place (no plugin restart),
 * read live through config.field.get().
 */
export const Config = z.object({
  /**
   * 组件身份：这一行 profile 激活哪个典枢子组件。
   * 由 bundle 补丁（cordis.patch.yml）按行写入，安装时落进 profile，
   * 正常无需手改；缺失时回退到 fiber.entry.id 探测，再回退 market。
   * Component identity for this profile row — written per row by the
   * bundle patch at install; falls back to entry-id probing, then market.
   */
  component: z
    .union([z.const("market"), z.const("lib"), z.const("safe")])
    .default("market")
    .description("本行加载的典枢子组件：market 数据市场 / lib 知识库（预留，暂不开放） / safe 数据安全柜（安装包按行写入，一般无需手改；改动会重启该行）/ which Dianshu component this row activates (set by the bundle patch per row; editing restarts the row)")
    // 故意非 volatile：组件身份变化必须重新激活才能换分支/换工具集。
    // Intentionally NOT volatile: identity changes require re-activation.
    ,
  /** 主 API 域名（内网/测试环境可改）/ API base, editable for staging. */
  apiUrl: z
    .string()
    .default(DEFAULT_API_BASE)
    .description("典枢 API 域名 / Dianshu API base URL")
    .volatile(),
  /** 单请求超时毫秒 / per-request timeout in milliseconds. */
  requestTimeoutMs: z
    .natural()
    .min(1000)
    .default(DEFAULT_TIMEOUT_MS)
    .description("单请求超时（毫秒，≥1000）/ per-request timeout (ms, ≥1000)")
    .volatile(),
  /** 下载输出目录 / download output directory. */
  outputDir: z
    .string()
    .default(DEFAULT_OUTPUT_DIR)
    .description("数据下载输出目录 / output dir for downloads")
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
  /** 链上发布等待上限 / on-chain publish wait budget. */
  downloadPollTimeoutMs: z
    .natural()
    .min(10000)
    .default(600000)
    .description("下载时等待链上发布封装私钥的上限（毫秒，≥10000，默认 10 分钟）/ max wait for the on-chain sealed key during downloads (ms, ≥10000, default 10min)")
    .volatile(),
  /** 知识库站点地址 / knowledge-base site base URL. */
  libBaseUrl: z
    .string()
    .default(DEFAULT_LIB_BASE_URL)
    .description("知识库（knowhere）站点地址，当前为测试环境 / KB site base URL (currently the test environment)")
    .volatile(),
  /** 安全柜 API 域名 / DSBox (domain-backend) API base. */
  dsboxApiUrl: z
    .string()
    .default(DEFAULT_DSBOX_BASE_URL)
    .description("数据安全柜后端 API 域名 / DSBox backend API base URL")
    .volatile(),
  /** 买家命令服务器 / buyer command server (user@host or host). */
  dsboxCmdHost: z
    .string()
    .default("")
    .description("安全柜/可信使用的命令服务器（SSH 目标，如 ubuntu@10.10.10.52；留空则 dv/dianshu CLI 功能不可用）/ SSH target hosting dv & dianshu CLIs (empty disables CLI features)")
    .volatile(),
  /** SSH 默认用户名 / default SSH user when host lacks user@. */
  dsboxCmdUser: z
    .string()
    .default("ubuntu")
    .description("dsboxCmdHost 未写 user@ 时使用的登录用户 / login user appended when dsboxCmdHost has no user@")
    .volatile(),
});

/**
 * 声明依赖的宿主服务缝（见文件头注释）。
 * Host seams this plugin touches.
 */
export const inject = ["tools", "credentials", "skills"];

/**
 * 读取 volatile 字段：兼容「字段对象（.get()）」与「裸值」两种宿主形态。
 * Read a field either as a volatile field-object or a plain value.
 * @template T
 * @param {{get?:() => T}|T|undefined} f 配置字段 / config field
 * @param {T} def 缺省值 / fallback
 * @returns {T}
 */
function fieldVal(f, def) {
  if (f !== null && typeof f === "object" && typeof f.get === "function") {
    const v = f.get();
    return v === undefined || v === "" ? def : v;
  }
  return f === undefined || f === null || f === "" ? def : f;
}

/**
 * 逐个注册工具；撞上「already registered」（两行解析成同一组件的旧配置，
 * 例如没重装就直接升级代码）时跳过并告警，而不是让整个组件行激活失败——
 * 激活失败会污染 profile 重载流程，连无关插件的更新都会被拖住。
 * Register tools one by one. An "already registered" collision (two rows
 * resolving to the same component, e.g. upgrading without reinstalling)
 * is skipped with a warning instead of failing activation — failed
 * activations pollute the profile reload and block unrelated updates.
 * @param {any} ctx
 * @param {Array<object>} specs tool 定义（未经 defineTool 的规格）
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
 * 插件启动：装配 token 存储 → API 客户端 → 注册 12 个工具与内置技能。
 * Plugin activation: wire token store → client → register tools & skills.
 * @param {import("@deepseek-ai/cordis").Context} ctx 宿主上下文 / host context
 * @param {{apiUrl?:any,requestTimeoutMs?:any}} config 当前配置 / live config
 */
export function apply(ctx, config) {
  // 宿主 ctx.logger 两态兼容 + 可调用入口（详见 lib/log.js 头注释）。
  // Host logger comes as factory/object and is NEVER callable — normalize here.
  const log = createLog(resolveLogger(ctx, LOG), LOG);

  // 一个包 = 三个组件行（cordis.patch.yml）：市场 / 知识库 / 安全柜占位。
  // apply 按行 id 分支——每行独立激活，禁用一行不影响其他行。
  // One package, three component rows; apply branches on the row id.
  // 组件身份优先取本行 config.component；fiber.entry.id 只是旧 profile
  // 的兜底探测——实测宿主不保证暴露它，曾经三行全部落进 market 分支，
  // 重复注册直接崩掉激活（还会连累其他插件的更新流程）。
  // Prefer the row's own config.component; the entry-id probe is only a
  // legacy fallback — the host does not reliably expose it, which once
  // made every row take the market branch and crash activation.
  // v0.8.1 行更名：dianshu→dianshu-data、dianshu-safe→dianshu-safebox；
  // 旧 id 保留为别名，兼容尚未刷新行的 profile。
  // Row rename kept legacy ids as aliases for stale profile rows.
  const ROW_ALIASES = { "dianshu-data": "market", "dianshu-safebox": "safe", dianshu: "market", "dianshu-safe": "safe", "dianshu-lib": "lib" };
  const rawRow =
    String(fieldVal(config?.component, "") ||
      ctx.fiber?.entry?.id ||
      ctx.fiber?.entry?.options?.id ||
      "dianshu");
  let rowId = ROW_ALIASES[rawRow] ?? rawRow;
  if (rowId !== "market" && rowId !== "lib" && rowId !== "safe") {
    log(`unknown component "${rawRow}" — falling back to market`);
    rowId = "market";
  }
  log(`activating dianshu component "${rowId}" (v${pkg.version})`);

  // credentials 缝取用时懒查（free-search 同款：服务可能后挂载）。
  // Fetch the credentials seam lazily — it may mount after us.
  const getCredentials = () => ctx.get("credentials");

  // 主站 token 存储：市场行与安全柜行共用同一记录（同一典枢账户通登录）。
  // One main-site token store shared by market & safe rows (same account).
  const tokens = createTokenStore({
    // 注意键名：token-store 解构的是 getCredentials。
    // 之前误写成 `get credentials()` 属性名，解构拿不到 → 永远走
    // 缺省 () => undefined → 所有绑定报「凭据缝不可用」。
    // NOTE: the store destructures `getCredentials`. A `credentials`
    // getter here silently fell back to "no seam" and broke every bind.
    getCredentials,
    log,
  });

  // SSH 密码存储 + 命令服务器 runner（安全柜 dv / 可信使用 dianshu CLI 共用）。
  // SSH password store + runner shared by the dv & secure-usage channels.
  const sshTokens = createTokenStore({
    getCredentials,
    log,
    recordKey: SSH_TOKEN_RECORD_KEY,
    envName: SSH_TOKEN_ENV_NAME,
  });
  // ssh-exec 的 getConnection 约定返回 {host,user}（user@ 前缀在此拆出）。
  // ssh-exec expects {host,user}; split the optional user@ prefix here.
  const getSshConn = () => {
    const raw = String(fieldVal(config?.dsboxCmdHost, "")).trim();
    if (!raw) return { host: "", user: "" };
    const at = raw.indexOf("@");
    if (at === -1) {
      return { host: raw, user: String(fieldVal(config?.dsboxCmdUser, "ubuntu")) || "ubuntu" };
    }
    return { host: raw.slice(at + 1), user: raw.slice(0, at) };
  };
  const getSshHost = () => {
    const c = getSshConn();
    return c.host ? `${c.user}@${c.host}` : "";
  };
  const ssh = createSshRunner({
    getConnection: getSshConn,
    getPassword: () => sshTokens.read(),
    log,
  });

  if (rowId === "safe") {
    // ── 数据安全柜组件 / safe-box component ────────────────────
    // 账户/计费走 dsbox-api（同一主站 token），安全域/实例走买家服务器 dv CLI。
    // Billing via dsbox-api (shared token); domains/instances via dv on server.
    const dsbox = createDsboxClient({
      getBaseURL: () => fieldVal(config?.dsboxApiUrl, DEFAULT_DSBOX_BASE_URL),
      getToken: () => tokens.read(),
      getTimeoutMs: () => Number(fieldVal(config?.requestTimeoutMs, DEFAULT_TIMEOUT_MS)),
      log,
    });
    const getSshInfo = () => ({ host: getSshHost() });
    const specs = buildDsboxToolSpecs({
      client: dsbox,
      tokens,
      ssh,
      sshTokens,
      getSshInfo,
      getOutputDir: () => fieldVal(config?.outputDir, DEFAULT_OUTPUT_DIR),
      log,
    });
    registerTools(ctx, specs, log);
    log(`ready — ${specs.length} tools: ${specs.map((s) => s.name).join(", ")}`);
    return;
  }

  if (rowId === "lib") {
    // ── 知识库组件：留口子 / knowledge base: reserved stub ─────
    // 用户决定（2026-12-01）：test-lib 先不开发，开关打开也不注册
    // 任何工具/卡片/路由——代码（lib-client/lib-tools/playwright lib
    // 变体、登录卡片、docs/reserved/dianshu-kb）全部保留在仓库里，等站点
    // 转正后把本分支恢复即可。
    // Per user decision the KB row is intentionally inert for now; the
    // full implementation stays in the repo, restore this branch later.
    log("knowledge-base row is a reserved placeholder (no tools registered yet)");
    return;
  }

  // ── 数据市场组件（默认行）/ marketplace component ────────────
  // tokens 已在分支前创建（与安全柜共用同一主站凭据）。
  // `tokens` was created above the branches (shared with the safe row).

  // 客户端读配置走 fieldVal：volatile 改动即时生效，无需重启。
  // All client getters read live config so volatile edits take effect.
  const client = createClient({
    getApiBase: () => fieldVal(config?.apiUrl, DEFAULT_API_BASE),
    getTimeoutMs: () => Number(fieldVal(config?.requestTimeoutMs, DEFAULT_TIMEOUT_MS)),
    getToken: () => tokens.read(),
    log,
  });

  // 下载与分析配套（M1/M2）：链客户端 / KMS / 工作区台账。
  // Chain & KMS clients share the token & API base; workspace tracks downloads.
  const chain = createChainClient({
    getBaseURL: () => fieldVal(config?.apiUrl, DEFAULT_API_BASE),
    getToken: () => tokens.read(),
    log,
  });
  const kms = createKmsClient({ log });
  const getOutputDir = () => fieldVal(config?.outputDir, DEFAULT_OUTPUT_DIR);
  const workspace = createWorkspace({ getOutputDir });

  // 注册工具：规格来自 lib/tools.js（纯函数、可单测），
  // defineTool 仅在这里包一层（schema 编译发生在宿主内）。
  // Specs are host-free; defineTool wraps them at registration time.
  // 登录实现统一包一层：helperPage 是 volatile 配置，调用时读最新值。
  // One wrapper for both entry points; helperPage is read live per call.
  const loginImpl = (o = {}) =>
    browserLogin({ ...o, helperPage: Boolean(fieldVal(config?.helperPage, false)) });

  // 两个 volatile 开关现读现用：apiDataKeep 控制 call_api 落盘，
  // downloadPollTimeoutMs 控制链上等待上限。
  // Live-read toggles: api-data persistence & on-chain wait budget.
  const getApiDataKeep = () => fieldVal(config?.apiDataKeep, true) !== false;
  const getDownloadPollTimeoutMs = () =>
    Number(fieldVal(config?.downloadPollTimeoutMs, 600000)) || 600000;

  const specs = buildToolSpecs({
    client, tokens, log, chain, kms, workspace, getOutputDir,
    browserLoginImpl: loginImpl,
    getApiDataKeep,
    getDownloadPollTimeoutMs,
  });
  // v0.8.0：可信使用（买家服务器上的 dianshu CLI）并入市场行。
  // Secure-usage (dianshu CLI on the buyer server) joins the market row.
  specs.push(...buildSecureUsageSpecs({
    client,
    tokens,
    ssh,
    sshTokens,
    getSshInfo: () => ({ host: getSshHost() }),
    log,
  }));
  registerTools(ctx, specs, log);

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
  // The bridge uses deferred ctx.inject(["webServer"]) instead of a
  // top-level seam requirement: headless hosts lack webServer entirely
  // and a hard requirement would break activation (free-search pattern).
  ctx.inject(["webServer"], (sctx) => {
    const routes = makeBridgeRoutes({ tokens, client, log, browserLoginImpl: loginImpl });
    const disposers = [];
    for (const route of routes) {
      try {
        const dispose = sctx.webServer.register(route);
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
