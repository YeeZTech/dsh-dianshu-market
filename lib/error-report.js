/**
 * 零依赖 Sentry 上报 / Dependency-free Sentry error reporting.
 *
 * 为什么不用 `@sentry/node`：插件坚持零运行时依赖（装不上、体积、供应链）。
 * Sentry 的 store API 本身就是普通 HTTP：POST <dsn 推出来的地址>，
 * 带 `X-Sentry-Auth` 头 + 一个 JSON 事件体，返回 `{id}` 即成功。
 * Why not `@sentry/node`: this plugin keeps zero runtime dependencies.
 * Sentry's store endpoint is plain HTTP — POST a JSON event with an
 * `X-Sentry-Auth` header and it answers `{id}`.
 *
 * DSN 是【公开标识】，只允许写入事件、不能读取项目数据；真正要保密的
 * 是 auth token（本项目从不使用）。因此 DSN 可以随插件分发。
 * A DSN is a public write-only identifier — safe to ship. Auth tokens are
 * never used here.
 *
 * 安全边界：事件里不允许出现 token / cookie / 私钥 / 文件内容；
 * `scrubPayload()` 在发送前递归脱敏，键名命中即替换为 "[redacted]"。
 * Safety: tokens, cookies, private keys and file contents never leave the
 * process — `scrubPayload()` redacts by key name before sending.
 */

import { randomUUID } from "node:crypto";

/** DSN 形如 https://<public-key>@<host>/<project-id> / shape of a Sentry DSN. */
const DSN_PATTERN = /^(https?):\/\/([^@/]+)@([^/]+)\/(\d+)$/;

/**
 * Cordis 日志级别数字：error=0、warn=1、info=2、debug=3。
 * 数字越小越严重，exporter 用「targetLevel < level 就跳过」做过滤。
 * Cordis log levels are numeric: error=0 ... debug=3; smaller is more severe.
 */
export const LOG_LEVEL = Object.freeze({ ERROR: 0, WARN: 1, INFO: 2, DEBUG: 3 });

/** 日志级别 → 名字，下标即级别数字 / level number to name. */
const LOG_LEVEL_NAMES = ["error", "warn", "info", "debug"];

/** 同一条日志的静默窗口（毫秒）：窗口内重复出现只上报一次。 */
const LOG_DEDUPE_MS = 60_000;
/** 统计窗口长度（毫秒）/ throttle window length. */
const LOG_WINDOW_MS = 60_000;
/** 单个窗口内最多上报条数，防止日志风暴打爆配额 / max reports per window. */
const LOG_MAX_PER_WINDOW = 20;
/** fingerprint 表最多保留的键数，超出时清理过期项 / cap for the dedupe map. */
const LOG_FINGERPRINT_CAP = 200;

/** 递归深度上限 / max nesting depth in the scrubbed payload. */
const MAX_DEPTH = 4;
/** 单个字符串截断长度 / per-string truncation length. */
const MAX_STRING = 500;
/** 命中这些键名就不发原值 / key names whose values never leave the machine. */
const SENSITIVE_KEY =
  /token|cookie|secret|password|passwd|authorization|private|pkey|skey|keystore|dsn|api[-_]?key/i;

/**
 * 解析 DSN → store 端点。非法 DSN 返回 null（= 不上报，而不是报错）。
 * Parse a DSN into its store endpoint; invalid DSNs simply disable reporting.
 * @param {unknown} dsn 配置里的 DSN 字符串 / raw DSN string
 * @returns {{url: string, publicKey: string, projectId: string}|null}
 */
export function parseDsn(dsn) {
  const match = DSN_PATTERN.exec(String(dsn ?? "").trim());
  if (!match) return null;
  const [, protocol, publicKey, host, projectId] = match;
  return {
    url: `${protocol}://${host}/api/${projectId}/store/`,
    publicKey,
    projectId,
  };
}

/**
 * 递归脱敏：敏感键整体替换，长字符串截断，数组/对象限深限量。
 * Recursively redact sensitive keys and truncate oversized values.
 * @param {unknown} value 任意上下文 / arbitrary context value
 * @param {number} [depth] 当前深度 / current depth
 * @returns {unknown}
 */
export function scrubPayload(value, depth = 0) {
  if (depth > MAX_DEPTH) return "[truncated]";
  if (value == null) return value;
  if (typeof value === "string") {
    return value.length > MAX_STRING
      ? `${value.slice(0, MAX_STRING)}…[truncated ${value.length} chars]`
      : value;
  }
  if (typeof value !== "object") return value;
  if (Array.isArray(value)) {
    return value.slice(0, 20).map((item) => scrubPayload(item, depth + 1));
  }
  const out = {};
  for (const [key, child] of Object.entries(value).slice(0, 30)) {
    out[key] = SENSITIVE_KEY.test(key) ? "[redacted]" : scrubPayload(child, depth + 1);
  }
  return out;
}

/**
 * 构造一个 Sentry event 体。唯一非 HTTP 的部分，单独导出便于单测。
 * Build the event body — the only non-HTTP part, exported for tests.
 * @param {object} input
 * @param {Error} input.error 原始异常 / thrown value
 * @param {Record<string,unknown>} [input.tags] 事件标签 / event tags
 * @param {Record<string,unknown>} [input.extra] 附加上下文（已脱敏）/ context
 * @param {string} [input.release] 形如 dsh-dianshu-market@0.11.1 / release id
 * @param {string} [input.environment] production / test / environment
 * @returns {object} Sentry event payload
 */
export function buildEvent({ error, tags = {}, extra = {}, release, environment }) {
  const err = error instanceof Error ? error : new Error(String(error ?? "unknown error"));
  const tool = typeof tags.tool === "string" ? tags.tool : "";
  const version = String(release ?? "").split("@")[1] ?? "";
  return {
    // Sentry 要求 32 位小写十六进制（UUID 去横线）/ 32 lowercase hex chars.
    event_id: randomUUID().replace(/-/g, ""),
    timestamp: Date.now() / 1000,
    platform: "node",
    level: "error",
    message: `${tool ? `tool ${tool}` : "plugin"} failed: ${err.name}: ${err.message}`,
    exception: {
      values: [{ type: err.name, value: err.message }],
    },
    release,
    environment,
    tags: { plugin: "dsh-dianshu-market", ...tags },
    extra: { ...extra, stack: String(err.stack ?? "").slice(0, 2000) },
    sdk: { name: "dsh-dianshu-market", version },
  };
}

/**
 * 上报一个异常。永远不抛：网络失败、DSN 非法都只是返回 null。
 * Report one error. Never throws — network issues simply return null.
 * @param {object} input
 * @param {string} input.dsn 配置里的 DSN / configured DSN
 * @param {Error} input.error 异常 / thrown value
 * @param {Record<string,unknown>} [input.tags] 事件标签 / tags
 * @param {Record<string,unknown>} [input.extra] 附加上下文 / context
 * @param {string} [input.release] release 标识 / release id
 * @param {string} [input.environment] 环境名 / environment
 * @param {typeof fetch} [input.fetchImpl] 测试注入 / injectable fetch
 * @param {number} [input.timeoutMs] 超时（毫秒）/ timeout in ms
 * @returns {Promise<string|null>} event id or null
 */
export async function reportError({
  dsn,
  error,
  tags,
  extra,
  release,
  environment,
  fetchImpl = globalThis.fetch,
  timeoutMs = 8000,
}) {
  const parsed = parseDsn(dsn);
  if (!parsed || typeof fetchImpl !== "function") return null;
  // 双保险：调用方已脱敏过 arguments，这里再对整包 extra 脱一次。
  // Defence in depth: callers scrub, and the reporter scrubs again.
  const event = buildEvent({ error, tags, extra: scrubPayload(extra ?? {}), release, environment });
  const signal =
    typeof AbortSignal?.timeout === "function" ? AbortSignal.timeout(timeoutMs) : undefined;
  try {
    const response = await fetchImpl(parsed.url, {
      method: "POST",
      signal,
      headers: {
        "content-type": "application/json",
        // Sentry 旧版 store 头；sentry_key 就是 DSN 前半截 public key。
        "x-sentry-auth": `Sentry sentry_version=7, sentry_client=dsh-dianshu-market/${event.sdk.version}, sentry_key=${parsed.publicKey}`,
      },
      body: JSON.stringify(event),
    });
    return response?.ok ? event.event_id : null;
  } catch {
    // 网络/超时/DNS 失败都只是「没报上去」，不能影响工具本身。
    return null;
  }
}

/**
 * 把 logger 的 `args` 拼成一行人类可读文本。
 * 第一个参数是 Error 时直接用它的栈；其余对象序列化并脱敏。
 * Flatten logger arguments into one readable line.
 * @param {unknown[]} args `message.args` / logger arguments
 * @returns {string}
 */
export function formatLogMessage(args) {
  if (!Array.isArray(args) || args.length === 0) return "";
  const [first, ...rest] = args;
  if (first instanceof Error) {
    return String(first.stack || first.message).slice(0, MAX_STRING * 4);
  }
  let text = typeof first === "string" ? first : stringifyLogValue(first);
  for (const item of rest) text += ` ${stringifyLogValue(item)}`;
  return text.slice(0, MAX_STRING * 4);
}

/**
 * 单个日志参数的安全字符串化（错误取 message，对象脱敏后再 JSON）。
 * Safe stringification for one log argument.
 * @param {unknown} value
 * @returns {string}
 */
function stringifyLogValue(value) {
  if (value instanceof Error) return value.message;
  if (typeof value === "string") return value;
  if (typeof value === "object" && value !== null) {
    try {
      return JSON.stringify(scrubPayload(value));
    } catch {
      return "[unserializable]";
    }
  }
  return String(value);
}

/**
 * 把日志参数转成可 JSON 序列化的形式：Error 变成 `{name, message}`，
 * 否则 Sentry 里会显示成 `{}`（Error 没有可枚举属性）。
 * Convert log arguments into JSON-friendly values; plain Error objects
 * serialize as `{}` otherwise.
 * @param {unknown[]} args
 * @returns {unknown[]}
 */
export function serializeLogArguments(args) {
  if (!Array.isArray(args)) return [];
  return args.slice(0, 10).map((value) => {
    if (value instanceof Error) {
      return { name: value.name, message: value.message };
    }
    return value;
  });
}

/**
 * 由 Cordis logger exporter 收到的结构化消息，构造并发送一条 Sentry 事件。
 * 这是一个「纯逻辑 + 注入依赖」的工厂，便于单测；真正注册 exporter 用
 * `installLoggerReporter()`。
 * Build the handler that turns Cordis log messages into Sentry events.
 *
 * 为什么需要它：工具层只能捕获「工具执行抛错」，而宿主内部、其他插件、
 * 后台任务打的错误日志并不经过工具层。exporter 是 Cordis 唯一的全局
 * 日志出口，挂在它上面才能覆盖「所有 logger.error / logger.warn」。
 * @param {object} [options]
 * @param {string} [options.dsn] Sentry DSN；空串 = 关闭
 * @param {string} [options.release] 形如 dsh-dianshu-market@0.11.1
 * @param {string} [options.environment] production / test
 * @param {boolean} [options.includeWarnings] 是否连 warn 一起报，默认 true
 * @param {typeof fetch} [options.fetchImpl] 测试注入 / injectable fetch
 * @param {() => number} [options.now] 测试注入的时钟 / clock
 * @returns {(message: {name?: string, type?: string, level?: number, args?: unknown[]}) => void}
 */
export function createLogHandler({
  dsn,
  release,
  environment,
  includeWarnings = true,
  fetchImpl,
  now = Date.now,
} = {}) {
  // 同一 fingerprint 的最近上报时间；窗口内重复出现直接丢弃。
  const lastSeen = new Map();
  let windowStart = 0;
  let windowCount = 0;

  return function logHandler(message) {
    // DSN 不合法/为空时整个上报关闭，不做任何事。
    if (!parseDsn(dsn)) return;
    const type = typeof message?.type === "string" ? message.type : "error";
    // 只关心 error，可选 warn；info/debug 一律丢弃（量大且无价值）。
    if (type !== "error" && !(includeWarnings && type === "warn")) return;

    const name = typeof message?.name === "string" ? message.name : "unknown";
    const text = formatLogMessage(message?.args);
    if (!text) return;

    const stamp = now();
    // ① 相同来源 + 相同文本，一分钟内只报一次，避免循环报错刷屏。
    const fingerprint = `${name}|${type}|${text.slice(0, 200)}`;
    const previous = lastSeen.get(fingerprint);
    if (previous != null && stamp - previous < LOG_DEDUPE_MS) return;
    // ② 每分钟总量上限，超出的直接丢弃（宁可少报，不能把配额打爆）。
    if (stamp - windowStart >= LOG_WINDOW_MS) {
      windowStart = stamp;
      windowCount = 0;
    }
    if (windowCount >= LOG_MAX_PER_WINDOW) return;
    lastSeen.set(fingerprint, stamp);
    windowCount += 1;
    // 防止长跑进程里 Map 无限增长：超过上限时清理已过期的指纹。
    if (lastSeen.size > LOG_FINGERPRINT_CAP) {
      for (const [key, seenAt] of lastSeen) {
        if (stamp - seenAt > LOG_DEDUPE_MS) lastSeen.delete(key);
      }
    }

    // 用 Error 承载日志文本，这样 Sentry 里也能看到「这是日志，不是异常对象」。
    const error = new Error(`[${name}] ${text}`);
    error.name = `Logger${type.charAt(0).toUpperCase()}${type.slice(1)}`;
    void reportError({
      dsn,
      error,
      release,
      environment,
      fetchImpl,
      tags: { source: "logger", logger: name, log_type: type },
      extra: { arguments: scrubPayload(serializeLogArguments(message?.args)) },
    }).catch(() => {});
  };
}

/** 已经装过 exporter 的 Context，防止 market/safe 两行重复注册导致双倍上报。 */
const installedContexts = new WeakSet();

/**
 * 把上报 handler 注册成 Cordis 的全局日志 exporter。
 *
 * `ctx.logger.exporter()` 内部用 `ctx.effect()`，插件卸载/重载时自动移除，
 * 不会在宿主里留下悬挂监听器。
 * Register the handler as a global Cordis log exporter; it is disposed with
 * the plugin fiber automatically.
 * @param {any} ctx Cordis context
 * @param {(message: any) => void} handler 由 createLogHandler 产出
 * @param {object} [options]
 * @param {boolean} [options.includeWarnings] 决定 exporter 层放行到哪个级别
 * @returns {(() => void)|null} 卸载函数；未安装时返回 null
 */
export function installLoggerReporter(ctx, handler, { includeWarnings = true } = {}) {
  if (!ctx?.logger || typeof ctx.logger.exporter !== "function") return null;
  if (typeof handler !== "function") return null;
  // logger 是全局服务：同一 Context 只装一次。
  if (installedContexts.has(ctx)) return null;
  installedContexts.add(ctx);
  const dispose = ctx.logger.exporter({
    // 级别数字越小越严重；error=0。要让 warn 也进来，阈值放到 1。
    levels: { default: includeWarnings ? LOG_LEVEL.WARN : LOG_LEVEL.ERROR },
    export: handler,
  });
  return typeof dispose === "function" ? dispose : null;
}
