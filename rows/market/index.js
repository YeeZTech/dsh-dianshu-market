/**
 * 典枢数据市场组件行（子路径入口 dsh-dianshu-market/market）
 * Dianshu MARKETPLACE component row (subpath entry).
 *
 * v0.9.0 组件化重构：一个包 = 三个 profile 行，每行用【子路径 name】
 * （dsh-dianshu-market/market、/kb、/safe）指向各自的模块。
 * 组件身份由「导入哪个模块」决定——不再依赖 config.component 判别字段，
 * 也不依赖宿主不保证暴露的 fiber.entry.id（v0.7.0 曾因后者三行全落
 * market 分支、重复注册崩溃）。
 * Subpath rows are the documented multi-plugin-per-package mechanism
 * (host-plugin.md): each subpath exports its own apply/Config/inject,
 * and the host resolves per-row locale/icon as `<subpath>/locale/*.json`
 * and `<subpath>/icon`. Identity is the module itself — no discriminator
 * field, no entry-id probing.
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

import { DEFAULT_API_BASE, DEFAULT_TIMEOUT_MS, createClient } from "../../lib/client.js";
import { buildToolSpecs } from "../../lib/tools.js";
import { createTokenStore } from "../../lib/token-store.js";
import { PackageSkillProvider } from "../../lib/skills.js";
import { createLog, resolveLogger } from "../../lib/log.js";
import { createChainClient } from "../../lib/chain.js";
import { createKmsClient } from "../../lib/kms.js";
import { createWorkspace } from "../../lib/workspace.js";
import { makeBridgeRoutes } from "../../lib/web-api.js";
import { browserLogin } from "../../lib/browser-login.js";
// 兄弟行的 Config schema：配置桥需要三行的字段元数据（市场行统一挂载，
// 服务全部三行）。kb/safe 模块无副作用，导入仅取其导出的 schema。
// Sibling row schemas: the config bridge (mounted once on the market row)
// serves all three rows; importing kb/safe modules is side-effect-free.
import { Config as KB_CONFIG } from "../kb/index.js";
import { Config as SAFE_CONFIG } from "../safe/index.js";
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

/** 展开开头的 ~ / expand a leading ~ to the home directory. */
function expandHome(p) {
  if (typeof p !== "string" || !p) return p;
  if (p === "~") return os.homedir();
  if (p.startsWith("~/") || p.startsWith("~\\")) return path.join(os.homedir(), p.slice(2));
  return p;
}

/**
 * 市场组件配置 schema（渲染进设置页，只有本行看得到这些字段）。
 * Market-row config schema — rendered into settings for THIS row only.
 * 全部 volatile：改动就地生效、不重启插件（configuration.md 语义）。
 * All volatile: edits apply in place, no restart.
 */
export const Config = z.object({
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
  /** 链上发布等待上限 / on-chain publish wait budget. */
  downloadPollTimeoutMs: z
    .natural()
    .min(10000)
    .default(600000)
    .description("下载时等待链上发布封装私钥的上限（毫秒，≥10000，默认 10 分钟）/ max wait for the on-chain sealed key during downloads (ms, ≥10000, default 10min)")
    .volatile(),
});

/**
 * 声明依赖的宿主服务缝 / host seams this row requires.
 * webServer 走延迟 ctx.inject（登录卡片桥），不进顶层声明——
 * 无头宿主没有这个缝，硬声明会直接激活失败。
 * webServer is attached lazily so headless hosts still activate.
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
 * 逐个注册工具；撞上「already registered」（旧 profile 行没重装、
 * 多行仍指向同一入口）时跳过并告警，而不是让整个组件行激活失败——
 * 激活失败会污染 profile 重载流程，连无关插件的更新都会被拖住。
 * Register tools one by one; an "already registered" collision (stale
 * profile rows not refreshed by reinstall) is skipped with a warning
 * instead of failing activation, which would pollute the reload flow.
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

  // 客户端读配置走 fieldVal：volatile 改动即时生效，无需重启。
  // All client getters read live config so volatile edits take effect.
  const client = createClient({
    getApiBase: () => fieldVal(config?.apiUrl, DEFAULT_API_BASE),
    getTimeoutMs: () => Number(fieldVal(config?.requestTimeoutMs, DEFAULT_TIMEOUT_MS)),
    getToken: () => tokens.read(),
    log,
  });

  // 下载配套：链客户端 / KMS / 工作区台账。
  // Chain & KMS clients share the token & API base; workspace tracks downloads.
  const chain = createChainClient({
    getBaseURL: () => fieldVal(config?.apiUrl, DEFAULT_API_BASE),
    getToken: () => tokens.read(),
    log,
  });
  const kms = createKmsClient({ log });
  // 用户在设置里可填 ~/ 前缀路径；宿主原样透传字符串，这里自行展开。
  // The host passes config strings verbatim, so expand a leading ~/ here.
  const getOutputDir = () => expandHome(fieldVal(config?.outputDir, DEFAULT_OUTPUT_DIR));
  const workspace = createWorkspace({ getOutputDir });

  // 登录实现包一层：helperPage 是 volatile 配置，调用时读最新值。
  // One wrapper; helperPage is read live per call.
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
      configRows: [
        { rowId: "dianshu-data", schema: Config },
        { rowId: "dianshu-lib", schema: KB_CONFIG },
        { rowId: "dianshu-safebox", schema: SAFE_CONFIG },
      ],
      getConfigEditor: () => ctx.get("configEditor"),
    });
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
