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

/** 凭据记录键：<插件 scope>/<id>（dsh-credentials 记录命名规范） */
export const TOKEN_RECORD_KEY = "dianshu/token";

/** 环境变量引用名（POSIX 标识符形态，引用与 env 同名互通） */
export const TOKEN_ENV_NAME = "DIANSHU_TOKEN";

/** 知识库（knowhere）会话 token 的记录键与 env 名——与主站 token 是
 * 两套独立凭据（test-lib 站用 Bearer knowhere_session_token）。
 *  KB session token keys — a SEPARATE credential from the main-site token. */
export const LIB_TOKEN_RECORD_KEY = "dianshu/libToken";
export const LIB_TOKEN_ENV_NAME = "DIANSHU_LIB_TOKEN";
// SSH 密码（买家命令服务器）——独立记录键，v0.8.0 安全柜/可信使用共用。
// SSH password for the buyer command server (shared by safe-box & usage).
export const SSH_TOKEN_RECORD_KEY = "dianshu/sshPassword";
export const SSH_TOKEN_ENV_NAME = "DIANSHU_SSH_PASSWORD";

/**
 * 创建 token 存储句柄。
 * Create the token store handle.
 *
 * @param {object} deps
 * @param {() => any} [deps.getCredentials] ctx.credentials 的懒取函数
 *        （服务可能晚于本插件挂载，构造期快照会拿到 undefined）
 *        Lazy accessor — the seam may mount after plugin init.
 * @param {(msg:string)=>void} [deps.log] 调试日志 / debug logger
 * @param {string} [deps.recordKey] 记录键（主站缺省 dianshu/token；
 * 知识库实例传 dianshu/libToken）/ record key override
 * @param {string} [deps.envName] 引用/env 名（缺省 DIANSHU_TOKEN）/ ref name override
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
  recordKey = TOKEN_RECORD_KEY,
  envName = TOKEN_ENV_NAME,
} = {}) {
  // 实例内统一用局部键名：下面所有 read/set/clear/status 只碰这两个值。
  // All tiers below use exactly these two instance-scoped keys.
  const KEY = recordKey;
  const ENV = envName;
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
    // Reference tier — resolve layers stored value over environment.
    if (cred?.resolve) {
      try {
        const hit = await cred.resolve(ENV);
        if (hit?.value) return String(hit.value).trim();
      } catch (err) {
        log(`resolve failed, degrading: ${err?.message ?? err}`);
      }
    }
    // 3) 兜底：裸环境变量（宿主无 credentials 缝时的开发路径）。
    // Last resort: bare env var (dev path without the seam).
    return (process.env[ENV] ?? "").trim();
  }

  /**
   * 保存 token（应用内登录）。优先写记录，旧宿主退写引用。
   * Persist a token: record preferred, reference on older hosts.
   * @param {string} token
   */
  async function set(token) {
    const cred = seam();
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
    if (cred?.set) {
      // 精简宿主退路：写成 DIANSHU_TOKEN 引用。
      // Fallback hosts: store as the DIANSHU_TOKEN reference.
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
    if (cred?.deleteRecord) await cred.deleteRecord(KEY).catch(() => {});
    if (cred?.unset) await cred.unset(ENV).catch(() => {});
  }

  /**
   * 登录态元信息（绝不返回值本身，可安全进 UI/日志）。
   * Login-state metadata — never the value; safe for UI and logs.
   * @returns {Promise<{configured:boolean, source:string}>}
   */
  async function status() {
    const cred = seam();
    if (cred?.describeRecord) {
      try {
        const info = await cred.describeRecord(KEY);
        if (info?.configured) return { configured: true, source: "record" };
      } catch {
        /* 继续探测引用层 / fall through to the reference tier */
      }
    }
    if (cred?.describe) {
      try {
        const info = await cred.describe(ENV);
        if (info?.configured) return { configured: true, source: "reference" };
      } catch {
        /* 继续探测 env / fall through */
      }
    }
    return process.env[ENV]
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
