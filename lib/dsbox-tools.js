/**
 * 数据安全柜工具集 / DSBox (data safe) tool specs —— 「数据安全柜」组件行。
 *
 * 数据通路（2026-12-01 调研定稿，见 docs/USAGE.md §数据安全柜）：
 *  - 账户/计费 API：domain-backend-service（https://dsbox-api.dianshudata.com/api/），
 * 鉴权 = 典枢主站同一 token（用户 m03867：同一典枢账户通登录）。
 * 信封成功码 resultCode===200（不是主站的 100！）。
 *  - 安全域/实例/白名单/审计/导入导出：全部走买家服务器上的 `dv` CLI
 *    （datasafebox-cmd-cli），由 lib/ssh-exec.js 远程执行；
 *    dv 自己的登录是「打印链接→粘授权码」两段式（lib/ssh-exec loginStart/Submit）。
 *  - 网页端 dvwebd（127.0.0.1:8080）只是 dvagentd 的壳，能力与 CLI 一一对应，
 * 故插件只做 CLI 路线；help.yeez.tech 的 CLI 手册页未发布，
 * 命令语义以 203.0.113.10 实测 + dv 1.1.5 --help 树为准。
 *
 * API + dv-CLI orchestration for the safe-box component row.
 */

import fs from "node:fs";
import path from "node:path";
import { shQuote } from "./ssh-exec.js";

/** 金额格式化：后端返回字符串/数字都可能；null 显 "-"。 */
function money(v) {
  if (v === null || v === undefined || v === "") return "-";
  const n = Number(v);
  return Number.isFinite(n) ? n.toFixed(2) : String(v);
}

/** 时间：后端多为 "yyyy-MM-dd HH:mm:ss" 字符串或毫秒。 */
function fmtTime(v) {
  if (v === null || v === undefined || v === "") return "-";
  if (typeof v === "number") {
    const d = new Date(v);
    const p = (x) => String(x).padStart(2, "0");
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
  }
  return String(v);
}

/** 状态枚举 → 中文（domain-backend PayStatus/BillStatus 语义）。 */
const STATUS_CN = {
  0: "未支付", 1: "已支付", 2: "部分支付", 3: "已退款", 4: "已退款",
  UNPAID: "未支付", PAID: "已支付", REFUND: "已退款", CLOSED: "已关闭",
};
function statusCn(v) {
  if (v === null || v === undefined || v === "") return "-";
  return STATUS_CN[v] ?? String(v);
}

/**
 * @param {object} deps
 * @param {object} deps.client createDsboxClient 实例
 * @param {object} deps.tokens 主站 token 存储（同一典枢账户）
 * @param {object} [deps.ssh] createSshRunner 实例（dv 命令通道；host 按次传入）
 * @param {object} [deps.sshPasswords] createSshPasswordBook（按主机密码，dsbox_config 用）
 * @param {() => Promise<object|null>} [deps.getAccount] 主站账户（登录态比对用）
 * @param {() => string} deps.getOutputDir PDF 账单落盘根目录
 * @param {(msg: string) => void} [deps.log]
 */
export function buildDsboxToolSpecs({ client, tokens, ssh = null, sshPasswords = null, getAccount = null, getOutputDir = () => "", log = () => {} }) {
  /** dv 只读子命令白名单前缀（写操作要显式 confirm=true）。 */
  const DV_READONLY = [
    "auth whoami", "auth status", "domain list", "domain show", "instance list",
    "instance show", "instance resolve", "instance monitor", "audit list",
    "audit instance", "audit instance-detail", "audit whitelist", "audit whitelist-detail",
    "message list", "message show", "events", "config show", "db list-tables", "db show",
  ];
  const isDvReadonly = (cmd) => {
    // 白名单按「dv 之后的子命令」书写，比对时先剥掉 dv 前缀。
    const rest = String(cmd).trim().replace(/^dv\s+/, "");
    return DV_READONLY.some((p) => rest === p || rest.startsWith(`${p} `) || rest.startsWith(`${p}--`));
  };

  async function requireToken(prefix) {
    const t = await tokens.read();
    if (!t) throw new Error(`${prefix}未登录典枢。请先在「典枢数据市场」组件登录（同一账户通用于安全柜）。`);
    return t;
  }

  return [
    {
      name: "dsbox_account",
      description:
        "数据安全柜账户总览：余额、欠费/信用/停服状态、账户信息（典枢号）。" +
        " Show DSBox account balance, arrears/credit status and profile.",
      parameters: {},
      output: {
        schema: { type: "string" },
        render: (args, value) => [{ type: "text", text: String(value ?? "") }],
      },
      async execute(args, exec) {
        await requireToken("");
        const sig = exec?.signal;
        const [bal, arr, info] = await Promise.all([
          client.balance(sig).catch((e) => ({ __err: e })),
          client.arrearsOverview(sig).catch((e) => ({ __err: e })),
          client.userInfo(sig).catch((e) => ({ __err: e })),
        ]);
        const line = (label, v) => `${label}: ${v}`;
        const parts = [];
        // 字段名以 2026-12-01 真机冒烟为准（/user/balance → accountBalance；
        // /user/arrears/overview → isArrears/creditLimit/isDangerous/inGrace/
        // graceEndTime/isPaused/latestBill/owedInstances；/user/info →
        // userName/authUserName(典枢号)/phone/email）。旧猜测名保留为兜底。
        // Field names pinned by the live smoke test; legacy guesses kept as fallback.
        if (bal && !bal.__err) {
          parts.push(line("可用余额", `${money(bal.accountBalance ?? bal.balance ?? bal.available)} 元`));
          if (bal.frozen !== undefined) parts.push(line("冻结", `${money(bal.frozen)} 元`));
        } else parts.push(line("余额", `获取失败: ${bal?.__err?.message ?? bal}`));
        if (arr && !arr.__err) {
          parts.push(line("欠费状态", arr.isArrears ? "已欠费" : "正常"));
          if (arr.creditLimit !== undefined) parts.push(line("信用额度", `${money(arr.creditLimit)} 元`));
          if (arr.isDangerous) parts.push(line("风险提示", "余额低于安全线，请及时充值"));
          if (arr.inGrace) parts.push(line("宽限期", `至 ${fmtTime(arr.graceEndTime)}`));
          if (arr.isPaused) parts.push(line("服务状态", "已停服"));
          if (Array.isArray(arr.owedInstances) && arr.owedInstances.length) {
            parts.push(line("欠费实例", `${arr.owedInstances.length} 个`));
          }
        } else parts.push(line("欠费总览", `获取失败: ${arr?.__err?.message ?? arr}`));
        if (info && !info.__err) {
          parts.push(line("典枢号", info.authUserName ?? info.dsUserNo ?? info.userNo ?? "-"));
          parts.push(line("用户名", info.userName ?? info.username ?? "-"));
          if (info.phone || info.mobile) parts.push(line("手机号", info.phone ?? info.mobile));
          if (info.email) parts.push(line("邮箱", info.email));
        } else parts.push(line("账户信息", `获取失败: ${info?.__err?.message ?? info}`));
        return `💰 数据安全柜账户\n${parts.join("\n")}`;
      },
    },

    {
      name: "dsbox_records",
      description:
        "安全柜账户流水（支付+账单混排）分页列表；传 payCode 查单笔支付详情" +
        "（含订单号、金额、状态）。参数请原样展示给用户，禁止编造。" +
        " List billing records; payCode drills into one payment.",
      parameters: {
        pageNo: { type: "integer", description: "页码，默认 1 / 1-based page" },
        pageSize: { type: "integer", description: "每页条数，默认 10，上限 100 / page size (max 100)" },
        payCode: { type: "string", description: "可选：查该支付码详情 / optional payment code lookup" },
      },
      output: {
        schema: { type: "string" },
        render: (args, value) => [{ type: "text", text: String(value ?? "") }],
      },
      async execute(args, exec) {
        await requireToken("");
        const sig = exec?.signal;
        if (args?.payCode) {
          const d = await client.payDetail(String(args.payCode), sig);
          if (!d) return `支付码 ${args.payCode} 无详情`;
          const rows = Object.entries(d)
            .filter(([, v]) => v !== null && v !== undefined && typeof v !== "object")
            .map(([k, v]) => `  ${k}: ${["status", "payStatus"].includes(k) ? statusCn(v) : /time|Time/.test(k) ? fmtTime(v) : v}`);
          return `🧾 支付详情 ${args.payCode}\n${rows.join("\n")}`;
        }
        const pageNo = Math.max(1, Number(args?.pageNo) || 1);
        const pageSize = Math.min(100, Math.max(1, Number(args?.pageSize) || 10));
        const { data, page } = await client.accountRecords({ pageNo, pageSize }, sig);
        if (!Array.isArray(data) || data.length === 0) return "暂无流水记录";
        const total = page?.count ?? page?.total ?? data.length;
        const tp = page?.totalPage ?? Math.ceil(total / pageSize) ?? "?";
        const rows = data.map((r, i) => {
          const type = r.recordType ?? r.type ?? r.billType ?? "-";
          const code = r.payCode ?? r.orderCode ?? r.billCode ?? "";
          const amt = money(r.amount ?? r.payAmount ?? r.billAmount);
          const st = statusCn(r.status ?? r.payStatus ?? r.billStatus);
          const t = fmtTime(r.createTime ?? r.payTime ?? r.billTime ?? r.time);
          return `【${(pageNo - 1) * pageSize + i + 1}】${type} | ${amt} 元 | ${st} | ${t}${code ? ` | ${code}` : ""}`;
        });
        return `🧾 安全柜流水（第 ${pageNo}/${tp} 页，共 ${total} 条）\n${rows.join("\n")}\n（查单笔：dsbox_records(payCode=…)）`;
      },
    },

    {
      name: "dsbox_order",
      description:
        "按订单号查安全柜订单（实例费/数据费），或按申请单号查审批文件状态。" +
        " Query one order by orderCode, or an approval's files by applyCode.",
      parameters: {
        orderCode: { type: "string", description: "订单号 / order code" },
        applyCode: { type: "string", description: "申请单号（导出/白名单审批）/ apply code" },
      },
      output: {
        schema: { type: "string" },
        render: (args, value) => [{ type: "text", text: String(value ?? "") }],
      },
      async execute(args, exec) {
        await requireToken("");
        const sig = exec?.signal;
        const oc = String(args?.orderCode ?? "").trim();
        const ac = String(args?.applyCode ?? "").trim();
        if (!oc && !ac) throw new Error("dsbox_order 需要 orderCode 或 applyCode 之一。");
        const parts = [];
        if (oc) {
          const o = await client.orderQuery(oc, sig);
          parts.push(o ? `📦 订单 ${oc}\n${Object.entries(o).filter(([, v]) => v !== null && v !== undefined && typeof v !== "object").map(([k, v]) => `  ${k}: ${["status"].includes(k) ? statusCn(v) : /time|Time/.test(k) ? fmtTime(v) : v}`).join("\n")}` : `订单 ${oc} 不存在或未支付`);
        }
        if (ac) {
          const f = await client.applyFiles(ac, sig);
          const list = Array.isArray(f) ? f : (f?.data ?? []);
          parts.push(list.length
            ? `📄 申请单 ${ac} 文件（${list.length}）\n${list.map((x, i) => `  ${i + 1}. ${x.fileName ?? x.name ?? "-"}${x.fileSize ? ` (${x.fileSize})` : ""}${x.status ? ` [${statusCn(x.status)}]` : ""}`).join("\n")}`
            : `申请单 ${ac} 暂无文件`);
        }
        return parts.join("\n\n");
      },
    },

    {
      name: "dsbox_bill",
      description:
        "下载安全柜月度账单 PDF（YYYY-MM），保存到输出目录 dsbox-bills/ 子目录。" +
        " Download the monthly billing statement PDF into <outputDir>/dsbox-bills/.",
      parameters: {
        billingMonth: { type: "string", description: "账单月份 YYYY-MM / billing month" },
      },
      output: {
        schema: { type: "string" },
        render: (args, value) => [{ type: "text", text: String(value ?? "") }],
      },
      async execute(args, exec) {
        await requireToken("");
        const m = String(args?.billingMonth ?? "").trim();
        if (!/^\d{4}-\d{2}$/.test(m)) throw new Error("billingMonth 需为 YYYY-MM 形态（如 2026-11）。");
        const r = await client.billDownload(m, exec?.signal);
        if (!r?.pdf || !r.pdf.length) throw new Error(`账单 ${m} 下载失败：响应不含文件内容。`);
        const dir = path.join(getOutputDir(), "dsbox-bills");
        const file = path.join(dir, `dsbox-bill-${m}.pdf`);
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(file, Buffer.from(r.pdf));
        log(`dsbox bill saved: ${file} (${r.pdf.length} bytes)`);
        return `🧾 账单 ${m} 已保存：${file}（${(r.pdf.length / 1024).toFixed(1)} KiB）`;
      },
    },

    {
      name: "dsbox_dv",
      description:
        "在买家命令服务器上执行 dv（数据安全柜 CLI）：安全域/实例/白名单/审计/" +
        "导入导出。host 必填（服务器 IP，会话里向用户索取，支持多台）。默认 root 直连；" +
        "不支持 root 直连的服务器传 user（如 ubuntu），插件自动 sudo 提权，命令仍以 root 运行。" +
        "action=run 跑命令（只读子命令直接执行；写操作需 confirm=true）；" +
        "action=login_start/login_submit 两段式完成 dv 登录（浏览器授权→粘回授权码）；" +
        "action=install 安装 dv CLI（apt datasafebox-cmd-cli）；action=status 体检。" +
        "业务命令前自动校验 dv 登录态：过期或账户不符会先发起重新登录。" +
        " 命令细节先加载 dianshu-safe 技能，禁止编造参数。" +
        " Drive the dv CLI on the buyer's server (host per call; root direct or auto-sudo for ordinary users).",
      parameters: {
        action: {
          type: "string",
          enum: ["run", "login_start", "login_submit", "install", "status"],
          description: "操作类型 / action kind",
          required: true,
        },
        host: { type: "string", description: "命令服务器 IP（必填，如 203.0.113.10；也可写 ubuntu@IP）/ buyer server address", required: true },
        user: { type: "string", description: "可选：登录用户名，缺省 root；非 root 自动 sudo 提权 / optional login user, auto-sudo" },
        command: { type: "string", description: "action=run：完整 dv 命令（如 `dv domain list --format json`）/ full dv command" },
        confirm: { type: "boolean", description: "写操作（create/start/import/audit approve…）必须 true / confirm destructive ops" },
        sessionId: { type: "string", description: "action=login_submit：login_start 返回的会话号 / session from login_start" },
        code: { type: "string", description: "action=login_submit：用户粘回的授权码 / auth code pasted back" },
      },
      output: {
        schema: { type: "string" },
        render: (args, value) => [{ type: "text", text: String(value ?? "") }],
      },
      async execute(args, exec) {
        if (!ssh) throw new Error("dv 通道未就绪：当前宿主缺少 SSH 执行能力。");
        const host = dvNeedHost(args);
        const action = String(args?.action ?? "").trim();
        const sig = exec?.signal;
        if (action === "status") {
          const r = await ssh.exec("dv --version 2>&1; dv auth whoami 2>&1", { host, timeoutMs: 60 * 1000, signal: sig });
          return `dv 通道状态（${host}）：\n${clip(stripAnsiOut(r.stdout), 3000)}`;
        }
        if (action === "install") {
          // apt 安装：root 直连裸跑；普通用户由 ssh-exec 自动包 sudo（0.9.10）。
          // Root login: apt directly, no sudo probing since 0.9.9.
          const r = await ssh.exec("apt-get update -qq && apt-get install -y -qq datasafebox-cmd-cli", { host, timeoutMs: 10 * 60 * 1000, signal: sig });
          return `dv CLI 安装流程完成（${host}）：\n${clip(stripAnsiOut(r.stdout ?? "") + (r.stderr ? `\nstderr: ${String(r.stderr).slice(0, 800)}` : ""), 3000)}`;
        }
        if (action === "login_start") {
          const r = await ssh.loginStart("dv auth login", { host, settleMs: 6000 });
          return `dv 登录已发起（root 登录态，普通用户已自动 sudo）。请在浏览器打开并完成典枢登录：\n${r.url || "(未抓到链接，见输出尾部)"}\n\n输出尾部：\n${String(r.output ?? "").slice(-800)}\n\n完成后把页面上的「授权码」发给我（或调用 action=login_submit, host=${host}, sessionId=${r.sessionId}, code=…）。`;
        }
        if (action === "login_submit") {
          const sid = String(args?.sessionId ?? "").trim();
          const code = String(args?.code ?? "").trim();
          if (!sid || !code) throw new Error("login_submit 需要 sessionId 与 code。");
          const r = await ssh.loginSubmit(sid, code, {});
          return `dv 登录完成。\n${String(r?.output ?? "").slice(-600)}`;
        }
        if (action === "run") {
          const cmd = String(args?.command ?? "").trim();
          if (!cmd) throw new Error("action=run 需要 command。");
          if (!/^dv(\s|$)/.test(cmd)) throw new Error("dsbox_dv(run) 只接受 dv 命令；dianshu 取数请用数据市场组件的 dianshu_secure_usage。");
          if (!isDvReadonly(cmd) && !args?.confirm) {
            throw new Error(`这是写操作（${cmd.slice(0, 60)}）。确认要执行请传 confirm=true，并先把完整命令展示给用户。`);
          }
          // 写/读命令前都先探 dv 登录态；坏状态回重登指引。
          // Pre-flight dv session guard; dead state returns re-login guidance.
          if (!isDvReadonly(cmd)) {
            const guidance = await dvGuard(host, sig);
            if (guidance) return guidance;
          }
          return await runDv(cmd, host, sig);
        }
        throw new Error(`未知 action：${action || "(空)"}（可用 run|login_start|login_submit|install|status）`);
      },
    },

    {
      name: "dsbox_config",
      description:
        "安全柜通道配置：status 查看主站登录/各服务器 SSH 密码就绪状态；" +
        "set_ssh_password 按主机保存 SSH 密码（用户口述或粘贴后由本工具落库，绝不回显）。" +
        "服务器地址本身不进配置——每次会话按需提供。" +
        " Show readiness, or store a per-host SSH password.",
      parameters: {
        action: {
          type: "string",
          enum: ["status", "set_ssh_password"],
          description: "操作 / action",
          required: true,
        },
        host: { type: "string", description: "set_ssh_password：服务器 IP（密码按主机存）/ server the password belongs to" },
        sshPassword: { type: "string", description: "action=set_ssh_password：SSH 登录密码（root）/ login password" },
      },
      output: {
        schema: { type: "string" },
        render: (args, value) => [{ type: "text", text: String(value ?? "") }],
      },
      async execute(args, exec) {
        const action = String(args?.action ?? "").trim();
        if (action === "set_ssh_password") {
          if (!sshPasswords) throw new Error("当前宿主没有凭据存储能力，无法保存 SSH 密码。");
          const h = dvNeedHost(args);
          const pw = String(args?.sshPassword ?? "");
          if (!pw.trim()) throw new Error("sshPassword 不能为空。");
          await sshPasswords.set(h, pw);
          log(`dsbox ssh password stored for host ${h}`);
          return `SSH 密码已保存（主机 ${h}；仅本机凭据库，不会回显）。`;
        }
        if (action === "status") {
          const main = await tokens.read();
          const hosts = sshPasswords ? await sshPasswords.hosts() : [];
          const legacy = sshPasswords && await sshPasswords.hasLegacy() ? "（存在旧版单主机密码，首次使用后会自动迁移）" : "";
          const lines = [
            `典枢主站 token：${main ? "已登录（安全柜共用同一账户）" : "未登录 — 请先在数据市场组件登录"}`,
            `已保存 SSH 密码的服务器：${hosts.length ? hosts.join("、") : "（无）"}${legacy}`,
            "服务器地址与登录用户按次在会话里提供（不支持 root 直连就传 user），命令最终以 root 运行；命令细节问助手即可。",
          ];
          return `🔐 安全柜通道状态\n${lines.join("\n")}`;
        }
        throw new Error(`未知 action：${action || "(空)"}（可用 status|set_ssh_password）`);
      },
    },
  ];

  /**
   * dv 主机必填检查（与 secure-usage 同文案风格）。0.9.10：可选 user 并入
   * host 串（"ubuntu@203.0.113.10"），ssh 执行器原生识别并自动 sudo。
   * Required per-call host; since 0.9.10 an optional user is folded into the
   * spec string, which the SSH runner parses and elevates via sudo.
   */
  function dvNeedHost(args) {
    const h = String(args?.host ?? "").trim();
    if (!h) {
      throw new Error('缺少 host：请在会话里提供命令服务器 IP（如 "203.0.113.10"）。多台服务器按次传；不支持 root 直连的服务器传 user 参数（如 ubuntu），插件会自动 sudo 提权；密码未保存时先用 dsbox_config(action="set_ssh_password", host=…, sshPassword=…) 存一条。');
    }
    const u = String(args?.user ?? "").trim();
    if (u && !h.includes("@")) return `${u}@${h}`;
    return h;
  }

  function stripAnsiOut(s) {
    return String(s ?? "").replace(/\x1b\[[0-9;]*m/g, "");
  }
  function clip(s, n) {
    return s.length > n ? `${s.slice(0, n)}…(截断)` : s;
  }

  /** dv 登录态守卫：过期/账户不符 → 重登指引（null=健康）。 */
  /** dv session pre-flight; returns guidance text or null. */
  async function dvGuard(host, sig) {
    try {
      const r = await ssh.exec("dv auth whoami --format json 2>&1", { host, timeoutMs: 60 * 1000, signal: sig });
      const out = stripAnsiOut(String(r.stdout ?? "") + String(r.stderr ?? ""));
      const dead = /未登录|登录失效|登录已过期|已过期|expired|not logged in/i.test(out);
      let mismatch = false;
      let cliUser = "";
      const um = out.match(/"?(?:username|认证用户名)"?\s*[:：]\s*"([^"]+)"|(?:认证用户名|username)\s*[:：]\s*(\S+)/i);
      if (um) cliUser = um[1] ?? um[2] ?? "";
      if (!dead && getAccount && cliUser) {
        try {
          const acct = await getAccount();
          const ids = [acct?.dsUserNo, acct?.userNo].filter(Boolean).map((x) => String(x).toLowerCase());
          if (ids.length && !ids.includes(cliUser.toLowerCase())) mismatch = true;
        } catch { /* 比对不了就不打扰 / can't compare → don't nag */ }
      }
      if (!dead && !mismatch) return null;
      const reason = dead ? "dv CLI 未登录或登录已过期" : `dv CLI 登录的是「${cliUser}」，与当前典枢账户不一致`;
      const lr = await ssh.loginStart("dv auth login", { host, settleMs: 6000 });
      return `⚠️ ${reason}，已自动发起重新登录。\n请在浏览器打开：${lr.url || "(未抓到链接，见输出尾部)"}\n完成典枢登录后，把页面显示的「授权码」发回来（dsbox_dv action=login_submit, host=${host}, sessionId=${lr.sessionId}, code=…）。`;
    } catch (err) {
      log(`dsbox dvGuard failed: ${err?.message ?? err}`);
      return null; // 守卫自身失败不拦命令 / guard failure never blocks the command
    }
  }

  /** dv 命令统一执行（最终以 root 运行）+ 退出码语义标注（3=未登录 7=实例未启动）。 */
  async function runDv(cmd, host, sig) {
    const r = await ssh.exec(cmd, { host, timeoutMs: 5 * 60 * 1000, signal: sig });
    const head = `退出码 ${r.code}${r.truncated ? "（输出截断）" : ""}`;
    const note = r.code === 3 ? "\n→ dv 未登录：action=login_start 走两段式登录。"
      : r.code === 7 ? "\n→ 目标实例未启动：dv instance start <域> 后重试。" : "";
    return `${head}\n${clip(stripAnsiOut(r.stdout), 8000)}${r.stderr ? `\nstderr: ${clip(stripAnsiOut(r.stderr), 1500)}` : ""}${note}`;
  }
}