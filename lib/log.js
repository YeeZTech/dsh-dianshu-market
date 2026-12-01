/**
 * 宿主日志适配器 / host logger adapter
 *
 * 背景（0.3.1 装用失败 #3 的教训）：宿主 `ctx.logger` 的形状跨版本有两态——
 *  ① 工厂函数：`ctx.logger(name)` → 返回【带 .info/.warn/.error 方法的对象】；
 *  ② 直接就是 Logger 对象（老宿主/未接线时甚至可能是 undefined）。
 * 两种形态都【不可调用】。此前 index.js 把返回值当函数 `log(msg)` 直接调，
 * 宿主里 apply 一跑到日志行就抛 `TypeError: log is not a function`。
 * 参考实现：dsh-plugin-wallpaper-engine/lib/log.js（本文件是其精简复刻）、
 * dsh-free-search（`ctx.logger?.warn?.("…")` 的防御式用法）。
 *
 * Background: the host logger is an OBJECT with level methods (or a factory
 * returning one) — never a callable. Our tests mocked it as callable and
 * missed the crash. This adapter normalizes both host shapes into one
 * callable `log(text, level?)` + `.info/.warn/.error`, with a console mirror
 * so failures stay visible even when the platform channel is absent.
 */

const LEVELS = ["error", "warn", "info"];

/**
 * 造一个可调用日志入口。
 * Build a callable log entry point over the platform logger.
 * @param {{error?:Function,warn?:Function,info?:Function}|null|undefined} logger
 * 平台 logger（`ctx.logger(name)` 的产物，或 ctx.logger 本体）
 * @param {string} name 行前缀 `[<name>]` / line prefix
 * @returns {(text:any, level?:string) => void} 可调用，且带三档方法
 */
export function createLog(logger, name) {
  const prefix = `[${name}] `;

  /** 写一行：平台通道优先，console 兜底；两头都哑也不上抛。 */
  const write = (level, text) => {
    const line = prefix + String(text == null ? "" : text);
    try {
      const method = logger && logger[level];
      if (typeof method === "function") method.call(logger, line);
      else if (typeof logger === "function") logger(line); // 极端形态兜底
    } catch {
      /* 平台通道失败不影响 console 镜像 */
    }
    try {
      // console 镜像：error/warn 必打；info 也打——插件日志量小，
      // 装用排障期「多打点日志」比安静更有用（用户明确要求）。
      // Console mirror: keep info too; verbose beats silent while debugging.
      (console[level] || console.log)(line);
    } catch {
      /* 终端不可写不是调用点的错 / unwritable console is not the caller's fault */
    }
  };

  const log = (text, level) => write(LEVELS.includes(level) ? level : "info", text);
  for (const level of LEVELS) log[level] = (text) => write(level, text);
  return log;
}

/**
 * 从宿主 ctx 解析出平台 logger 对象（兼容工厂/本体两态）。
 * Resolve the platform logger object from ctx, both host shapes.
 * @param {any} ctx 宿主上下文 / host context
 * @param {string} scope 日志域 / logger scope name
 * @returns {object|null}
 */
export function resolveLogger(ctx, scope) {
  try {
    if (typeof ctx?.logger === "function") return ctx.logger(scope);
    if (ctx?.logger && typeof ctx.logger === "object") return ctx.logger;
  } catch {
    /* logger 接线失败退回 null，console 镜像兜底 */
  }
  return null;
}
