/**
 * dsh-dianshu-market — 知识库组件工具定义（6 个）
 * Tool specs for the knowledge-base component (6 tools).
 *
 * 设计约束 / Design:
 * - 与主站市场工具同一套姿态：textOutput 字符串 + render 包 ContentBlock；
 * 未登录/过期【抛错】带中文前缀。
 *   Same posture as the market tools: string output, hard errors with
 *   Chinese prefixes for auth states.
 * - 知识库上游是测试环境（test-lib），响应结构没有官方文档，只有 SPA
 * 逆向线索——所以格式化全部【防御式】：认候选键名，认数组/包装对象，
 * 实在不认识的形状降级为精简 JSON 回显，绝不猜字段报错。
 *   The KB backend is a test environment with no wire docs: every
 *   formatter is defensive (candidate keys, envelope unwrapping, and a
 *   pretty-JSON fallback instead of guessing fields).
 * - 命中才计费：search 的输出里明确标注本次命中词元，帮用户盯成本。
 *   Hits are what get billed; the search output surfaces hit counts.
 */

import { LibApiError } from "./lib-client.js";

/** 未登录提示（抛错文案）/ signed-out error text. */
export const LIB_NOT_LOGGED_IN =
  '未登录知识库。请先调用 dianshu_lib_login（action="browser" 全自动打开 test-lib 站点窗口；' +
  '或 action="bind", token="..." 粘贴该站 localStorage 里的 knowhere_session_token）。';

/** 登录过期提示 / expired-session error text. */
export const LIB_SESSION_EXPIRED =
  "知识库会话已过期（HTTP 401/403）。请重新 dianshu_lib_login（action=\"browser\"）登录。";

/**
 * 文本输出（与 lib/tools.js 同款：render 必须返回 ContentBlock[]）。
 * String-typed tool output; render must return ContentBlock[].
 * @returns {{schema:object, render:(a:string,v:string)=>object[]}}
 */
function textOutput() {
  return {
    schema: { type: "string" },
    render(_args, value) {
      return [{ type: "text", text: String(value ?? "") }];
    },
  };
}

/**
 * 是否认证类错误（401/403 或文案含未登录/过期）。
 * Whether an error means "sign in again".
 * @param {any} err
 * @returns {boolean}
 */
export function isLibAuthError(err) {
  if (!err) return false;
  if (err.status === 401 || err.status === 403) return true;
  if (err.code === 401 || err.code === 403) return true;
  return /未登录|登录失效|会话已过期|session/i.test(String(err.message ?? ""));
}

/**
 * 统一失败抛出：认证错→LIB_SESSION_EXPIRED，其余带原前缀透传。
 * Fail with a prefix; auth errors get the re-login guidance.
 * @param {string} prefix 中文前缀 / prefix
 * @param {any} err 原始错误 / raw error
 */
export function libFail(prefix, err) {
  if (isLibAuthError(err)) throw new Error(`${prefix}${LIB_SESSION_EXPIRED}`);
  throw new Error(`${prefix}${err?.message ?? err}`);
}

/**
 * 登录闸：无 token 直接抛带引导的错。
 * Login gate.
 * @param {() => Promise<string>} readToken
 * @param {string} prefix
 */
export async function libRequireLogin(readToken, prefix) {
  const t = await readToken();
  if (!t) throw new Error(`${prefix}${LIB_NOT_LOGGED_IN}`);
}

// ── 防御式取值小工具 / defensive shape helpers ──────────────────

/**
 * 从响应里抠出「列表」：常见包装键轮询 + 裸数组。
 * Pull a list out of common envelopes.
 * @param {any} json
 * @param {string[]} keys 额外候选键 / extra candidate keys
 * @returns {any[]}
 */
export function pickList(json, keys = []) {
  if (Array.isArray(json)) return json;
  if (!json || typeof json !== "object") return [];
  for (const k of [...keys, "data", "items", "results", "list", "namespaces", "documents", "chunks", "retrievals", "history"]) {
    const v = json[k];
    if (Array.isArray(v)) return v;
    if (v && typeof v === "object") {
      for (const k2 of ["items", "list", "records", "rows"]) {
        if (Array.isArray(v[k2])) return v[k2];
      }
    }
  }
  return [];
}

/**
 * 从响应里抠出「分页信息」/ total 计数（认不上就缺省）。
 * Best-effort page/total extraction.
 * @param {any} json
 * @returns {{pageNo?:number,pageSize?:number,total?:number}}
 */
export function pickPage(json) {
  const p = (json && typeof json === "object" && (json.page ?? json.pagination ?? json.meta)) || {};
  const out = {};
  const pageNo = p.page ?? p.pageNo ?? p.page_number ?? json?.page ?? json?.page_no;
  const pageSize = p.page_size ?? p.pageSize ?? p.size ?? json?.page_size ?? json?.pageSize;
  const total = p.total ?? p.count ?? json?.total ?? json?.total_count;
  if (Number.isFinite(Number(pageNo))) out.pageNo = Number(pageNo);
  if (Number.isFinite(Number(pageSize))) out.pageSize = Number(pageSize);
  if (Number.isFinite(Number(total))) out.total = Number(total);
  return out;
}

/**
 * 字符串化 + 截断（按码点切，中文安全）。
 * Stringify + code-point-safe truncate.
 * @param {any} v
 * @param {number} [max]
 * @returns {string}
 */
function str(v, max = 60) {
  if (v === null || v === undefined || v === "") return "-";
  const s = typeof v === "object" ? JSON.stringify(v) : String(v);
  const cps = [...s];
  return cps.length > max ? `${cps.slice(0, max).join("")}…` : s;
}

/**
 * 数字千分位（不是数字就原样）。
 * Thousands separator when numeric.
 * @param {any} v
 * @returns {string}
 */
function num(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n.toLocaleString("zh-CN") : str(v);
}

/**
 * 挑第一个存在且非空的候选键。
 * First candidate key with a non-empty value.
 * @param {object} item
 * @param {string[]} keys
 * @returns {any}
 */
function pick(item, keys) {
  for (const k of keys) {
    const v = item?.[k];
    if (v !== undefined && v !== null && v !== "") return v;
  }
  return undefined;
}

/**
 * 兜底回显：结构不认识时给精简 JSON（比报错友好、比瞎猜诚实）。
 * Honest fallback: compact JSON when the shape is unrecognized.
 * @param {any} json
 * @param {number} [max]
 * @returns {string}
 */
function rawEcho(json, max = 4000) {
  let s;
  try {
    s = JSON.stringify(json, null, 2);
  } catch {
    s = String(json);
  }
  const cps = [...s];
  return cps.length > max ? `${cps.slice(0, max).join("")}\n…（已截断）` : s;
}

// ── 各端点格式化 / per-endpoint formatters ──────────────────────

/** 知识库列表（mine/public 通用）/ namespace list formatter. */
export function formatLibNamespaces(json, scopeLabel) {
  const list = pickList(json, ["namespaces"]);
  if (!list.length) return `${scopeLabel}暂无知识库 / no knowledge bases`;
  const lines = [`📚 ${scopeLabel}知识库（${list.length} 个）`];
  list.forEach((it, i) => {
    const name = pick(it, ["name", "namespace", "slug", "id"]) ?? "?";
    const title = pick(it, ["display_name", "displayName", "title", "description"]) ?? "";
    const docs = pick(it, ["document_count", "doc_count", "documents", "file_count"]);
    const tokens = pick(it, ["token_count", "tokens", "chunk_count"]);
    const vis = pick(it, ["visibility", "is_public", "public"]);
    lines.push(
      `【${i + 1}】${str(name, 40)}${title && title !== name ? ` · ${str(title, 40)}` : ""}` +
        (docs !== undefined ? `\n 文档: ${num(docs)}${tokens !== undefined ? ` | 词元: ${num(tokens)}` : ""}` : "") +
        (vis !== undefined ? `\n 可见性: ${str(vis, 20)}` : ""),
    );
  });
  return lines.join("\n");
}

/** 单库统计 / stats formatter（认数值键逐行打，认不出回显）. */
export function formatLibStats(ns, json) {
  if (!json || typeof json !== "object") return `知识库「${ns}」统计: ${str(json, 200)}`;
  const flat = json.data && typeof json.data === "object" && !Array.isArray(json.data) ? json.data : json;
  const rows = [];
  const LABELS = {
    document_count: "文档数", doc_count: "文档数", documents: "文档数",
    token_count: "词元数", tokens: "词元数", chunk_count: "词元数", chunks: "词元数",
    retrieval_count: "检索次数", retrievals: "检索次数", queries: "检索次数",
    hit_count: "命中次数", hits: "命中次数",
    billed_tokens: "计费词元", billed: "计费词元", cost: "费用", amount: "费用",
    size: "体积", storage: "存储",
  };
  for (const [k, v] of Object.entries(flat)) {
    if (v === null || typeof v === "object") continue;
    rows.push(`${LABELS[k] ?? k}: ${num(v)}`);
  }
  const head = `📊 知识库「${ns}」统计`;
  return rows.length ? `${head}\n${rows.join("\n")}` : `${head}\n${rawEcho(json)}`;
}

/** 检索历史/计费流水 / retrieval-history rows. */
export function formatLibHistory(json, label) {
  const list = pickList(json, ["retrievals", "history", "items"]);
  if (!list.length) return `${label}：暂无记录`;
  const pg = pickPage(json);
  const head = pg.total !== undefined ? `${label}（共 ${num(pg.total)} 条）` : label;
  const lines = [`🧾 ${head}`];
  list.slice(0, 20).forEach((it, i) => {
    const q = pick(it, ["query", "question", "text"]) ?? "?";
    const hits = pick(it, ["hit_count", "hits", "matched", "result_count"]);
    const billed = pick(it, ["billed_tokens", "tokens", "cost_tokens", "charged"]);
    const at = pick(it, ["created_at", "createdAt", "time", "timestamp"]);
    const ns = pick(it, ["namespace", "kb", "kb_id"]);
    lines.push(`【${i + 1}】${str(q, 50)}\n  ${ns ? `库: ${str(ns, 30)} | ` : ""}命中: ${hits ?? "-"} | 计费: ${billed ?? "-"}${at ? ` | ${str(at, 24)}` : ""}`);
  });
  if (list.length > 20) lines.push(`…其余 ${list.length - 20} 条请翻页查看`);
  return lines.join("\n");
}

/** 文档列表 / document list. */
export function formatLibDocuments(json, label) {
  const list = pickList(json, ["documents", "items"]);
  if (!list.length) return `${label}：暂无文档`;
  const lines = [`📄 ${label}（${list.length} 篇）`];
  list.slice(0, 30).forEach((it, i) => {
    const id = pick(it, ["id", "doc_id", "document_id"]) ?? "?";
    const name = pick(it, ["name", "filename", "title", "source"]) ?? "?";
    const chunks = pick(it, ["chunk_count", "chunks", "token_count", "tokens"]);
    const status = pick(it, ["status", "state"]);
    // 词元切片形态：没有名字但有正文——正文升为标题行。
    // Chunk shape: no name but text — surface the snippet instead.
    const text = pick(it, ["text", "content", "snippet"]);
    lines.push(
      `【${i + 1}】${str(name, 50)} (ID: ${str(id, 24)})${chunks !== undefined ? ` | 词元/块: ${num(chunks)}` : ""}${status ? ` | ${str(status, 16)}` : ""}` +
      (name === "?" && text ? `\n${str(text, 200)}` : ""),
    );
  });
  if (list.length > 30) lines.push(`…共 ${list.length} 篇，其余请翻页`);
  return lines.join("\n");
}

/** 检索命中（核心使用路径）/ retrieval hits. */
export function formatLibRetrieve(query, json) {
  const list = pickList(json, ["results", "hits", "chunks", "matches"]);
  if (!list.length) {
    // 没命中也可能是空库/查询太偏——把原始结构带上，方便判断。
    return `🔍 检索「${str(query, 40)}」：没有命中词元（0 计费）\n${rawEcho(json, 1200)}`;
  }
  const lines = [`🔍 检索「${str(query, 40)}」：命中 ${list.length} 个词元`];
  list.forEach((it, i) => {
    const doc = pick(it, ["document", "document_name", "filename", "source", "doc_name"]) ?? "?";
    const cid = pick(it, ["id", "chunk_id", "token_id", "cid"]);
    const score = pick(it, ["score", "similarity", "relevance"]);
    const text = pick(it, ["text", "content", "snippet", "chunk", "body"]) ?? "";
    lines.push(
      `【${i + 1}】${str(doc, 40)}${cid ? ` #${str(cid, 20)}` : ""}${score !== undefined ? ` | score ${str(score, 8)}` : ""}\n${str(text, 300)}`,
    );
  });
  const billed = pick(json, ["billed_tokens", "tokens_billed", "charged_tokens"]);
  lines.push(billed !== undefined ? `\n本次计费词元: ${num(billed)}（命中才计费）` : "\n（命中才计费）");
  return lines.join("\n");
}

/** 账号用量 / account usage. */
export function formatLibUsage(json) {
  const flat = json && typeof json === "object" && !Array.isArray(json) ? (json.data && typeof json.data === "object" && !Array.isArray(json.data) ? json.data : json) : null;
  if (!flat) return `📈 知识库用量\n${rawEcho(json)}`;
  const rows = [];
  for (const [k, v] of Object.entries(flat)) {
    if (Array.isArray(v)) {
      rows.push(`${k}: ${v.length} 条`);
      continue;
    }
    if (v === null || typeof v === "object") continue;
    const LABELS = {
      total_retrievals: "检索总数", total_hits: "命中总数", billed_tokens: "计费词元",
      tokens: "词元数", cost: "费用", amount: "费用", balance: "余额",
      namespaces: "知识库数", documents: "文档数",
    };
    rows.push(`${LABELS[k] ?? k}: ${num(v)}`);
  }
  return rows.length ? `📈 知识库用量\n${rows.join("\n")}` : `📈 知识库用量\n${rawEcho(json)}`;
}

/** MCP 接入配置 / mcp config output（URL 自带凭据，提醒别外传）. */
export function formatLibMcpConfig(baseURL, nsOrId, json) {
  const path = pick(json, ["path", "url", "endpoint"]) ?? "";
  if (!path) return `没拿到 MCP 接入地址：\n${rawEcho(json)}`;
  const full = String(path).startsWith("http") ? String(path) : `${baseURL}${path}`;
  const label = typeof nsOrId === "string" ? nsOrId : JSON.stringify(nsOrId);
  return [
    `🔌 知识库「${label}」接入配置`,
    "",
    "MCP servers JSON（可直接放进 DSH 设置的 MCP 配置）：",
    "```json",
    JSON.stringify({ mcpServers: { "dianshu-kb": { url: full } } }, null, 2),
    "```",
    "",
    "HTTP 直连示例：",
    "```bash",
    `curl -X POST ${baseURL}/api/v1/retrieval/query \\`,
    `  -H "Authorization: Bearer <token>" \\`,
    '  -H "Content-Type: application/json" \\',
    `  -d '{"query":"你的问题","namespace":"${label}","top_k":5}'`,
    "```",
    "",
    "⚠️ 该地址自带凭据（前半段定位库、后半段定位计费账号），请勿外传或截图。",
  ].join("\n");
}

// ── 工具规格 / tool specs ───────────────────────────────────────

/**
 * 构建知识库 6 个工具规格（纯数据，defineTool 由 index.js 包装）。
 * Build the 6 KB tool specs.
 *
 * @param {object} deps
 * @param {ReturnType<import("./lib-client.js").createLibClient>} deps.client
 * @param {{read:()=>Promise<string>,set:(t:string)=>Promise<any>,clear:()=>Promise<any>,status:()=>Promise<any>,mask:(t?:string)=>string}} deps.tokens
 * @param {(msg:string)=>void} [deps.log]
 * @param {(opts?:{signal?:AbortSignal,log?:(m:string)=>void})=>Promise<string>} [deps.browserLoginImpl]
 * 知识库全自动登录（playwright lib 变体）/ KB automated login
 * @param {() => string} [deps.getBaseUrl] 站点地址（MCP 配置展示用）
 * @returns {Array<object>} defineTool 规格数组 / spec array
 */
export function buildLibToolSpecs({ client, tokens, log = () => {}, browserLoginImpl = null, getBaseUrl = () => "" }) {
  /** 现读 token（字符串）/ read the current token. */
  const currentToken = () => tokens.read();

  /**
   * 绑定并校验（失败回滚）——与主站 bind 同一姿态。
   * Bind → verify via session() → rollback on failure.
   * @param {string} token
   * @returns {Promise<string>} 展示用文案 / display text
   */
  async function bindAndVerify(token) {
    const clean = String(token ?? "").trim();
    if (!clean) throw new Error(`设置知识库 token 失败: 缺少 token 参数。可先试 action="browser" 全自动登录。`);
    try {
      await tokens.set(clean);
    } catch (err) {
      throw new Error(`设置知识库 token 失败: ${err?.message ?? err}`);
    }
    try {
      const sess = await client.session();
      const who = pick(sess ?? {}, ["nickname", "name", "username", "user", "display_name"]) ?? "?";
      return `知识库登录成功：${str(who, 40)}`;
    } catch (err) {
      await tokens.clear().catch(() => {});
      throw new Error(`设置知识库 token 失败: token 验证失败，已回滚（${err?.message ?? err}）。${LIB_NOT_LOGGED_IN}`);
    }
  }

  return [
    // ── 1. 登录管理 / login ─────────────────────────────────────
    {
      name: "dianshu_lib_login",
      description:
        "知识库（test-lib）登录管理：action=browser 全自动登录（打开知识库站点窗口，" +
        "正常登录后插件自动取回 knowhere 会话 token）；bind 绑定 token（备用：从该站 " +
        "浏览器 localStorage 复制）；status 查询登录态；logout 清除。" +
        " 与主站 token 是两套独立凭据。 KB sign-in: browser = fully automated, bind = manual token, status, logout.",
      parameters: {
        action: {
          type: "string",
          required: true,
          enum: ["browser", "bind", "status", "logout"],
          description: "操作 / action",
        },
        token: { type: "string", description: "action=bind 时必填：该站 knowhere_session_token 值" },
      },
      output: textOutput(),
      async execute(args, exec) {
        const action = String(args?.action ?? "").trim();
        if (action === "browser") {
          if (!browserLoginImpl) throw new Error("知识库浏览器登录未装配 / browser login not wired");
          try {
            const token = await browserLoginImpl({ signal: exec?.signal, log: (m) => log(m) });
            return await bindAndVerify(token);
          } catch (err) {
            if (err?.code === "playwright-missing" || err?.code === "no-browser") {
              throw new Error(`浏览器登录不可用（${err.message}）。可打开 ${getBaseUrl() || "知识库站点"} 登录后，从浏览器 localStorage 复制 knowhere_session_token 走 action="bind"。`);
            }
            throw new Error(`知识库浏览器登录失败: ${err?.message ?? err}`);
          }
        }
        if (action === "bind") return bindAndVerify(args?.token);
        if (action === "logout") {
          await tokens.clear();
          return "已退出知识库登录（本地凭据已清除）";
        }
        // status：软返回（对齐主站 check_login_status 语义，不抛错）。
        // status stays a soft return, like the market tool.
        const s = await tokens.status();
        if (!s?.configured) return `未登录知识库。${LIB_NOT_LOGGED_IN}`;
        try {
          const sess = await client.session();
          const who = pick(sess ?? {}, ["nickname", "name", "username", "user", "display_name"]) ?? "?";
          return `已登录知识库：${str(who, 40)}（token ${tokens.mask(await currentToken())}，来源 ${s.source}）`;
        } catch (err) {
          return `知识库 token 存在但会话校验失败：${err?.message ?? err}（token ${tokens.mask(await currentToken())}）`;
        }
      },
    },

    // ── 2. 知识库列表 / namespaces ──────────────────────────────
    {
      name: "dianshu_lib_namespaces",
      description:
        "列知识库。scope=mine 我的（需登录）；public 公开库（找可检索的库先用它）。" +
        " List my knowledge bases, or the public catalog.",
      parameters: {
        scope: { type: "string", enum: ["mine", "public"], description: "范围，默认 mine / scope, default mine" },
      },
      output: textOutput(),
      async execute(args, exec) {
        const scope = args?.scope === "public" ? "public" : "mine";
        try {
          const json =
            scope === "public"
              ? await client.listPublicNamespaces(exec?.signal)
              : await client.listNamespaces(exec?.signal);
          return formatLibNamespaces(json, scope === "public" ? "公开" : "我的");
        } catch (err) {
          libFail(scope === "public" ? "获取公开知识库列表失败: " : "获取知识库列表失败: ", err);
        }
      },
    },

    // ── 3. 检索（命中计费）/ retrieval ──────────────────────────
    {
      name: "dianshu_lib_search",
      description:
        "在指定知识库做原子词元检索（命中才计费）。namespace 用 dianshu_lib_namespaces " +
        "查得；top_k 默认 5。返回命中词元（含来源文档与片段），可直接引用作答。" +
        " Retrieve citation-ready tokens from one KB; only hits are billed.",
      parameters: {
        query: { type: "string", required: true, description: "检索问题/关键词 / the query" },
        namespace: { type: "string", description: "知识库名（与 kbId 二选一，优先 namespace）" },
        kbId: { type: "string", description: "知识库 ID（namespace 未知时用）/ numeric-or-string KB id" },
        topK: { type: "integer", description: "返回词元数，默认 5，上限 50 / top-k, capped 50" },
      },
      output: textOutput(),
      async execute(args, exec) {
        await libRequireLogin(currentToken, "知识库检索失败: ");
        const query = String(args?.query ?? "").trim();
        if (!query) throw new Error("知识库检索失败: query 不能为空");
        const namespace = String(args?.namespace ?? "").trim();
        const kbId = String(args?.kbId ?? "").trim();
        if (!namespace && !kbId) {
          throw new Error('知识库检索失败: 需要 namespace 或 kbId（先用 dianshu_lib_namespaces 查库名）');
        }
        let topK = Number(args?.topK);
        if (!Number.isFinite(topK) || topK <= 0) topK = 5;
        if (topK > 50) topK = 50;
        try {
          const json = await client.retrieve({ query, namespace: namespace || undefined, kbId: kbId || undefined, topK, signal: exec?.signal });
          return formatLibRetrieve(query, json);
        } catch (err) {
          libFail("知识库检索失败: ", err);
        }
      },
    },

    // ── 4. 文档浏览 / documents ─────────────────────────────────
    {
      name: "dianshu_lib_documents",
      description:
        "看知识库里的文档。传 docId 看单文档；docId + chunks=true 看该文档词元切片；" +
        "public=true 走公开库通道。文档浏览不计费（计费只在检索）。" +
        " Browse documents in a KB; optional chunk listing.",
      parameters: {
        namespace: { type: "string", required: true, description: "知识库名 / KB namespace" },
        docId: { type: "string", description: "可选：单文档 ID / optional document id" },
        chunks: { type: "boolean", description: "配合 docId 列词元块 / list chunks of docId" },
        public: { type: "boolean", description: "true=公开库通道 / use the public catalog" },
        pageNo: { type: "integer", description: "页码，默认 1 / page" },
        pageSize: { type: "integer", description: "每页，默认 20，上限 100 / page size" },
      },
      output: textOutput(),
      async execute(args, exec) {
        await libRequireLogin(currentToken, "获取知识库文档失败: ");
        const ns = String(args?.namespace ?? "").trim();
        if (!ns) throw new Error("获取知识库文档失败: namespace 不能为空");
        const docId = String(args?.docId ?? "").trim();
        const isPublic = Boolean(args?.public);
        const { pageNo, pageSize } = libPaging(args, 20);
        try {
          if (docId && args?.chunks) {
            const json = isPublic
              ? await client.publicDocumentChunks(ns, docId, { page: pageNo, pageSize, signal: exec?.signal })
              : await client.publicDocumentChunks(ns, docId, { page: pageNo, pageSize, signal: exec?.signal });
            return formatLibDocuments(json, `文档 ${docId} 词元（${ns}）`);
          }
          if (docId) {
            const json = await client.publicDocument(ns, docId, exec?.signal);
            return `📄 ${ns}/${docId}\n${rawEcho(json)}`;
          }
          const json = isPublic
            ? await client.publicDocuments(ns, { page: pageNo, pageSize, signal: exec?.signal })
            : await client.documents({ namespace: ns, page: pageNo, pageSize, signal: exec?.signal });
          return formatLibDocuments(json, `${isPublic ? "公开库 " : ""}「${ns}」`);
        } catch (err) {
          libFail("获取知识库文档失败: ", err);
        }
      },
    },

    // ── 5. 用量与计费 / usage ───────────────────────────────────
    {
      name: "dianshu_lib_usage",
      description:
        "知识库用量：传 namespace 看单库统计+30天趋势+最近检索计费流水；" +
        "不传看账号级用量与检索流水。费用敏感时用它核对「命中才计费」。" +
        " KB usage & billing: per-KB stats/trend/history, or account-level.",
      parameters: {
        namespace: { type: "string", description: "可选：限定某个库 / optional KB name" },
        days: { type: "integer", description: "趋势天数，默认 30 / trend days" },
        pageNo: { type: "integer", description: "流水页码，默认 1 / history page" },
        pageSize: { type: "integer", description: "流水每页，默认 20 / history page size" },
      },
      output: textOutput(),
      async execute(args, exec) {
        await libRequireLogin(currentToken, "获取知识库用量失败: ");
        const ns = String(args?.namespace ?? "").trim();
        const { pageNo, pageSize } = libPaging(args, 20);
        let days = Number(args?.days);
        if (!Number.isFinite(days) || days <= 0) days = 30;
        try {
          if (ns) {
            const [stats, trend, history] = await Promise.all([
              client.namespaceStats(ns, exec?.signal),
              client.retrievalTrend(ns, days, exec?.signal).catch((e) => ({ __err: e })),
              client.retrievalHistory(ns, { page: pageNo, pageSize, signal: exec?.signal }).catch((e) => ({ __err: e })),
            ]);
            let out = formatLibStats(ns, stats);
            out += `\n\n${trend?.__err ? `趋势获取失败: ${trend.__err?.message ?? trend.__err}` : rawEcho(trend, 1500)}`;
            out += `\n\n${history?.__err ? `检索历史获取失败: ${history.__err?.message ?? history.__err}` : formatLibHistory(history, `「${ns}」最近检索`)}`;
            return out;
          }
          const [usage, retrievals] = await Promise.all([
            client.usage(exec?.signal),
            client.usageRetrievals({ page: pageNo, pageSize, signal: exec?.signal }).catch((e) => ({ __err: e })),
          ]);
          let out = formatLibUsage(usage);
          out += `\n\n${retrievals?.__err ? `检索流水获取失败: ${retrievals.__err?.message ?? retrievals.__err}` : formatLibHistory(retrievals, "账号检索流水")}`;
          return out;
        } catch (err) {
          libFail("获取知识库用量失败: ", err);
        }
      },
    },

    // ── 6. MCP 接入配置 / mcp config ────────────────────────────
    {
      name: "dianshu_lib_mcp_config",
      description:
        "为指定知识库生成 MCP 接入配置（该产品的官方接入方式）：返回自带凭据的接入 " +
        "URL 与 mcpServers JSON、HTTP curl 示例。地址含计费身份，提醒用户勿外传。" +
        " Mint the official MCP endpoint config for a KB (URL embeds credentials).",
      parameters: {
        namespace: { type: "string", description: "知识库名（与 kbId 二选一）/ KB name" },
        kbId: { type: "string", description: "知识库 ID / KB id" },
      },
      output: textOutput(),
      async execute(args, exec) {
        await libRequireLogin(currentToken, "获取知识库 MCP 配置失败: ");
        const ns = String(args?.namespace ?? "").trim();
        const kbId = String(args?.kbId ?? "").trim();
        if (!ns && !kbId) throw new Error("获取知识库 MCP 配置失败: 需要 namespace 或 kbId");
        try {
          const json = await client.mcpEndpoint({ namespace: ns || undefined, kbId: kbId || undefined, signal: exec?.signal });
          return formatLibMcpConfig(getBaseUrl(), ns || kbId, json);
        } catch (err) {
          libFail("获取知识库 MCP 配置失败: ", err);
        }
      },
    },
  ];
}

/**
 * 分页参数（与主站同款语义：≥1、上限 100）。
 * Paging clamp shared with the market tools.
 * @param {any} args
 * @param {number} defSize
 * @returns {{pageNo:number,pageSize:number}}
 */
function libPaging(args, defSize) {
  let pageNo = Number(args?.pageNo);
  if (!Number.isFinite(pageNo) || pageNo < 1) pageNo = 1;
  let pageSize = Number(args?.pageSize);
  if (!Number.isFinite(pageSize) || pageSize <= 0) pageSize = defSize;
  if (pageSize > 100) pageSize = 100;
  return { pageNo, pageSize };
}
