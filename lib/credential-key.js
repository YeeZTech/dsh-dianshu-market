/**
 * 凭据记录键的格式守卫（v0.9.11）。
 * Credential RECORD-KEY format guard (v0.9.11).
 *
 * 背景 / why this exists:
 * 宿主 dsh-credentials（0.2.2-rc.5 起）对记录键做严格校验：
 *   <scope>/<id> 两段，每段必须匹配 ^[a-z][a-z0-9-]*$（小写字母开头，
 *   只允许小写字母/数字/连字符）。任何一次 modifyRecord/readRecord/
 *   deleteRecord 传入非法键都会抛错；更糟的是历史写入配置文件的非法键
 *   会在启动时炸掉整个 credentials 服务，连带 connection、
 *   sessionController 等全部起不来（本机 2026-12-03 实际发生过）。
 * The host validates record keys as two segments `<scope>/<id>`, each
 * matching ^[a-z][a-z0-9-]*$. An invalid key throws at call time, and an
 * invalid key persisted in the credentials file bricks the whole
 * credentials service at boot. This module guarantees the plugin NEVER
 * writes or reads a key the host would reject.
 *
 * 本文件零宿主依赖，可独立测试。/ Zero host imports; unit-testable.
 */

/** 单段规则 / one segment rule */
export const RECORD_SEGMENT_RE = /^[a-z][a-z0-9-]*$/u;
/** 完整记录键规则：恰好两段 / full record-key rule: exactly two segments */
export const RECORD_KEY_RE = /^[a-z][a-z0-9-]*\/[a-z][a-z0-9-]*$/u;

/**
 * 这个键宿主能接受吗？/ Would the host accept this key?
 * @param {unknown} key
 * @returns {boolean}
 */
export function isRecordKey(key) {
  return typeof key === "string" && RECORD_KEY_RE.test(key);
}

/**
 * 把任意字符串洗成合法单段：小写、非 [a-z0-9-] 转连字符、
 * 折叠/去首尾连字符；首字符不是字母则补前缀字母。
 * Sanitize an arbitrary string into one valid segment.
 *
 * @param {string} raw 任意输入（主机名、路径片段等）/ anything
 * @param {string} [prefix] 首字符兜底用的小写字母 / fallback leading letter
 * @returns {string} 合法段（可能为空串，调用方负责兜底）/ valid segment
 */
export function sanitizeSegment(raw, prefix = "k") {
  let s = String(raw ?? "").toLowerCase();
  s = s.replace(/[^a-z0-9-]+/gu, "-"); // 点号/下划线/冒号/中文 → '-'
  s = s.replace(/-{2,}/gu, "-").replace(/^-+|-+$/gu, "");
  if (s && !/^[a-z]/u.test(s)) s = `${prefix}-${s}`; // 数字开头补前缀
  return s;
}

/**
 * 主机 → SSH 密码记录键。
 * Host → SSH password record key: `dianshu/ssh-<slug>`.
 *
 * 例：10.10.10.52 → dianshu/ssh-10-10-10-52；
 *     ubuntu@203.0.113.10 → dianshu/ssh-203-0-113-10；
 *     box.example.com → dianshu/ssh-box-example-com。
 * 与旧格式 `dianshu/ssh/<host>` 的区别：旧键非法（三段+点号），
 * 本函数产出的键全部通过宿主校验。
 *
 * @param {string} host 可含 user@ 前缀 / may carry a user@ prefix
 * @returns {string} 合法记录键 / valid record key
 * @throws {Error} 主机为空或清洗后为空段 / empty host
 */
export function hostRecordKey(host) {
  let bare = String(host ?? "").trim().toLowerCase().replace(/^ssh:\/\//i, "");
  if (!bare) throw new Error("SSH 主机名为空 / empty host");
  const at = bare.indexOf("@");
  if (at !== -1) bare = bare.slice(at + 1);
  const slug = sanitizeSegment(bare, "h");
  // 数字开头的主机（纯 IP）不再补 "h-"：与宿主升级时对存量键的
  // 就地改名规则一致（dianshu/ssh/<ip> → dianshu/ssh-<ip-with-dashes>），
  // 保证 0.9.11 读写命中用户凭据文件里已有的那条记录。
  // Pure-IP hosts keep `ssh-10-10-10-52` (no "h-" prefix) so the key
  // matches the in-place rename the host applied to legacy records.
  const finalSlug = slug.replace(/^h-/, "");
  const key = `dianshu/ssh-${finalSlug}`;
  if (!isRecordKey(key)) throw new Error(`SSH 主机名无法转成合法凭据键：${host}`);
  return key;
}
