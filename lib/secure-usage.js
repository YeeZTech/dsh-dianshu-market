/**
 * 安全可控的数据使用 / secure data usage（数据市场组件的服务器侧扩展）。
 *
 * 背景（用户 m03867 定调 + m07173 修订）：买家在典枢网页完成购买后，部分
 * 数据产品要求在**买家指定的 Linux 服务器**上用官方命令行客户端取用：
 *   - `dianshu`（deb 包 dianshu-cmd-cli）：登录 / 已购列表 / 下载。
 * 下载语义（源码调研 + 实测）：
 *       · SL_PERMISSIVE 数据 → 落地 <名>.<pattern>.enc 密文，解密仍走网页；
 *       · SL_SECURED 数据 → 落地 .sealed，必须 `dv instance import` 导进
 * 安全域实例（dv 由安全柜组件管理）。
 *   - `dv`（deb 包 datasafebox-cmd-cli）：安全域 / 实例 / 白名单 / 审计 /
 * 导入导出。
 * 本模块只做「编排」：经 lib/ssh-exec.js 在远端执行命令、解析输出。
 * v2 规则（m07173）：
 *  - 服务器地址每次调用由会话传入（host 参数），支持多台；
 *  - 命令最终以 root 运行：默认 root 直连；不支持 root 直连的服务器
 *    传 user（如 ubuntu），ssh-exec 自动 sudo 提权（0.9.10，m07572）；
 *  - 业务命令前先探 CLI 登录态（lib/cli-session.js）：过期或账户不一致
 *    时自动发起两段式重新登录，不带坏状态硬跑。
 *
 * Orchestration only: run official CLIs on the buyer's server over SSH as
 * Commands always end as root (direct or auto-sudo), host supplied per call,
 * login state guarded before real work.
 */

import { shQuote } from "./ssh-exec.js";
import { ensureCliLogin, reloginGuidance } from "./cli-session.js";

/** apt 软件源（文档 + 实测一致）。 / apt repo line */
export const APT_REPO_LINE = "deb [trusted=yes] https://repo.yeez.tech stable main";
/** apt 源文件路径（实测：/etc/apt/sources.list.d/yeez-tech.list）。 */
export const APT_LIST_PATH = "/etc/apt/sources.list.d/yeez-tech.list";
export const DIANSHU_PKG = "dianshu-cmd-cli"; // amd64 only（repo Packages 实测）
export const DV_PKG = "datasafebox-cmd-cli"; // amd64 + arm64

/** 远端命令的 JSON 解析：dv 支持 --format json；dianshu 输出取末段 JSON。 */
function parseJsonLoose(text) {
  const t = String(text ?? "").trim();
  if (!t) return null;
  try { return JSON.parse(t); } catch { /* fall through */ }
  const m = t.match(/[[{][\s\S]*[\]}]$/);
  if (m) { try { return JSON.parse(m[0]); } catch { /* raw */ } }
  return null;
}

/** 去掉 ANSI 色码（CLI 在 -tt 假终端下会带色）。 */
function stripAnsi(s) {
  return String(s ?? "").replace(/\x1b\[[0-9;]*m/g, "");
}

/**
 * @param {object} deps
 * @param {import("./ssh-exec.js").SshRunner} deps.ssh 执行器（主机按次传入）
 * @param {() => Promise<object|null>} [deps.getAccount] 主站账户（登录态比对用）
 * @param {(msg: string) => void} [deps.log]
 */
export function createSecureUsage({ ssh, getAccount = null, log = () => {} }) {
  /** 远端跑一条命令并取 stdout（失败抛 SshExecError）。 */
  async function run(host, command, opts) {
    const r = await ssh.execOk(command, { host, ...opts });
    return stripAnsi(r.stdout);
  }

  /**
   * 环境体检：dianshu / dv 是否安装、版本、两边登录态。
   * Health probe of the two CLIs; never throws for "not installed".
   * 体检本身不触发重登（它就是用来看状态的）。
   */
  async function status(host) {
    const lines = [];
    const probe = async (label, cmd) => {
      try {
        const out = await ssh.exec(cmd, { host, timeoutMs: 30000 });
        if (out.code === 0) lines.push(`✅ ${label}: ${stripAnsi(out.stdout).trim().split("\n")[0] || "(ok)"}`);
        else lines.push(`⚠️ ${label}: 未就绪（退出码 ${out.code}）${stripAnsi(out.stderr).slice(0, 160) ? `：${stripAnsi(out.stderr).slice(0, 160)}` : ""}`);
      } catch (err) {
        lines.push(`❌ ${label}: ${err.message}`);
      }
    };
    await probe("dianshu CLI", "command -v dianshu >/dev/null 2>&1 && dianshu --version 2>&1 || echo __MISSING__");
    await probe("dv CLI", "command -v dv >/dev/null 2>&1 && dv --version 2>&1 || echo __MISSING__");
    await probe("dv 登录态", "dv auth whoami --format json 2>&1");
    await probe("dianshu 登录态", "dianshu whoami 2>&1");
    return lines.join("\n");
  }

  /**
   * 安装两个 CLI（apt 源 + 包）。root 直连或普通用户自动 sudo。
   * Install both CLIs via apt as root; idempotent（已装则跳过）。
   */
  async function install(host, { withDv = true } = {}) {
    const steps = [];
    // 1. 软件源（不存在才写）。
    const hasList = await ssh.exec(`test -f ${shQuote(APT_LIST_PATH)} && echo YES || echo NO`, { host, timeoutMs: 30000 });
    if (!stripAnsi(hasList.stdout).includes("YES")) {
      await ssh.execOk(`printf '%s\\n' ${shQuote(APT_REPO_LINE)} > ${APT_LIST_PATH}`, { host, timeoutMs: 60000 });
      steps.push(`已写入软件源 ${APT_LIST_PATH}`);
    } else {
      steps.push(`软件源已存在（${APT_LIST_PATH}），跳过`);
    }
    // 2. apt update（root 直连或自动 sudo）。
    await ssh.execOk("apt-get update -qq", { host, timeoutMs: 5 * 60 * 1000 });
    steps.push("apt update 完成");
    // 3. 装包（已装自动跳过；dianshu 仅 amd64）。
    const inst = async (pkg) => {
      const check = await ssh.exec(`command -v ${pkg === DIANSHU_PKG ? "dianshu" : "dv"} >/dev/null 2>&1 && echo YES || echo NO`, { host, timeoutMs: 30000 });
      if (stripAnsi(check.stdout).includes("YES")) { steps.push(`${pkg} 已安装，跳过`); return; }
      await ssh.execOk(`apt-get install -y -qq ${pkg}`, { host, timeoutMs: 10 * 60 * 1000 });
      steps.push(`${pkg} 安装完成`);
    };
    await inst(DIANSHU_PKG);
    if (withDv) await inst(DV_PKG);
    return steps.join("\n");
  }

  /**
   * 两段式登录（dv auth login / dianshu login）：start 拿链接，
   * 用户在浏览器完成典枢登录后把「授权码」粘回，submit 提交。
   */
  async function loginStart(host, which = "dianshu") {
    const cmd = which === "dv" ? "dv auth login" : "dianshu login";
    return await ssh.loginStart(cmd, { host, settleMs: 6000 });
  }
  async function loginSubmit(sessionId = "", code = "") {
    return await ssh.loginSubmit(sessionId, code, {});
  }

  /** 已购数据列表（dianshu my-orders --format json；解析失败回原文）。 */
  async function orders(host, { pageNo = 1, pageSize = 20 } = {}) {
    // CLI 无分页参数（源码实测）：全量拉回后本地切片，避免大输出刷屏。
    const out = await run(host, "dianshu my-orders --format json 2>&1");
    const json = parseJsonLoose(out);
    if (!json) return out.slice(0, 4000);
    const list = Array.isArray(json) ? json : (json.data ?? json.list ?? json.orders ?? []);
    const start = (Math.max(1, Number(pageNo) || 1) - 1) * (Number(pageSize) || 20);
    const page = list.slice(start, start + (Number(pageSize) || 20));
    const rows = page.map((o, i) => {
      const name = o.datasetName ?? o.name ?? o.dataset_name ?? "(未知数据集)";
      const sec = o.dataSecurityLevel ?? o.securityLevel ?? o.data_security_level ?? "";
      const paid = o.payStatus ?? o.pay_status ?? "";
      const code = o.orderCode ?? o.order_code ?? o.taskCode ?? "";
      return `${start + i + 1}. ${name}${sec ? ` [${sec}]` : ""}${paid ? ` 支付:${paid}` : ""}${code ? ` ${code}` : ""}`;
    });
    return `🧾 dianshu 已购订单（共 ${list.length} 条，第 ${pageNo} 页）\n${rows.join("\n") || "(空)"}\n提示：SL_SECURED 数据下载后需 dv instance import 进安全域实例。`;
  }

  /**
   * 下载已购数据。dianshu download <dataset> [--out DIR]。
   * ⚠️ 实测：PERMISSIVE 落 .enc 密文（解密仍走网页）；
   *    SECURED 落 .sealed 并要求 dv 实例导入（importDir 语义）。
   */
  async function download(host, { dataset = "", outDir = "", asDvDomain = "" } = {}) {
    if (!dataset.trim()) throw new Error("dataset 不能为空：用 dianshu_secure_usage(action=\"orders\") 查已购列表。");
    const parts = ["dianshu download", shQuote(dataset)];
    if (outDir.trim()) parts.push("--out", shQuote(outDir));
    const out = await run(host, parts.join(" "), { timeoutMs: 15 * 60 * 1000 });
    let note = "";
    if (/sealed/i.test(out)) {
      note = asDvDomain
        ? `\n→ 检测到 .sealed 安全交付文件；将导入 dv 域 ${shQuote(asDvDomain)}：`
        : "\n→ 检测到 .sealed 安全交付文件：请用「数据安全柜」组件把它导入安全域实例（dv instance import）。";
    } else if (/\.enc|密文|加密文件/i.test(out)) {
      note = "\n→ 该数据为 .enc 密文交付：解密/使用请按典枢网页端流程（插件后续版本会补 CLI 解密）。";
    }
    return `${out.slice(0, 4000)}${note}`;
  }

  /**
   * 通用命令透传（Agent 按 skill 手册拼 dv/dianshu 子命令）。
   * 黑名单在 ssh-exec 层兜底；--format json 优先。
   */
  async function runCommand(host, command, opts) {
    if (!/^\s*(dv|dianshu)(\s|$)/.test(command)) {
      throw new Error("dianshu_secure_usage(run) 只接受 dv / dianshu 两个官方 CLI 的命令；其它命令请用数据安全柜组件或说明需求。");
    }
    const r = await ssh.exec(command, { host, timeoutMs: opts?.timeoutMs ?? 5 * 60 * 1000, signal: opts?.signal });
    const out = stripAnsi(r.stdout);
    const err = stripAnsi(r.stderr);
    const head = `退出码 ${r.code}${r.truncated ? "（输出已截断）" : ""}`;
    if (r.code === 3) return `${head}\nCLI 未登录：先 action=login_start 走两段式登录。\n${out.slice(0, 3000)}${err ? `\nstderr: ${err.slice(0, 800)}` : ""}`;
    if (r.code === 7 && /\bdv\b/.test(command)) return `${head}\n实例未启动：dv instance start <域/ID> 后再试。\n${out.slice(0, 3000)}`;
    return `${head}\n${out.slice(0, 8000)}${err ? `\nstderr: ${err.slice(0, 1500)}` : ""}`;
  }

  /**
   * 业务动作前的登录态守卫：坏状态时返回重登指引（null=健康）。
   * Pre-flight guard: returns guidance text when the CLI session is dead
   * or belongs to another account; null when healthy.
   */
  async function guard(host, which = "dianshu") {
    const info = await ensureCliLogin({ ssh, host, which, getAccount, log });
    return info ? reloginGuidance(info, which) : null;
  }

  return { status, install, loginStart, loginSubmit, orders, download, runCommand, parseJsonLoose, guard };
}

/**
 * 工具规格：把 createSecureUsage 包成宿主 defineTool 可用的规格
 * （纯数据、可单测；index.js 负责 defineTool 包装）。
 * Tool-spec factory wrapping createSecureUsage (specs only; host wraps
 * them with defineTool at registration).
 * @param {object} deps
 * @param {import("./ssh-exec.js").SshRunner} deps.ssh
 * @param {() => Promise<object|null>} [deps.getAccount] 主站账户（不一致检测）
 * @param {(msg: string) => void} [deps.log]
 */
export function buildSecureUsageSpecs({ ssh, getAccount = null, log = () => {} }) {
  const usage = createSecureUsage({ ssh, getAccount, log });
  const textOut = {
    schema: { type: "string" },
    render: (args, value) => [{ type: "text", text: String(value ?? "") }],
  };
  /**
   * 取必填 host（缺失时抛会话引导语）。0.9.10：可选 user 参数并入
   * host 串（"ubuntu@203.0.113.10"），下游 ssh 调用原生识别。
   * Required per-call host; since 0.9.10 an optional user is folded into
   * the spec string ("ubuntu@203.0.113.10") which the SSH runner parses.
   */
  const needHost = (args) => {
    const h = String(args?.host ?? "").trim();
    if (!h) {
      throw new Error('缺少 host：请在会话里提供命令服务器 IP（如 "203.0.113.10"）。多台服务器按次传；不支持 root 直连的服务器传 user 参数（如 ubuntu），插件会自动 sudo 提权；密码未保存时先用 dsbox_config(action="set_ssh_password", host=…, sshPassword=…) 存一条。');
    }
    const u = String(args?.user ?? "").trim();
    if (u && !h.includes("@")) return `${u}@${h}`;
    return h;
  };
  return [
    {
      name: "dianshu_secure_usage",
      description:
        "安全可控的数据使用：在买家指定服务器上编排官方 dianshu CLI（登录/已购/下载）。" +
        "host 必填（服务器 IP，会话里向用户索取，支持多台）。默认 root 直连；" +
        "不支持 root 直连的服务器传 user（如 ubuntu），插件自动 sudo 提权，命令仍以 root 运行。" +
        "action=status 体检；install 安装 CLI（apt）；login_start/login_submit " +
        "两段式登录（浏览器授权→粘回授权码）；orders 已购列表；download 取数（注意 .enc/.sealed " +
        "交付语义）；run 透传其它 dianshu/dv 命令（细节先加载 dianshu-usage 技能，禁止编造）。" +
        "业务动作前自动校验 CLI 登录态：过期或账户不符会当场发起重新登录并回授权链接。" +
        " Orchestrate the official dianshu CLI on the buyer's server (host per call; root direct or auto-sudo for ordinary users).",
      parameters: {
        action: {
          type: "string",
          enum: ["status", "install", "login_start", "login_submit", "orders", "download", "run"],
          description: "操作类型 / action kind",
          required: true,
        },
        host: { type: "string", description: "命令服务器 IP（必填，如 203.0.113.10；也可写 ubuntu@IP）/ buyer server address" },
        user: { type: "string", description: "可选：登录用户名，缺省 root；非 root 自动 sudo 提权 / optional login user, auto-sudo" },
        dataset: { type: "string", description: "action=download：数据集名称或订单标识（先用 orders 查）/ dataset name or order id" },
        outDir: { type: "string", description: "action=download：远端输出目录（可选）/ remote output dir" },
        which: { type: "string", enum: ["dianshu", "dv"], description: "action=login_*：登录哪个 CLI，默认 dianshu / which CLI to log in" },
        sessionId: { type: "string", description: "action=login_submit：login_start 返回的会话号 / session from login_start" },
        code: { type: "string", description: "action=login_submit：用户粘回的授权码 / auth code pasted back" },
        command: { type: "string", description: "action=run：完整 dianshu/dv 命令 / full CLI command" },
        pageNo: { type: "integer", description: "action=orders：页码，默认 1 / page" },
        pageSize: { type: "integer", description: "action=orders：每页条数，默认 20 / page size" },
      },
      output: textOut,
      async execute(args, exec) {
        const host = needHost(args);
        const action = String(args?.action ?? "").trim();
        const sig = exec?.signal;
        const which = String(args?.which ?? "dianshu");
        // 业务动作先探登录态（status/install/login_* 不守卫）。
        // Guard real work up-front; health/install/login paths skip it.
        if (["orders", "download", "run"].includes(action)) {
          const which2 = action === "run" && /^\s*dv(\s|$)/.test(String(args?.command ?? "")) ? "dv" : "dianshu";
          const guidance = await usage.guard(host, which2);
          if (guidance) return guidance;
        }
        switch (action) {
          case "status":
            return await usage.status(host);
          case "install":
            return `dianshu CLI 安装流程：\n${await usage.install(host, { withDv: false })}`;
          case "login_start": {
            const r = await usage.loginStart(host, which);
            return `登录已发起（${which}）。请在浏览器打开：\n${r.url || "(未抓到链接，见输出尾部)"}\n\n输出尾部：\n${String(r.output ?? "").slice(-800)}\n\n完成后把页面显示的「授权码」发回（action=login_submit, sessionId=${r.sessionId}, code=…）。`;
          }
          case "login_submit": {
            const sid = String(args?.sessionId ?? "").trim();
            const code = String(args?.code ?? "").trim();
            if (!sid || !code) throw new Error("login_submit 需要 sessionId 与 code。");
            const r = await usage.loginSubmit(sid, code);
            return `登录完成。\n${String(r?.output ?? "").slice(-600)}`;
          }
          case "orders":
            return await usage.orders(host, { pageNo: args?.pageNo, pageSize: args?.pageSize });
          case "download":
            return await usage.download(host, { dataset: String(args?.dataset ?? ""), outDir: String(args?.outDir ?? "") });
          case "run":
            return await usage.runCommand(host, String(args?.command ?? ""), { signal: sig });
          default:
            throw new Error(`未知 action：${action || "(空)"}（可用 status|install|login_start|login_submit|orders|download|run）`);
        }
      },
    },
  ];
}
