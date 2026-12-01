/**
 * 安全可控的数据使用 / secure data usage（数据市场组件的服务器侧扩展）。
 *
 * 背景（用户 m03867 定调）：买家在典枢网页完成购买后，部分数据产品要求
 * 在**买家指定的 Linux 服务器**上用官方命令行客户端取用：
 *   - `dianshu`（deb 包 dianshu-cmd-cli）：登录 / 已购列表 / 下载。
 * 下载语义（源码调研 + 10.10.10.52 实测）：
 *       · SL_PERMISSIVE 数据 → 落地 <名>.<pattern>.enc 密文，解密仍走网页；
 *       · SL_SECURED 数据 → 落地 .sealed，必须 `dv instance import` 导进
 * 安全域实例（dv 由安全柜组件管理）。
 *   - `dv`（deb 包 datasafebox-cmd-cli，含 dvagentd/dvwebd + trammel 内核
 * 模块）：安全域 / 实例 / 白名单 / 审计 / 导入导出。
 * 本模块只做「编排」：经 lib/ssh-exec.js 在远端执行命令、解析输出，
 * 绝不本地安装任何东西；危险命令由 ssh-exec 黑名单兜底。
 *
 * Orchestration only: run official CLIs on the buyer's server over SSH.
 */

import { shQuote } from "./ssh-exec.js";

/** apt 软件源（文档 + 52 实测一致）。 / apt repo line */
export const APT_REPO_LINE = "deb [trusted=yes] https://repo.yeez.tech stable main";
/** apt 源文件路径（52 实测：/etc/apt/sources.list.d/yeez-tech.list）。 */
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
 * @param {import("./ssh-exec.js").SshRunner} deps.ssh 已配好连接的执行器
 * @param {() => Promise<string>} deps.getToken 典枢主站 token（预留：注入登录态）
 * @param {(msg: string) => void} [deps.log]
 */
export function createSecureUsage({ ssh, log = () => {} }) {
  /** 远端跑一条命令并取 stdout（失败抛 SshExecError）。 */
  async function run(command, opts) {
    const r = await ssh.execOk(command, opts);
    return stripAnsi(r.stdout);
  }

  /**
   * 环境体检：dianshu / dv 是否安装、版本、dvagentd 状态。
   * Health probe of the two CLIs; never throws for "not installed".
   */
  async function status() {
    const lines = [];
    const probe = async (label, cmd) => {
      try {
        const out = await ssh.exec(cmd, { timeoutMs: 30000 });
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
   * 安装两个 CLI（apt 源 + 包）。需要 sudo（密码经 stdin 注入）。
   * Install both CLIs via apt; idempotent（已装则跳过）。
   */
  async function install({ withDv = true } = {}) {
    const steps = [];
    // 1. 软件源（不存在才写）。
    const hasList = await ssh.exec(`test -f ${shQuote(APT_LIST_PATH)} && echo YES || echo NO`, { timeoutMs: 30000 });
    if (!stripAnsi(hasList.stdout).includes("YES")) {
      await ssh.runSudo(`printf '%s\\n' ${shQuote(APT_REPO_LINE)} > ${APT_LIST_PATH}`, { timeoutMs: 60000 });
      steps.push(`已写入软件源 ${APT_LIST_PATH}`);
    } else {
      steps.push(`软件源已存在（${APT_LIST_PATH}），跳过`);
    }
    // 2. apt update（-y 无需交互；sudo 走 stdin 密码）。
    await ssh.runSudo("apt-get update -qq", { timeoutMs: 5 * 60 * 1000 });
    steps.push("apt update 完成");
    // 3. 装包（已装自动跳过；dianshu 仅 amd64）。
    const inst = async (pkg) => {
      const check = await ssh.exec(`command -v ${pkg === DIANSHU_PKG ? "dianshu" : "dv"} >/dev/null 2>&1 && echo YES || echo NO`, { timeoutMs: 30000 });
      if (stripAnsi(check.stdout).includes("YES")) { steps.push(`${pkg} 已安装，跳过`); return; }
      await ssh.runSudo(`apt-get install -y -qq ${pkg}`, { timeoutMs: 10 * 60 * 1000 });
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
  async function loginStart(which = "dianshu") {
    const cmd = which === "dv" ? "dv auth login" : "dianshu login";
    const r = await ssh.loginStart(cmd, { settleMs: 6000 });
    return r;
  }
  async function loginSubmit(which = "dianshu", sessionId = "", code = "") {
    return await ssh.loginSubmit(sessionId, code, {});
  }

  /** 已购数据列表（dianshu my-orders --format json；解析失败回原文）。 */
  async function orders({ pageNo = 1, pageSize = 20 } = {}) {
    // CLI 无分页参数（源码实测）：全量拉回后本地切片，避免大输出刷屏。
    const out = await run("dianshu my-orders --format json 2>&1");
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
   * ⚠️ 实测（源码 + 52）：PERMISSIVE 落 .enc 密文（解密仍走网页）；
   *    SECURED 落 .sealed 并要求 dv 实例导入（importDir 语义）。
   */
  async function download({ dataset = "", outDir = "", asDvDomain = "" } = {}) {
    if (!dataset.trim()) throw new Error("dataset 不能为空：用 dianshu_secure_usage(action=\"orders\") 查已购列表。");
    const parts = ["dianshu download", shQuote(dataset)];
    if (outDir.trim()) parts.push("--out", shQuote(outDir));
    const out = await run(parts.join(" "), { timeoutMs: 15 * 60 * 1000 });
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
  async function runCommand(command, opts) {
    if (!/^\s*(dv|dianshu)(\s|$)/.test(command)) {
      throw new Error("dianshu_secure_usage(run) 只接受 dv / dianshu 两个官方 CLI 的命令；其它命令请用数据安全柜组件或说明需求。");
    }
    const r = await ssh.exec(command, { timeoutMs: opts?.timeoutMs ?? 5 * 60 * 1000, signal: opts?.signal });
    const out = stripAnsi(r.stdout);
    const err = stripAnsi(r.stderr);
    const head = `退出码 ${r.code}${r.truncated ? "（输出已截断）" : ""}`;
    if (r.code === 3) return `${head}\nCLI 未登录：先 action=login_start 走两段式登录。\n${out.slice(0, 3000)}${err ? `\nstderr: ${err.slice(0, 800)}` : ""}`;
    if (r.code === 7 && /\bdv\b/.test(command)) return `${head}\n实例未启动：dv instance start <域/ID> 后再试。\n${out.slice(0, 3000)}`;
    return `${head}\n${out.slice(0, 8000)}${err ? `\nstderr: ${err.slice(0, 1500)}` : ""}`;
  }

  return { status, install, loginStart, loginSubmit, orders, download, runCommand, parseJsonLoose };
}

/**
 * 工具规格：把 createSecureUsage 包成宿主 defineTool 可用的规格
 * （纯数据、可单测；index.js 负责 defineTool 包装）。
 * Tool-spec factory wrapping createSecureUsage (specs only; host wraps
 * them with defineTool at registration).
 * @param {object} deps
 * @param {import("./ssh-exec.js").SshRunner} deps.ssh
 * @param {() => object} [deps.getSshInfo] 当前 host 配置（未配置时的提示语）
 * @param {(msg: string) => void} [deps.log]
 */
export function buildSecureUsageSpecs({ ssh, getSshInfo = () => ({}), log = () => {} }) {
  const usage = createSecureUsage({ ssh, log });
  const textOut = {
    schema: { type: "string" },
    render: (args, value) => [{ type: "text", text: String(value ?? "") }],
  };
  const needHost = () => {
    if (ssh && ssh.isConfigured()) return null;
    const info = getSshInfo() || {};
    return new Error(`命令服务器未配置（当前 dsboxCmdHost="${info.host || ""}"）。请在设置 → 典枢数据安全柜 → dsboxCmdHost 填写 SSH 目标，如 ubuntu@10.10.10.52。`);
  };
  return [
    {
      name: "dianshu_secure_usage",
      description:
        "安全可控的数据使用：在买家指定服务器上编排官方 dianshu CLI（登录/已购/下载）。" +
        "action=status 体检；install 安装 CLI（apt，需 SSH 密码）；login_start/login_submit " +
        "两段式登录（浏览器授权→粘回授权码）；orders 已购列表；download 取数（注意 .enc/.sealed " +
        "交付语义）；run 透传其它 dianshu/dv 命令（细节先加载 dianshu-usage 技能，禁止编造）。" +
        " Orchestrate the official dianshu CLI on the buyer's server (login/orders/download).",
      parameters: {
        action: {
          type: "string",
          enum: ["status", "install", "login_start", "login_submit", "orders", "download", "run"],
          description: "操作类型 / action kind",
          required: true,
        },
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
        const missing = needHost();
        if (missing) throw missing;
        const action = String(args?.action ?? "").trim();
        const sig = exec?.signal;
        switch (action) {
          case "status":
            return await usage.status();
          case "install":
            return `dianshu CLI 安装流程：\n${await usage.install({ withDv: false })}`;
          case "login_start": {
            const r = await usage.loginStart(String(args?.which ?? "dianshu"));
            return `登录已发起（${args?.which ?? "dianshu"}）。请在浏览器打开：\n${r.url || "(未抓到链接，见输出尾部)"}\n\n输出尾部：\n${String(r.output ?? "").slice(-800)}\n\n完成后把页面显示的「授权码」发回（action=login_submit, sessionId=${r.sessionId}, code=…）。`;
          }
          case "login_submit": {
            const sid = String(args?.sessionId ?? "").trim();
            const code = String(args?.code ?? "").trim();
            if (!sid || !code) throw new Error("login_submit 需要 sessionId 与 code。");
            const r = await usage.loginSubmit(String(args?.which ?? "dianshu"), sid, code);
            return `登录完成。\n${String(r?.output ?? "").slice(-600)}`;
          }
          case "orders":
            return await usage.orders({ pageNo: args?.pageNo, pageSize: args?.pageSize });
          case "download":
            return await usage.download({ dataset: String(args?.dataset ?? ""), outDir: String(args?.outDir ?? "") });
          case "run":
            return await usage.runCommand(String(args?.command ?? ""), { signal: sig });
          default:
            throw new Error(`未知 action：${action || "(空)"}（可用 status|install|login_start|login_submit|orders|download|run）`);
        }
      },
    },
  ];
}