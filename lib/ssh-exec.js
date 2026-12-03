/**
 * 远端 SSH 执行器 / remote SSH command runner（安全可控数据使用 + 安全柜 dv 共用）。
 *
 * 设计（2026-12-01 v3，用户 m07173 + m07572 定调）：
 *  - 服务器地址**每次调用由会话传入**（host 参数），多台按次传，不走配置项。
 *  - 登录用户默认 root；**不支持 root 直连的服务器**用 ubuntu 等普通用户登录
 *    （host 写成 "ubuntu@203.0.113.10" 或单独传 user 参数）。
 *  - 无论哪种登录，dianshu / dv 命令**最终以 root 运行**：非 root 登录时
 *    自动探测 sudo 能力——免密（NOPASSWD）走 `sudo -n`，要密码走
 *    `echo pw | sudo -S`（密码经 stdin 管道，绝不进 argv、绝不落日志）。
 *    两种都不行就明确报错，引导用户去配 NOPASSWD 或换 root。
 *  - 密码按主机存：凭据记录 dianshu/ssh-<slug>（getPassword(host)）。
 *    同一主机既当 SSH 密码、又当 sudo 密码（同一登录用户，语义一致）。
 *  - 实现仍走系统 OpenSSH（spawn ssh），SSH 密码经 SSH_ASKPASS 一次性脚本注入；
 *    不引入 ssh2 之类依赖，避免供应链。
 *
 * Per-call host; login user defaults to root but ordinary users (e.g. ubuntu)
 * are supported for servers that forbid root logins (m07572). Commands always
 * END as root: non-root logins auto-probe sudo — NOPASSWD uses `sudo -n`,
 * password-sudo pipes the stored password through stdin (never argv/logs).
 * System `ssh` binary; the SSH password rides a one-shot SSH_ASKPASS helper.
 */

import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * 单条命令的 shell 引号包裹（POSIX 单引号，内部 ' 转义为 '\''）。
 * POSIX-safe single-quote wrapping for one shell argument.
 * @param {string} s
 */
export function shQuote(s) {
  // POSIX：内部单引号转义为 4 元组 '\''（JS 源里写 "'\\''"）。
  return `'${String(s).replace(/'/g, "'\\''")}'`;
}

/** 默认命令超时（10 分钟——download 可能很久）。 / default command timeout */
export const DEFAULT_EXEC_TIMEOUT_MS = 10 * 60 * 1000;
/** 输出上限：超过即截断并标注。 / output cap */
export const MAX_OUTPUT_CHARS = 20000;

/** 缺省登录用户 / default login user（root 直连优先，普通用户自动 sudo）。 */
export const SSH_USER = "root";

/** 执行错误：带 exitCode / signal / timedOut 标记。 */
export class SshExecError extends Error {
  constructor(message, info = {}) {
    super(message);
    this.name = "SshExecError";
    Object.assign(this, info);
  }
}

/**
 * 解析会话里给的服务器串：host / user@host / ssh://user@host。
 * 0.9.10 起不再强制剥成 root——普通用户前缀被保留（m07572）。
 * Explicit `user` option wins over the prefix; prefix wins over the default.
 *
 * Parse a session-supplied server spec since 0.9.10: `user@host` is honored
 * (servers that forbid root logins), an explicit user option overrides it,
 * and the default stays root.
 * @param {string} spec
 * @param {string} [user] 显式登录用户 / explicit login user
 * @returns {{host: string, user: string}}
 */
export function parseTarget(spec, user = "") {
  const raw = String(spec ?? "").trim().replace(/^ssh:\/\//i, "");
  if (!raw) {
    throw new SshExecError('缺少服务器地址：请在会话里提供命令服务器 IP（如 "203.0.113.10"），多台服务器就按次传。');
  }
  let host = raw;
  let parsedUser = "";
  const at = raw.lastIndexOf("@");
  if (at !== -1) {
    parsedUser = raw.slice(0, at).trim();
    host = raw.slice(at + 1).trim();
  }
  if (!/^[a-zA-Z0-9._-]+$/.test(host) || host.includes(":")) {
    throw new SshExecError(`服务器地址不合法："${spec}"（要 IP 或域名，如 203.0.113.10，可带 ubuntu@ 前缀）`);
  }
  const u = String(user ?? "").trim() || parsedUser || SSH_USER;
  return { host, user: u };
}

/**
 * 危险命令黑名单（保守清单，只拦明显毁机操作；日常运维命令放行）。
 * A conservative deny-list; the agent-side skill carries the stricter
 * read-only convention. Install commands (apt/dpkg) are intentionally
 * allowed — the user explicitly wants the agent to install the CLIs.
 */
const DENY_PATTERNS = [
  /\brm\s+(-[a-z]*[rf][a-z]*\s+)+(\/|\/\*|~|\$HOME)(\s|$)/i, // rm -rf /
  /\bmkfs(\.|\s)/i,
  /\bdd\s+.*\bof=\/dev\//i,
  /:\(\)\s*\{.*\};\s*:/, // fork bomb
  /\bshutdown\b|\breboot\b|\bpoweroff\b/i,
  /\bchmod\s+(-[a-z]+\s+)*777\s+\//i,
  /\bcurl\b[^|]*\|\s*(ba)?sh/i, // curl | sh
  /\bwget\b[^|]*\|\s*(ba)?sh/i,
];

/** 命令是否命中黑名单。 / deny-list check */
export function isDenied(command) {
  return DENY_PATTERNS.some((re) => re.test(command));
}

/**
 * 创建执行器。 / create runner
 *
 * @param {object} deps
 * @param {(host: string) => Promise<string>} [deps.getPassword]
 *   按主机取已保存的 SSH 登录密码（凭据记录 dianshu/ssh-<slug>；
 *   同时用作 sudo 密码——同一登录用户）。空=密钥登录/免密。
 *   Per-host stored login password (doubles as the sudo password).
 * @param {(msg: string) => void} [deps.log]
 * @param {() => number} [deps.getTimeoutMs]
 * @param {Function} [deps.spawnImpl] child_process.spawn 替身（测试注入）/ spawn double
 */
export function createSshRunner({ getPassword = async () => "", log = () => {}, getTimeoutMs = () => DEFAULT_EXEC_TIMEOUT_MS, spawnImpl = spawn }) {
  // 交互式会话登记表：sessionId -> {child, buffer, createdAt, exitCode}。
  // dv/dianshu login 是「打印链接→等用户粘码」的两段式流程，
  // 子进程要跨工具调用存活。会话记住自己的主机，提交时校验。
  // Interactive sessions survive across tool calls (two-phase login flow).
  const sessions = new Map();
  const SESSION_TTL_MS = 10 * 60 * 1000;

  // sudo 能力缓存："user@host" -> "nopass" | "password"。
  // 探测一次记住一次，避免每条命令多一个 ssh 往返。
  // Sudo-capability cache so the probe costs one round-trip per host, not per command.
  const sudoModes = new Map();

  /** 强制结束一个交互会话。 / kill one interactive session */
  function reapSession(id) {
    const s = sessions.get(id);
    if (!s) return false;
    sessions.delete(id);
    try { s.child.kill("SIGKILL"); } catch { /* already gone */ }
    return true;
  }

  /** 公共：解析 host/user + 取密码，拼 ssh 基础参数。 */
  async function buildArgs(remoteCommand, spec, { tty = false, user = "" } = {}) {
    const t = parseTarget(spec, user);
    const password = String((await getPassword(t.host)) ?? "");
    const args = [
      "-o", "BatchMode=no",
      "-o", "StrictHostKeyChecking=accept-new",
      "-o", "NumberOfPasswordPrompts=1",
      "-o", "ConnectTimeout=15",
      "-o", "ServerAliveInterval=30",
    ];
    if (tty) args.push("-tt");
    if (password) {
      args.push("-o", "PreferredAuthentications=password", "-o", "PubkeyAuthentication=no");
    }
    args.push(`${t.user}@${t.host}`, remoteCommand);
    return { args, password, host: t.host, user: t.user };
  }

  /** 公共：askpass 环境变量（密码只进子进程 env，不进 argv/日志）。 */
  function askpassEnv(password, askpassFile) {
    if (!password) return { ...process.env };
    return {
      ...process.env,
      SSH_ASKPASS: askpassFile,
      SSH_ASKPASS_REQUIRE: "force",
      DSH_SSH_ASKPASS_VAR: password,
      DISPLAY: process.env.DISPLAY || ":0",
    };
  }

  /** 写一次性 askpass 脚本，返回目录（用完必须 rm）。 */
  function writeAskpass() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-dianshu-ssh-"));
    const file = path.join(dir, `ap-${randomBytes(6).toString("hex")}.sh`);
    fs.writeFileSync(file, "#!/bin/sh\nprintf '%s\\n' \"$DSH_SSH_ASKPASS_VAR\"\n", { mode: 0o700 });
    return { dir, file };
  }

  /**
   * 底层：跑一条已组装好的远端命令串（不做 sudo 包装），返回结果或抛错。
   * Low level: run one assembled remote string with no sudo wrapping.
   * @param {string} remoteCommand 已含 bash -lc 包装的完整远端串
   * @param {{host?: string, user?: string, stdin?: string, tty?: boolean,
   *          timeoutMs?: number, signal?: AbortSignal, writeStdinOpen?: boolean}} opts
   *   writeStdinOpen：stdin 先写但不关闭（两段式登录用）。
   */
  async function rawExec(remoteCommand, opts = {}) {
    const { args, password, host, user } = await buildArgs(remoteCommand, opts.host, { tty: opts.tty, user: opts.user });
    const timeoutMs = Number(opts.timeoutMs ?? getTimeoutMs?.() ?? 0) > 0
      ? Number(opts.timeoutMs ?? getTimeoutMs()) : DEFAULT_EXEC_TIMEOUT_MS;
    const { dir: askpassDir, file: askpassFile } = writeAskpass();
    const env = askpassEnv(password, askpassFile);

    return await new Promise((resolve, reject) => {
      const child = spawnImpl("ssh", args, {
        env,
        stdio: [opts.stdin !== undefined ? "pipe" : "ignore", "pipe", "pipe"],
      });
      if (opts.stdin !== undefined && child.stdin) {
        child.stdin.on?.("error", () => {}); // EPIPE：远端没读 stdin 就退出
        child.stdin.end(opts.stdin);
      }
      let stdout = "";
      let stderr = "";
      let truncated = false;
      let settled = false;
      const finish = (fn) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        opts.signal?.removeEventListener?.("abort", onAbort);
        fs.rmSync(askpassDir, { recursive: true, force: true });
        fn();
      };
      const collect = (buf, chunk) => {
        const next = buf + String(chunk);
        if (next.length > MAX_OUTPUT_CHARS) {
          truncated = true;
          return next.slice(0, MAX_OUTPUT_CHARS);
        }
        return next;
      };
      child.stdout?.on("data", (c) => { stdout = collect(stdout, c); });
      child.stderr?.on("data", (c) => { stderr = collect(stderr, c); });

      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        finish(() => reject(new SshExecError(`命令执行超时（${Math.round(timeoutMs / 1000)}s），已终止。`, { timedOut: true, command: remoteCommand })));
      }, timeoutMs);

      const onAbort = () => {
        child.kill("SIGKILL");
        finish(() => reject(new SshExecError("执行已取消。", { aborted: true, command: remoteCommand })));
      };
      if (opts.signal) {
        if (opts.signal.aborted) { onAbort(); return; }
        opts.signal.addEventListener?.("abort", onAbort, { once: true });
      }

      child.on("error", (err) => {
        finish(() => reject(new SshExecError(`无法启动 ssh：${err.message}`, { spawnError: true })));
      });
      child.on("close", (code) => {
        finish(() => {
          // 密码错误/主机不可达时 ssh 退出码 255 且 stderr 有提示。
          if (code === 255) {
            const hint = /Permission denied/i.test(stderr)
              ? `（${user}@${host} 的登录密码不对或未保存：让用户在会话里给出密码，用 dsbox_config(action="set_ssh_password", host=…, sshPassword=…) 保存）`
              : /Host key verification|Connection (timed out|refused|closed)|No route to host/i.test(stderr)
                ? `（连不上 ${host}：检查网络/防火墙；首次连接主机指纹已自动接受 accept-new）`
                : "";
            reject(new SshExecError(`ssh 退出码 255 ${hint}。stderr: ${stderr.slice(0, 400) || "(空)"}`, { code, command: remoteCommand }));
            return;
          }
          resolve({ stdout, stderr, code: code ?? -1, truncated, host, user });
        });
      });
    });
  }

  /**
   * 探测某主机的 sudo 能力（0.9.10）：先试 `sudo -n true`（免密），
   * 失败再判定为密码模式（要求已保存登录密码）。结果按 user@host 缓存。
   * Probe sudo capability: NOPASSWD via `sudo -n true`, else password mode
   * (which needs the stored login password). Cached per user@host.
   * @param {string} spec host 或 user@host
   * @param {string} user 显式登录用户 / explicit user
   * @param {string} password 已保存的登录密码 / stored login password
   * @param {object} opts 透传 timeoutMs/signal
   * @returns {Promise<"nopass"|"password">}
   */
  async function probeSudo(spec, user, password, opts = {}) {
    const t = parseTarget(spec, user);
    const key = `${t.user}@${t.host}`;
    const cached = sudoModes.get(key);
    if (cached) return cached;
    let mode;
    try {
      // 探测命令直接跑（不包 sudo），rc=0 即 NOPASSWD。
      const r = await rawExec(`sudo -n true`, { host: t.host, user: t.user, timeoutMs: 30000, signal: opts.signal });
      mode = r.code === 0 ? "nopass" : "password";
    } catch (err) {
      // 探测本身连不上就原样抛（网络/密码问题与 sudo 无关）。
      if (err instanceof SshExecError && err.timedOut) throw err;
      mode = "password";
    }
    if (mode === "password" && !password) {
      throw new SshExecError(
        `${t.user}@${t.host} 需要 sudo 密码但该主机的密码还没保存：请让用户在会话里给出密码并用 dsbox_config(action="set_ssh_password", host="${t.host}", sshPassword=…) 保存；` +
        `或给 ${t.user} 配置 sudo NOPASSWD（推荐，运维免密更安全）；或改用 root 直连。`,
      );
    }
    sudoModes.set(key, mode);
    log(`ssh-exec: sudo mode for ${key} = ${mode}`);
    return mode;
  }

  /**
   * 组装最终远端串：root 直连原样；非 root 按探测模式包 sudo。
   * Assemble the final remote string: bare for root, sudo-wrapped otherwise.
   * @param {string} command 业务命令 / business command
   * @param {"nopass"|"password"} mode sudo 模式 / sudo mode
   */
  function wrapSudo(command, mode) {
    const inner = `bash -lc ${shQuote(command)}`;
    return mode === "nopass" ? `sudo -n ${inner}` : `sudo -S -p '' ${inner}`;
  }

  /**
   * 在远端执行一条 shell 命令（最终以 root 运行）。
   * Run one shell command remotely — always ends as root (m07173+m07572).
   *
   * @param {string} command 完整 shell 串（Agent 拼好，如 `dv instance list --format json`）
   * @param {{host: string, user?: string, signal?: AbortSignal, timeoutMs?: number, stdin?: string, tty?: boolean}} opts
   *   host：会话提供的服务器地址（必填，可带 user@ 前缀）；user：显式登录用户（优先于前缀）。
   *   stdin：写进子进程标准输入（授权码等，绝不进 argv）；密码型 sudo 时，
   *   存储密码会自动排在 stdin 最前供 sudo -S 吃掉，剩余给命令本身。
   * @returns {Promise<{stdout: string, stderr: string, code: number, truncated: boolean, host: string, user: string}>}
   */
  async function exec(command, opts = {}) {
    if (isDenied(command)) {
      throw new SshExecError(`命令命中安全黑名单，已拒绝执行：${command.slice(0, 120)}`);
    }
    const t = parseTarget(opts.host, opts.user);
    if (t.user === SSH_USER) {
      // root 直连：统一 bash -lc 包装（0.9.10 起保证 CLI 在 PATH 里，与 sudo 路径一致）。
      // Root direct: one bash -lc wrapper (guarantees CLI PATH, same as the sudo path).
      return await rawExec(`bash -lc ${shQuote(command)}`, { ...opts, host: t.host, user: t.user });
    }
    const password = String((await getPassword(t.host)) ?? "");
    const mode = await probeSudo(t.host, t.user, password, opts);
    // 密码型 sudo：sudo -S 从 stdin 读第一行密码；业务 stdin（若有）接在后面。
    // Password-sudo: sudo -S eats the first stdin line; business stdin follows.
    const stdin = mode === "password"
      ? `${password}\n${opts.stdin ?? ""}`
      : opts.stdin;
    return await rawExec(wrapSudo(command, mode), { ...opts, host: t.host, user: t.user, stdin });
  }

  /** 便捷：执行并期望成功（exit 0），失败抛错带 stderr 摘要。 */
  async function execOk(command, opts) {
    const r = await exec(command, opts);
    if (r.code !== 0) {
      const sudoHint = /sudo: .*(incorrect password|try again|a password is required)/i.test(r.stderr)
        ? "（sudo 密码不对：更新该主机保存的密码，或配置 NOPASSWD）"
        : /sudo: .*(not in the sudoers|permission denied)/i.test(r.stderr)
          ? "（该用户无 sudo 权限：换 root 直连或给用户加 sudoers）"
          : "";
      throw new SshExecError(`命令退出码 ${r.code}：${command.slice(0, 120)}${sudoHint}\nstderr: ${(r.stderr || "(空)").slice(0, 500)}`, { code: r.code });
    }
    return r;
  }

  /**
   * 两段式交互登录：start 拉起 `dv auth login` / `dianshu login`
   * （-tt 假终端），抓输出里的登录链接；submit 把用户粘回的授权码写进
   * stdin 并等待命令结束。会话 10 分钟过期自动回收。
   * 命令最终以 root 运行：root 直连裸跑；普通用户包 sudo（密码型先把
   * 存储密码喂进 stdin 第一行，sudo -S 吃掉后进程常驻等授权码）。
   * Two-phase interactive login under a pty, ending as root in both modes.
   */
  async function loginStart(remoteCommand, { host, user = "", settleMs = 6000 } = {}) {
    // 同 exec：过黑名单，但登录命令本身是白名单语义的只读拉起。
    if (isDenied(remoteCommand)) {
      throw new SshExecError(`命令命中安全黑名单，已拒绝执行：${remoteCommand.slice(0, 120)}`);
    }
    // 清掉过期会话（简单惰性回收，不装定时器）。
    const nowTs = Date.now();
    for (const [id, s] of sessions) {
      if (nowTs - s.createdAt > SESSION_TTL_MS) reapSession(id);
    }
    const t = parseTarget(host, user);
    let finalCommand = `bash -lc ${shQuote(remoteCommand)}`;
    let sudoPwFirst = "";
    if (t.user !== SSH_USER) {
      const password = String((await getPassword(t.host)) ?? "");
      const mode = await probeSudo(t.host, t.user, password, {});
      finalCommand = wrapSudo(remoteCommand, mode);
      // 密码型：密码要先写进 stdin（不关闭），sudo -S 吃掉后命令常驻。
      if (mode === "password") sudoPwFirst = `${password}\n`;
    }
    const { args, password, host: resolvedHost } = await buildArgs(finalCommand, t.host, { tty: true, user: t.user });
    const { dir, file } = writeAskpass();
    const env = askpassEnv(password, file);
    const child = spawnImpl("ssh", args, { env, stdio: ["pipe", "pipe", "pipe"] });
    if (sudoPwFirst && child.stdin) {
      child.stdin.on?.("error", () => {});
      child.stdin.write(sudoPwFirst); // 不 end：后面还要写授权码
    }
    const id = randomBytes(6).toString("hex");
    const session = { child, buffer: "", createdAt: Date.now(), exitCode: undefined, host: resolvedHost, user: t.user };
    const collect = (c) => {
      session.buffer += String(c);
      if (session.buffer.length > MAX_OUTPUT_CHARS) session.buffer = session.buffer.slice(-MAX_OUTPUT_CHARS);
    };
    child.stdout?.on("data", collect);
    child.stderr?.on("data", collect);
    child.on("error", (err) => { session.error = err; });
    child.on("close", (code) => { session.exitCode = code; });
    // 等命令把链接打印出来（settleMs 静默窗口），再回收快照返回。
    await new Promise((res) => setTimeout(res, settleMs));
    fs.rmSync(dir, { recursive: true, force: true });
    if (session.exitCode !== undefined && session.exitCode !== 0 && !/授权|登录|code|url|http/i.test(session.buffer)) {
      sessions.delete(id);
      throw new SshExecError(`登录命令启动失败（退出码 ${session.exitCode}）：${session.buffer.slice(0, 400)}`, { code: session.exitCode });
    }
    sessions.set(id, session);
    // 输出里提取 http(s) 链接（CLI 会打印登录 URL）。
    const urlMatch = session.buffer.match(/https?:\/\/[^\s'"）)]+/);
    return { sessionId: id, url: urlMatch ? urlMatch[0] : "", output: session.buffer.slice(-2000), host: resolvedHost };
  }

  /** 提交授权码并等待命令结束。 / submit the pasted code, await completion */
  async function loginSubmit(sessionId, code, { waitMs = 30000, host = "" } = {}) {
    const s = sessions.get(sessionId);
    if (!s) throw new SshExecError(`登录会话不存在或已过期（sessionId=${sessionId}），请重新发起登录。`);
    // 防拿错会话：多台服务器时，提交必须落在发起登录的那台主机上。
    // Guard against cross-host mixups when several servers are in play.
    if (host && parseTarget(host).host !== parseTarget(s.host).host) {
      throw new SshExecError(`登录会话不属于主机 ${host}（发起于 ${s.host}）：请先在正确主机 login_start。`);
    }
    if (s.exitCode !== undefined) {
      sessions.delete(sessionId);
      throw new SshExecError(`登录命令已退出（${s.exitCode}），请重新发起登录。输出尾部：${s.buffer.slice(-400)}`);
    }
    s.child.stdin.on?.("error", () => {});
    s.child.stdin.write(`${code}\n`);
    // 等命令自然结束（登录成功通常 1-3 秒）。
    const started = Date.now();
    while (s.exitCode === undefined && Date.now() - started < waitMs) {
      await new Promise((res) => setTimeout(res, 500));
    }
    const exit = s.exitCode;
    sessions.delete(sessionId);
    try { s.child.kill("SIGKILL"); } catch { /* gone */ }
    if (exit === undefined) {
      throw new SshExecError(`等待登录完成超时。输出尾部：${s.buffer.slice(-400)}`);
    }
    if (exit !== 0) {
      throw new SshExecError(`登录失败（退出码 ${exit}）：${s.buffer.slice(-500)}`, { code: exit });
    }
    return { output: s.buffer.slice(-2000) };
  }

  /** 会话主机查询（login_submit 校验用）。 / session host lookup */
  function sessionHost(sessionId) {
    return sessions.get(sessionId)?.host ?? "";
  }

  return {
    exec,
    execOk,
    loginStart,
    loginSubmit,
    reapSession,
    sessionHost,
    // 按主机取已保存密码（供上层做「密码未保存」提示；绝不写日志）。
    getPassword: async (host) => String((await getPassword(String(host ?? "").trim())) ?? ""),
  };
}
