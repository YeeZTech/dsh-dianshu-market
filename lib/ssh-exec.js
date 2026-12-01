/**
 * 远端 SSH 执行器 / remote SSH command runner（安全可控数据使用 + 安全柜 dv 共用）。
 *
 * 设计（2026-12-01 v2，用户 m07173 定调）：
 *  - 服务器地址**每次调用由会话传入**（host 参数），不再走配置项——
 *    买家可能有多台命令服务器，配置里写死一台反而误导。
 *  - 登录用户**一律 root**：dianshu / dv 两个官方 CLI 的登录态与
 *    dvagentd socket 都是 root-only，非 root 登录后状态对不上。
 *    传了 user@host 前缀会被剥掉并提示（ubuntu@ → root@）。
 *  - 密码按主机存：凭据记录 dianshu/ssh/<host>（getPassword(host)），
 *    不落盘、不进 argv、不进日志；未保存且服务器要密码时报错引导。
 *  - 实现仍走系统 OpenSSH（spawn ssh），密码经 SSH_ASKPASS 一次性脚本注入；
 *    不引入 ssh2 之类依赖，避免供应链。
 *
 * Per-call host, always root, per-host stored password. System `ssh`
 * binary; password rides a one-shot SSH_ASKPASS helper (never argv/logs).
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

/** 强制登录用户 / forced login user — root, no exceptions (m07173). */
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
 * 解析会话里给的服务器串：允许 host / root@host / ubuntu@host（剥前缀）。
 * Parse a session-supplied server spec; any user@ prefix is stripped to root.
 * @param {string} spec
 * @returns {{host: string, note: string}}
 */
export function parseTarget(spec) {
  const raw = String(spec ?? "").trim().replace(/^ssh\/\//i, "");
  if (!raw) {
    throw new SshExecError('缺少服务器地址：请在会话里提供命令服务器 IP（如 "203.0.113.10"），多台服务器就按次传。');
  }
  let host = raw;
  let note = "";
  const at = raw.lastIndexOf("@");
  if (at !== -1) {
    const user = raw.slice(0, at).trim();
    host = raw.slice(at + 1).trim();
    if (user && user !== SSH_USER) {
      note = `（登录用户已按规范强制为 root：忽略 "${user}@" 前缀）`;
    }
  }
  if (!/^[a-zA-Z0-9._-]+$/.test(host) || host.includes(":")) {
    throw new SshExecError(`服务器地址不合法："${spec}"（要 IP 或域名，如 203.0.113.10，可带 root@ 前缀）`);
  }
  return { host, note };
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
 *   按主机取已保存的 SSH 密码（凭据记录 dianshu/ssh/<host>；空=无密码/密钥登录）。
 *   Per-host stored password getter (empty = key-based auth).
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

  /** 强制结束一个交互会话。 / kill one interactive session */
  function reapSession(id) {
    const s = sessions.get(id);
    if (!s) return false;
    sessions.delete(id);
    try { s.child.kill("SIGKILL"); } catch { /* already gone */ }
    return true;
  }

  /** 公共：解析主机 + 取密码，拼 ssh 基础参数（用户恒为 root）。 */
  async function buildArgs(command, spec, { tty = false } = {}) {
    const { host } = parseTarget(spec);
    const password = String((await getPassword(host)) ?? "");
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
    args.push(`${SSH_USER}@${host}`, command);
    return { args, password, host };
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
   * 在远端执行一条 shell 命令。 / run one shell command remotely
   *
   * @param {string} command 完整 shell 串（Agent 拼好，如 `dv instance list --format json`）
   * @param {{host: string, signal?: AbortSignal, timeoutMs?: number, stdin?: string, tty?: boolean}} opts
   *   host：会话提供的服务器地址（必填）。
   *   stdin：写进子进程标准输入（授权码等，绝不进 argv）。
   * @returns {Promise<{stdout: string, stderr: string, code: number, truncated: boolean, host: string}>}
   */
  async function exec(command, opts = {}) {
    if (isDenied(command)) {
      throw new SshExecError(`命令命中安全黑名单，已拒绝执行：${command.slice(0, 120)}`);
    }
    const { args, password, host } = await buildArgs(command, opts.host, { tty: Boolean(opts.tty) });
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
        finish(() => reject(new SshExecError(`命令执行超时（${Math.round(timeoutMs / 1000)}s），已终止。`, { timedOut: true, command })));
      }, timeoutMs);

      const onAbort = () => {
        child.kill("SIGKILL");
        finish(() => reject(new SshExecError("执行已取消。", { aborted: true, command })));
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
              ? `（root 密码不对或未保存：用 dsbox_config(action="set_ssh_password", host=…, sshPassword=…) 保存；密码请让用户在会话里口述）`
              : /Host key verification|Connection (timed out|refused|closed)|No route to host/i.test(stderr)
                ? `（连不上 ${host}：检查网络/防火墙；首次连接主机指纹已自动接受 accept-new）`
                : "";
            reject(new SshExecError(`ssh 退出码 255 ${hint}。stderr: ${stderr.slice(0, 400) || "(空)"}`, { code, command }));
            return;
          }
          resolve({ stdout, stderr, code: code ?? -1, truncated, host });
        });
      });
    });
  }

  /** 便捷：执行并期望成功（exit 0），失败抛错带 stderr 摘要。 */
  async function execOk(command, opts) {
    const r = await exec(command, opts);
    if (r.code !== 0) {
      throw new SshExecError(`命令退出码 ${r.code}：${command.slice(0, 120)}\nstderr: ${(r.stderr || "(空)").slice(0, 500)}`, { code: r.code });
    }
    return r;
  }

  /**
   * 两段式交互登录：start 拉起 `dv auth login` / `dianshu login`
   * （-tt 假终端），抓输出里的登录链接；submit 把用户粘回的授权码写进
   * stdin 并等待命令结束。会话 10 分钟过期自动回收。
   * 以 root 登录后 CLI 登录态即归 root，无需再 sudo。
   * Two-phase interactive login under a pty; root login, no sudo wrapper.
   */
  async function loginStart(remoteCommand, { host, settleMs = 6000 } = {}) {
    // 同 exec：过黑名单，但登录命令本身是白名单语义的只读拉起。
    if (isDenied(remoteCommand)) {
      throw new SshExecError(`命令命中安全黑名单，已拒绝执行：${remoteCommand.slice(0, 120)}`);
    }
    // 清掉过期会话（简单惰性回收，不装定时器）。
    const nowTs = Date.now();
    for (const [id, s] of sessions) {
      if (nowTs - s.createdAt > SESSION_TTL_MS) reapSession(id);
    }
    const { args, password, host: resolvedHost } = await buildArgs(remoteCommand, host, { tty: true });
    const { dir, file } = writeAskpass();
    const env = askpassEnv(password, file);
    const child = spawnImpl("ssh", args, { env, stdio: ["pipe", "pipe", "pipe"] });
    const id = randomBytes(6).toString("hex");
    const session = { child, buffer: "", createdAt: Date.now(), exitCode: undefined, host: resolvedHost };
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
