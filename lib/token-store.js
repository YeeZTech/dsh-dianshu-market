/**
 * 典枢 token 凭据存储（DSH credentials 适配层）
 * Dianshu token credential store (adapter over the DSH credentials seam).
 *
 * 设计要点 / Design:
 * - 官方规范（configuration.md）：应用内登录得到的密钥必须存
 *   `ctx.credentials` 记录（record），绝不写进插件配置。
 *   DSH doctrine: in-app sign-in secrets live as credentials RECORDS,
 *   never in plugin configuration.
 * - 记录键为 `<owner>/<id>` 形态：本插件用 "dianshu/token"。
 *   Record keys are "<owner>/<id>"; we use "dianshu/token".
 * - 解析顺序 / Resolution order:
 *   1) credentials 记录（插件内登录写入的）/ record written via dianshu_login
 *   2) credentials 引用 "DIANSHU_TOKEN"（可在 .env 维护）/ reference DIANSHU_TOKEN
 *   3) 进程环境变量 DIANSHU_TOKEN / process.env fallback
 * - 对 credentials 缝全部「能力探测」式调用：方法缺失或抛错都降级到
  * 下一层，绝不让插件崩在这里。
 *   Every seam call is probed defensively; failures degrade, never crash.
 */

// v0.9.11：记录键格式统一过 credential-key 守卫，杜绝历史上
// libToken/sshPassword/ssh/<host> 三种非法形态再次写入。
// All record keys go through the credential-key guard (v0.9.11).
import { hostRecordKey } from "./credential-key.js";
import { activeEnvName } from "./env.js";

/** 凭据记录键：<插件 scope>/<id>（dsh-credentials 记录命名规范） */
export const TOKEN_RECORD_KEY = "dianshu/token";

/**
 * 测试环境的 token 记录键（v0.11.2 起）。
 * 为什么要分键：记录键原先不带环境，切 env=test 后拿存量生产 token 去请求
 * test API 必然 401（2026-12-24 实测），两环境来回切就得反复重新登录。
 * 分键后两套登录态共存；生产保持原键，不动任何存量凭据。
 * Test-env token record key: the shared key made a production token get
 * replayed against the test API (always 401). Production keeps the old
 * key so stored credentials are untouched.
 */
export const TOKEN_RECORD_KEY_TEST = "dianshu/token-test";

/** 环境变量引用名（POSIX 标识符形态，引用与 env 同名互通） */
export const TOKEN_ENV_NAME = "DIANSHU_TOKEN";

/** 测试环境的引用/env 名（同理与生产分开）/ test-env reference & env name. */
export const TOKEN_ENV_NAME_TEST = "DIANSHU_TOKEN_TEST";

/**
 * 当前环境的主站 token 凭据键。
 * Main-site token keys for the ACTIVE environment (resolved per call —
 * env is volatile and may flip without re-constructing the store).
 * @returns {{recordKey:string, envName:string}}
 */
export function mainTokenKeys() {
  return activeEnvName() === "test"
    ? { recordKey: TOKEN_RECORD_KEY_TEST, envName: TOKEN_ENV_NAME_TEST }
    : { recordKey: TOKEN_RECORD_KEY, envName: TOKEN_ENV_NAME };
}

/** 知识库（knowhere）会话 token 的记录键与 env 名——与主站 token 是
 * 两套独立凭据（test-lib 站用 Bearer knowhere_session_token）。
 *  KB session token keys — a SEPARATE credential from the main-site token.
 *  v0.9.11: old key "dianshu/libToken" had an uppercase segment — illegal
 *  since host rc.5 (it can brick the credentials service at boot) → now
 *  "dianshu/lib-token". */
export const LIB_TOKEN_RECORD_KEY = "dianshu/lib-token";
export const LIB_TOKEN_ENV_NAME = "DIANSHU_LIB_TOKEN";
// SSH 密码（买家命令服务器）——独立记录键，v0.8.0 安全柜/可信使用共用。
// SSH password for the buyer command server (shared by safe-box & usage).
// v0.9.9（用户 m07173）：多台服务器 → 记录键按主机分条。
// v0.9.11：全部键对齐宿主校验（^[a-z][a-z0-9-]*$ 两段）——
// 按主机键 `dianshu/ssh-<slug>`（点号等转连字符，如
// dianshu/ssh-10-10-10-52）；旧单键 `dianshu/sshPassword` 大写非法，
// 更名为 `dianshu/ssh-password`。历史非法形态（`dianshu/ssh/<host>`、
// `dianshu/sshPassword`）宿主已把存量文件改成合法同款名，本插件
// 不再触碰。
// Since 0.9.11 every key is host-legal: per-host `dianshu/ssh-<slug>`,
// legacy single `dianshu/ssh-password`. Illegal legacy shapes are gone.
export const SSH_TOKEN_RECORD_KEY = "dianshu/ssh-password"; // legacy single key / 旧单键
export const SSH_TOKEN_ENV_NAME = "DIANSHU_SSH_PASSWORD"; // legacy; no longer read / 不再读取
/** 按主机键前缀（hosts() 扫描用；旧单键同前缀，需另行排除） */
export const SSH_TOKEN_RECORD_PREFIX = "dianshu/ssh-";

/**
 * 创建 token 存储句柄。
 * Create the token store handle.
 *
 * @param {object} deps
 * @param {() => any} [deps.getCredentials] ctx.credentials 的懒取函数
 *        （服务可能晚于本插件挂载，构造期快照会拿到 undefined）
 *        Lazy accessor — the seam may mount after plugin init.
 * @param {(msg:string)=>void} [deps.log] 调试日志 / debug logger
 * @param {string} [deps.recordKey] 记录键（知识库实例传 dianshu/lib-token；
 *        **缺省=主站 token，跟随当前环境**：生产 dianshu/token、
 *        test dianshu/token-test）/ record key; omitted = env-scoped main key
 * @param {string|null} [deps.envName] 引用/env 名（缺省同样跟随环境；
 *        显式 null=跳过引用/env 层）/ ref name; omitted = env-scoped
 * @returns {{
 *   read: () => Promise<string>,
 *   set: (token: string) => Promise<void>,
 *   clear: () => Promise<void>,
 *   status: () => Promise<{configured:boolean, source:string}>,
 *   mask: (t?: string) => string,
 * }}
 */
export function createTokenStore({
  getCredentials = () => undefined,
  log = () => {},
  recordKey = undefined,
  envName = undefined,
} = {}) {
  // 实例内统一用局部键名：下面所有 read/set/clear/status 只碰这两个值。
  // 缺省（主站）每次调用现解环境——env 是 volatile，构造期快照会把 token
  // 锁死在旧环境上；显式传入（KB 固定键 / SSH null）则原样直通。
  // All tiers below use exactly these two instance-scoped keys. The main
  // store resolves its keys per call because env is volatile; explicit
  // keys (KB / SSH-null) pass through untouched.
  const resolveKey = () => (recordKey === undefined ? mainTokenKeys().recordKey : recordKey);
  const resolveEnv = () => (envName === undefined ? mainTokenKeys().envName : envName);
  /**
   * read/set/clear/status 各自的入口：现取缝对象再探测能力。
   * Per-call seam fetch, then capability probing on the fresh object.
   * @returns {any} credentials 服务或 undefined / seam or undefined
   */
  function seam() {
    return getCredentials();
  }

  /**
   * 读取当前 token；空串=未登录（全模块统一语义）。
   * Read current token; "" means signed out (canonical everywhere).
   * @returns {Promise<string>}
   */
  async function read() {
    const cred = seam();
    const KEY = resolveKey();
    const ENV = resolveEnv();
    // 1) 记录层：payload 形状由本插件自定义 {kind:"grant",payload:{token}}。
    // Record tier — payload shape owned by this plugin.
    if (cred?.readRecord) {
      try {
        const rec = await cred.readRecord(KEY);
        const t = rec?.payload?.token;
        if (typeof t === "string" && t.trim() !== "") return t.trim();
      } catch (err) {
        // 记录不可读不算致命：降级继续查引用/env。
        // Unreadable record is not fatal — degrade to ref/env.
        log(`readRecord failed, degrading: ${err?.message ?? err}`);
      }
    }
    // 2) 引用层：resolve 自带「存储 > 环境」分层（dsh-credentials 语义）。
    // envName 显式传 null 的实例（按主机分键的 SSH 密码）跳过 2/3 层：
    // 环境变量没有按主机分键的语义，串机比漏读更糟。
    // Instances with envName===null (per-host SSH passwords) skip tiers 2/3:
    // an env var cannot be host-scoped; cross-host leakage beats a miss.
    if (ENV && cred?.resolve) {
      try {
        const hit = await cred.resolve(ENV);
        if (hit?.value) return String(hit.value).trim();
      } catch (err) {
        log(`resolve failed, degrading: ${err?.message ?? err}`);
      }
    }
    // 3) 兜底：裸环境变量（宿主无 credentials 缝时的开发路径）。
    // Last resort: bare env var (dev path without the seam).
    return (ENV ? process.env[ENV] ?? "" : "").trim();
  }

  /**
   * 保存 token（应用内登录）。优先写记录，旧宿主退写引用。
   * Persist a token: record preferred, reference on older hosts.
   * @param {string} token
   */
  async function set(token) {
    const cred = seam();
    const KEY = resolveKey();
    const ENV = resolveEnv();
    const clean = String(token ?? "").trim();
    // 空 token 拒写：空引用在缝语义里等于「缺失」，写了反而误导状态。
    // Empty writes rejected — an empty stored ref counts as absent anyway.
    if (!clean) throw new Error("token 不能为空 / token must not be empty");
    if (cred?.modifyRecord) {
      // savedAt 供 UI 展示「上次登录时间」，不参与认证逻辑。
      // savedAt is display metadata, never part of auth.
      await cred.modifyRecord(KEY, () => ({
        kind: "grant",
        payload: { token: clean, savedAt: new Date().toISOString() },
      }));
      return;
    }
    if (ENV && cred?.set) {
      // 精简宿主退路：写成 DIANSHU_TOKEN 引用（envName=null 的按主机实例跳过）。
      // Fallback hosts: store as the env-named reference (skipped when ENV null).
      await cred.set(ENV, clean);
      return;
    }
    throw new Error("当前宿主没有凭据存储能力 / credentials seam unavailable");
  }

  /**
   * 退出登录：删记录 + 清引用（两层都幂等）。
   * Sign out: delete record + unset ref (both idempotent).
   */
  async function clear() {
    const cred = seam();
    const KEY = resolveKey();
    const ENV = resolveEnv();
    if (cred?.deleteRecord) await cred.deleteRecord(KEY).catch(() => {});
    if (ENV && cred?.unset) await cred.unset(ENV).catch(() => {});
  }

  /**
   * 登录态元信息（绝不返回值本身，可安全进 UI/日志）。
   * Login-state metadata — never the value; safe for UI and logs.
   * @returns {Promise<{configured:boolean, source:string}>}
   */
  async function status() {
    const cred = seam();
    const KEY = resolveKey();
    const ENV = resolveEnv();
    if (cred?.describeRecord) {
      try {
        const info = await cred.describeRecord(KEY);
        if (info?.configured) return { configured: true, source: "record" };
      } catch {
        /* 继续探测引用层 / fall through to the reference tier */
      }
    }
    if (ENV && cred?.describe) {
      try {
        const info = await cred.describe(ENV);
        if (info?.configured) return { configured: true, source: "reference" };
      } catch {
        /* 继续探测 env / fall through */
      }
    }
    return ENV && process.env[ENV]
      ? { configured: true, source: "env" }
      : { configured: false, source: "none" };
  }

  /**
   * token 掩码：保留首尾各 4 位，用于日志与回显。
   * Mask to head/tail 4 chars for logs and echo-back.
   * @param {string} [t]
   * @returns {string}
   */
  function mask(t) {
    if (!t) return "(无 / none)";
    const s = String(t);
    if (s.length <= 8) return "****";
    return `${s.slice(0, 4)}…${s.slice(-4)}`;
  }

  return { read, set, clear, status, mask };
}

/**
 * 主机名规范化（凭据记录键用）：剥 user@ 前缀与 :端口，转小写。
 * Normalize a host spec for the record key: strip user@ and :port, lowercase.
 * @param {string} host
 * @returns {string}
 */
export function normalizeHostKey(host) {
  let h = String(host ?? "").trim().replace(/^ssh:\/\//i, "");
  const at = h.indexOf("@");
  if (at !== -1) h = h.slice(at + 1);
  const colon = h.indexOf(":");
  if (colon !== -1) h = h.slice(0, colon);
  return h.toLowerCase();
}

/**
 * 按主机存取的 SSH 密码簿（v0.9.9，用户 m07173：一台机器一条记录）。
 * Per-host SSH password book. Record keys `dianshu/ssh-<slug>` (v0.9.11,
 * host-legal format); the legacy single record `dianshu/ssh-password` is
 * still READ as a fallback so upgrades don't lose the stored password.
 *
 * @param {object} deps
 * @param {() => any} [deps.getCredentials] lazy credentials seam / 懒取缝
 * @param {(msg: string) => void} [deps.log]
 * @returns {{
 *   read: (host: string) => Promise<string>,
 *   set: (host: string, password: string) => Promise<void>,
 *   clear: (host: string) => Promise<void>,
 *   hosts: () => Promise<Array<string>>,
 *   hasLegacy: () => Promise<boolean>,
 * }}
 */
export function createSshPasswordBook({ getCredentials = () => undefined, log = () => {} } = {}) {
  /** 记录键：前缀 + 规范化主机 / record key */
  // v0.9.11：键必须通过宿主记录键校验（两段、每段 ^[a-z][a-z0-9-]*$）。
  // hostRecordKey 内部已校验；normalizeHostKey 保留给展示/比较。
  const keyFor = (host) => hostRecordKey(host);

  /** 安全调用 credentials（缝缺失/方法缺失一律降级）。 */
  const creds = () => {
    try { return getCredentials(); } catch { return undefined; }
  };

  async function read(host) {
    const c = creds();
    const key = keyFor(host);
    try {
      const rec = c?.readRecord ? await c.readRecord(key) : (c?.describeRecord ? undefined : undefined);
      const value = rec?.payload?.password ?? rec?.value?.payload?.password ?? rec?.password;
      if (typeof value === "string" && value) return value;
    } catch (err) {
      log(`ssh-password-book: readRecord failed for ${key}: ${err?.message ?? err}`);
    }
    // 旧单键兼容（modifyRecord 原子读，避免依赖 readRecord 形态）。
    // Legacy single record fallback via modifyRecord (atomic read).
    try {
      if (typeof c?.modifyRecord === "function") {
        let legacy = "";
        await c.modifyRecord(SSH_TOKEN_RECORD_KEY, (rec) => {
          legacy = rec?.payload?.password ?? "";
          return rec; // 只读：原样返回，不改动 / read-only passthrough
        });
        if (legacy) return legacy;
      }
    } catch { /* degrade / 降级 */ }
    // env 兜底（单主机场景仍可用；多主机时可能拿错，故仅在显式设置时生效）。
    // Env fallback kept for single-server users (documented caveat).
    const env = String(process.env[SSH_TOKEN_ENV_NAME] ?? "");
    return env;
  }

  async function set(host, password) {
    const c = creds();
    if (typeof c?.modifyRecord !== "function") {
      throw new Error("当前宿主没有凭据存储能力，无法保存 SSH 密码。");
    }
    const key = keyFor(host);
    await c.modifyRecord(key, () => ({
      kind: "grant",
      payload: { password: String(password), savedAt: Date.now() },
    }));
  }

  async function clear(host) {
    const c = creds();
    const key = keyFor(host);
    try { if (typeof c?.deleteRecord === "function") await c.deleteRecord(key); } catch (err) {
      log(`ssh-password-book: delete failed: ${err?.message ?? err}`);
    }
  }

  /** 已存密码的主机清单（listRecords 可用时；否则空数组）。
   *  v0.9.11：前缀 dianshu/ssh- 同时命中旧单键 dianshu/ssh-password，
   *  这里显式排除；slug 还原成展示用主机名。 */
  async function hosts() {
    const c = creds();
    try {
      const all = typeof c?.listRecords === "function" ? await c.listRecords() : [];
      return (Array.isArray(all) ? all : [])
        .map((r) => (typeof r === "string" ? r : r?.key))
        .filter((k) => typeof k === "string" && k.startsWith(SSH_TOKEN_RECORD_PREFIX))
        .filter((k) => k !== SSH_TOKEN_RECORD_KEY)
        .map((k) => k.slice(SSH_TOKEN_RECORD_PREFIX.length));
    } catch {
      return [];
    }
  }

  /** 旧单键是否存在（用于状态里提示迁移）。 */
  async function hasLegacy() {
    const c = creds();
    try {
      if (typeof c?.modifyRecord !== "function") return false;
      let exists = false;
      await c.modifyRecord(SSH_TOKEN_RECORD_KEY, (rec) => { exists = Boolean(rec?.payload?.password); return rec; });
      return exists;
    } catch {
      return false;
    }
  }

  return { read, set, clear, hosts, hasLegacy };
}
