/**
 * 服务器侧 CLI 登录态检查 / CLI session guard for the buyer server.
 *
 * 背景（用户 m07173 实测截图）：服务器上的 dianshu / dv 是**独立登录态**，
 * 会过期、也可能登着别的账号：
 *   root@demo:~# dianshu whoami
 *   ✗ 失败,用户未登录或登录失效
 *   root@demo:~# dv auth whoami
 *   认证用户名: demo-user … 登录状态: 已过期
 * 规则：跑业务命令前先探一次登录态；**过期**或**登录用户与主站账户
 * 不一致**时，自动发起两段式重新登录（返回授权链接 + sessionId），
 * 而不是让命令带着坏状态跑下去。
 *
 * Probe `dianshu whoami` / `dv auth whoami` before real work; when the CLI
 * session is expired — or belongs to a different Dianshu account than the
 * plugin's logged-in one — auto-start the two-phase re-login.
 */

/** whoami 输出里判定「没登录」的关键字（两种 CLI 文案都覆盖）。 */
/** Keywords that mark a dead session in either CLI's whoami output. */
const DEAD_RE = /未登录|登录失效|登录已过期|已过期|expired|not logged in/i;

/**
 * 解析 dv auth whoami 输出（--format json 优先，退到文本行）。
 * Parse dv whoami: JSON first, plain-text lines as fallback.
 * @param {string} text
 * @returns {{loggedIn: boolean, user: string}}
 */
export function parseDvWhoami(text) {
  const t = String(text ?? "").trim();
  let loggedIn = null;
  let user = "";
  // JSON 形态（字段名以实测为准，防御式取多种键）。
  // Defensive key probing — the JSON shape is not contract-stable.
  try {
    const j = JSON.parse(t);
    const o = j?.data ?? j ?? {};
    const status = String(o.loginStatus ?? o.status ?? o["登录状态"] ?? "");
    if (status) loggedIn = !DEAD_RE.test(status);
    user = String(o.username ?? o.userName ?? o["认证用户名"] ?? o.authUserName ?? "");
  } catch {
    // 文本形态：认证用户名: X / 登录状态: 已过期
    // Plain text: "认证用户名: X" / "登录状态: 已过期"
    const u = t.match(/认证用户名\s*[:：]\s*(\S+)/);
    if (u) user = u[1];
    const st = t.match(/登录状态\s*[:：]\s*(.+)/);
    if (st) loggedIn = !DEAD_RE.test(st[1]);
    else if (DEAD_RE.test(t)) loggedIn = false;
  }
  if (loggedIn === null) loggedIn = !DEAD_RE.test(t) && t !== "";
  return { loggedIn, user: user.trim() };
}

/**
 * 解析 dianshu whoami 输出（纯文本）。
 * Parse dianshu whoami (plain text). Success prints account info;
 * failure is the literal "失败,用户未登录或登录失效".
 * @param {string} text
 * @returns {{loggedIn: boolean, user: string}}
 */
export function parseDianshuWhoami(text) {
  const t = String(text ?? "").trim();
  let user = "";
  const u = t.match(/(?:用户名|账号|user(?:name)?)\s*[:：]\s*(\S+)/i);
  if (u) user = u[1];
  const dead = DEAD_RE.test(t) || t === "";
  return { loggedIn: !dead, user: user.trim() };
}

/**
 * 主站账户与 CLI 登录名是否对得上（宽松匹配：任一非空字段相等即可；
 * 拿不到比对信息时**不**判不一致——宁可少打扰）。
 * Loose account match: any non-empty pair equal ⇒ same user. When either
 * side lacks identity info we do NOT call it a mismatch (avoid nagging).
 * @param {{dsUserNo?: string, userNo?: string}} account 主站资料 / site profile
 * @param {string} cliUser whoami 报的登录名 / CLI-reported username
 * @returns {boolean}
 */
export function accountMatches(account, cliUser) {
  const cli = String(cliUser ?? "").trim();
  if (!cli) return true; // CLI 没报名字：不据此判不一致 / no name, no verdict
  const a = account ?? {};
  const ids = [a.dsUserNo, a.userNo].map((x) => String(x ?? "").trim()).filter(Boolean);
  if (ids.length === 0) return true; // 主站没资料：放行 / site side blind
  return ids.some((id) => id.toLowerCase() === cli.toLowerCase());
}

/**
 * 确保 CLI 登录态可用；不可用时自动发起两段式登录。
 * Ensure a usable CLI session; on dead/mismatched state, start re-login.
 *
 * @param {object} deps
 * @param {import("./ssh-exec.js").SshRunner} deps.ssh
 * @param {string} deps.host 服务器地址 / server spec from the conversation
 * @param {"dianshu"|"dv"} deps.which 探哪个 CLI / which CLI to probe
 * @param {() => Promise<object|null>} [deps.getAccount] 主站账户（比对用，可缺省）
 * @param {(msg: string) => void} [deps.log]
 * @returns {Promise<null|{reason: string, url: string, sessionId: string, output: string}>}
 *   null=登录态可用；否则为重发登录信息（调用方把它转成给用户的指引）。
 *   null when healthy; otherwise the re-login kickoff payload.
 */
export async function ensureCliLogin({ ssh, host, which, getAccount = null, log = () => {} }) {
  const probeCmd = which === "dv" ? "dv auth whoami --format json 2>&1" : "dianshu whoami 2>&1";
  let out = "";
  try {
    const r = await ssh.exec(probeCmd, { host, timeoutMs: 60 * 1000 });
    out = String(r.stdout ?? "") + String(r.stderr ?? "");
  } catch (err) {
    // 探测本身失败（CLI 没装/连不上）：不吞——交给上层原样报错。
    // Probe transport failure: rethrow so callers surface the real cause.
    throw err;
  }
  const parsed = which === "dv" ? parseDvWhoami(out) : parseDianshuWhoami(out);
  let reason = "";
  if (!parsed.loggedIn) {
    reason = `${which} CLI 未登录或登录已过期`;
  } else if (getAccount) {
    let account = null;
    try {
      account = await getAccount();
    } catch (err) {
      log(`cli-session: account lookup failed: ${err?.message ?? err}`);
    }
    if (account && !accountMatches(account, parsed.user)) {
      reason = `${which} CLI 登录的是「${parsed.user}」，与当前典枢账户不一致`;
    }
  }
  if (!reason) return null;
  // 过期/不一致 → 自动拉起两段式重新登录（root 直连或普通用户自动 sudo）。
  // Dead or wrong account → auto-kick the two-phase re-login as root.
  const loginCmd = which === "dv" ? "dv auth login" : "dianshu login";
  const r = await ssh.loginStart(loginCmd, { host, settleMs: 6000 });
  log(`cli-session: re-login started for ${which}@${r.host} (${reason})`);
  return { reason, url: r.url, sessionId: r.sessionId, output: String(r.output ?? "") };
}

/**
 * 把 ensureCliLogin 的结果转成给用户看的指引文本。
 * Render the re-login payload into user-facing guidance text.
 * @param {{reason: string, url: string, sessionId: string}} info
 * @param {"dianshu"|"dv"} which
 * @returns {string}
 */
export function reloginGuidance(info, which) {
  return [
    `⚠️ ${info.reason}，已自动发起重新登录。`,
    `请在浏览器打开：${info.url || "(未抓到链接，见输出尾部)"}`,
    "完成典枢登录后，把页面上显示的「授权码」发回来，我来收尾（login_submit）。",
    `sessionId=${info.sessionId}`,
  ].join("\n");
}
