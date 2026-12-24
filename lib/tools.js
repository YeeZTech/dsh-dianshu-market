/**
 * 工具定义（12 个，纯规格工厂）
 * Tool specs (12 tools) — a pure factory, no host imports.
 *
 * 错误语义（v0.6.0 起）：未登录、登录过期、资源不存在都以【抛错】呈现
 * （宿主会标成工具错误），并带统一中文前缀（如「查询订单失败: 未登录」）。
 * Error semantics: missing login / expired session / unknown id THROW
 * (the host marks them as tool errors) with uniform Chinese prefixes.
 *
 * 这里只产出 defineTool 兼容的「规格对象」数组；index.js 在宿主内
 * 用 defineTool(spec) 包一层再注册。这样拆的原因：
 * - lib/* 保持零宿主依赖，可用 node:test 直接跑单测；
 * - defineTool 的 schema 编译只发生在宿主运行时。
 * This module returns plain defineTool-compatible specs; index.js wraps
 * them with the host's defineTool at registration time. Rationale:
 * lib/* stays host-import-free so node:test can exercise everything,
 * while schema compilation happens only inside the host.
 *
 * 工具输出统一为 {type:"string"}：纯文本结果；
 * render 必须返回 ContentBlock[]（[{type:"text",text}]），裸字符串会
 * 让宿主 finalizeContent 崩掉（dsh-free-search 同款注释）。
 * Output is a plain string; render must
 * return ContentBlock[] — a bare string crashes host finalizeContent.
 */

import {
  formatAPIList,
  formatApiDetail,
  formatDatasetDetail,
  formatDatasetSearch,
  formatDownloadList,
  formatHomepageRecommend,
  formatMyDatasetList,
  formatOrderList,
  formatProfile,
  formatTransactions,
  formatWallet,
} from "./format.js";
import { downloadTask } from "./pipeline.js";
import { preparePublish, publishFromDraft, setDatasetListing, prepareEditDataset, editDatasetFromDraft } from "./publish.js";
import { saveAPIData } from "./api-data.js";
import { createSdkClient } from "./sdk.js";
import {
  fmtBytes,
  inspectFile,
  loadToSqlite,
  runQuery,
  sanitizeIdent,
} from "./analysis.js";
import path from "node:path";
import { readFileWindow } from "./workspace.js";
import { browserLogin } from "./browser-login.js";
import { extractToken } from "./token-extract.js";
import { stringOutput } from "./tool-output.js";

/** 缺 token 时的操作指引（抛错文案复用）。首选全自动 browser，手动 bind 为备用。
 *  How to sign in — reused in throw messages. Browser flow first, manual bind fallback. */
const NOT_LOGGED_IN =
  "未登录。请先调用 dianshu_login（action=\"browser\" 全自动打开浏览器登录；" +
  '或 action="bind", token="..." 粘贴 dianshudata.com Local Storage 里的 token）。';

/** 登录过期（401/403）文案：按错误抛出。
 *  Expired-session message — thrown as a tool error. */
const SESSION_EXPIRED =
  '登录已过期（HTTP 401/403）。请重新 dianshu_login（action="browser"）登录，' +
  '或重新复制 token 走 action="bind"。';

/**
 * 分页参数归一化（兜底逻辑）。
 * Normalize paging args (fallbacks).
 * @param {number|undefined} pageNo 页码，从 1 起 / 1-based page
 * @param {number|undefined} pageSize 每页条数 / page size
 * @param {number} defSize 该端点的默认条数 / endpoint default
 * @returns {{pageNo:number,pageSize:number}}
 */
function paging(pageNo, pageSize, defSize) {
  const n = Number.isInteger(pageNo) && pageNo > 0 ? pageNo : 1;
  // 上限 100：防止模型误填超大 pageSize 拖垮会话上下文。
  // Cap at 100 so a rogue pageSize cannot blow up the context window.
  const s = Number.isInteger(pageSize) && pageSize > 0 ? Math.min(pageSize, 100) : defSize;
  return { pageNo: n, pageSize: s };
}

/**
 * 判断错误是否为「登录态失效」，是则给软提示。
 * Map auth failures to the soft re-login hint; rethrow anything else.
 * v0.6.0 修正：站点登录失效是 HTTP 200 + 信封 resultCode 401
 * 「失败,用户未登录或登录失效」（线上探针证实），所以判据必须含信封码
 * 与文案正则，不能只看 HTTP status。
 * @param {unknown} err
 * @returns {string|null} 软提示文案或 null / hint or null
 */
function authHint(err) {
  if (isAuthError(err)) return SESSION_EXPIRED;
  return null;
}

/** 登录态失效判定：HTTP 401/403 或信封 resultCode 401/403 或文案命中。 */
function isAuthError(err) {
  if (err?.status === 401 || err?.status === 403) return true;
  if (err?.code === 401 || err?.code === 403) return true;
  return /未登录|登录失效/.test(String(err?.message ?? ""));
}

/**
 * catch 块统一出口：任何错误都带中文前缀抛出（宿主标工具错误），
 * 登录过期换成可操作的重新登录文案。
 * Shared catch exit: every error throws with a Chinese prefix; auth failures map
 * to the re-login wording.
 * @param {string} prefix 统一中文前缀（含冒号空格）/ handler prefix
 * @param {unknown} err
 * @returns {never}
 */
function failWith(prefix, err) {
  if (isAuthError(err)) throw new Error(`${prefix}${SESSION_EXPIRED}`);
  throw new Error(`${prefix}${err?.message ?? err}`);
}

/**
 * 登录门禁：无 token 直接抛「<前缀>未登录…」。
 * Login gate — throws outright instead of returning soft text.
 * @param {() => Promise<string>} readToken
 * @param {string} prefix
 * @returns {Promise<string>} token（非空）/ the non-empty token
 */
async function requireLogin(readToken, prefix) {
  const token = await readToken();
  if (!token) throw new Error(`${prefix}${NOT_LOGGED_IN}`);
  return token;
}

/**
 * 生成全部工具规格（M0 七件 + M1/M2 下载与分析扩展）。
 * Build all tool specs (7 read-only + download/API-call/analysis extensions).
 *
 * @param {object} deps
 * @param {import("./client.js").DianshuClient} deps.client  API 客户端 / client
 * @param {import("./token-store.js").createTokenStore extends any ? any : any} deps.tokens token 存储 / token store
 * @param {(msg:string)=>void} [deps.log] 调试日志 / debug logger
 * @param {object} [deps.chain] createChainClient 产物 / chain client (download 用)
 * @param {object} [deps.kms] createKmsClient 产物 / KMS client (download 用)
 * @param {object} [deps.workspace] createWorkspace 产物 / download ledger
 * @param {() => string} [deps.getOutputDir] 输出目录 / output dir getter
 * @param {Function} [deps.sdkFactory] SDK 客户端工厂（测试注入替身）/ data-API SDK factory
 * @param {Function} [deps.downloadRunner] 管线函数（测试注入替身）/ pipeline fn
 * @param {Function} [deps.inspectFn] 文件探查（测试注入替身）/ file profiler
 * @param {Function} [deps.loadSqlite] SQL 装载（测试注入替身）/ loader
 * @param {Function} [deps.queryFn] SQL 执行（测试注入替身）/ query runner
 * @param {Function} [deps.browserLoginImpl] 浏览器跳转登录实现（测试注入替身）
 * @returns {object[]} defineTool 兼容规格数组 / array of tool specs
 */
export function buildToolSpecs({
  client, tokens, log = () => {},
  chain = null, kms = null, workspace = null, getOutputDir = () => "",
  sdkFactory = createSdkClient, downloadRunner = downloadTask,
  saveAPIDataImpl = saveAPIData,
  inspectFn = inspectFile, loadSqlite = loadToSqlite, queryFn = runQuery,
  browserLoginImpl = browserLogin,
  // 配置项注入（index.js 现读 volatile 字段）：落盘开关 + 链上等待上限。
  // Config getters wired by index.js: api-data dump switch + poll budget.
  getApiDataKeep = () => true,
  getDownloadPollTimeoutMs = () => undefined,
  // 发布链路：主站/DOS 地址 + 可替换的发布执行器（测试注入替身）。
  // Publish seam: API + DOS base and an injectable publish runner.
  getApiBase = () => "",
  getDosBase = () => "",
  // 安全可控发布的三条后端地址（域名服务 / 域绑定 / KMS）
  getDomainBackendUrl = () => "",
  getDsboxManagerUrl = () => "",
  getKmsUrl = () => "",
  // 两段式发布：草案生成器 + 确认执行器（测试可整体替换）
  // Two-step publish: draft builder + confirmed executor (both injectable).
  prepareRunner = preparePublish,
  confirmRunner = publishFromDraft,
  // 两段式编辑：同样可注入替身
  editPrepareRunner = prepareEditDataset,
  editConfirmRunner = editDatasetFromDraft,
  // 上下架执行器（测试注入替身，避免真打接口）
  listingRunner = setDatasetListing,
  // 配置桥处理器（config-api makeConfigHandler 的返回）：
  // 聊天里读写三组件配置，等价于设置页配置卡片。
  // Config bridge dispatcher from makeConfigHandler — chat parity for the
  // settings-page config card.
  handleConfig = null,
}) {
  /**
   * 读 token；空即未登录。
   * Read token; empty string means signed out.
   * @returns {Promise<string>}
   */
  const currentToken = () => tokens.read();

  /**
   * 存 token → 调接口验证 → 失败回滚。bind 与 browser 两条路共用。
   * Store, verify against the API, roll back on failure. Shared by bind/browser.
   * @param {string} token 站点 token / site token
   * @param {string} via 来源描述（进成功文案）/ provenance label
   * @returns {Promise<string>} 成功文案 / success message
   */
  async function bindAndVerify(token, via) {
    await tokens.set(token);
    try {
      const u = await client.getUserInfo();
      if (!u) throw new Error("empty user info");
      return `✅ ${via}典枢账号：${u.userName ?? u.userNo ?? "(未知昵称)"}（token ${tokens.mask(token)}）`;
    } catch (err) {
      // 存而不验不可取：这里验证失败即回滚，
      // 避免坏凭据让后续工具全部报 401。Deliberate improvement.
      await tokens.clear().catch(() => {});
      throw new Error(
        `设置 token 失败: token 验证失败，已回滚（${err?.message ?? err}）。${NOT_LOGGED_IN}`,
      );
    }
  }

  return [
    // ── 1. 登录管理 / sign-in management ────────────────────────
    {
      name: "dianshu_login",
      description:
        "典枢登录管理：action=browser 全自动登录（打开本机浏览器窗口，用户正常登录，" +
        "插件自动取回 token——优先走官方 OAuth 授权码 PKCE 链路，站点 token 为兜底，" +
        "无需任何手动复制）；bind 绑定 token（备用：从 " +
        "dianshudata.com 浏览器 localStorage 复制）；status 查看登录态与昵称；" +
        "logout 清除已存 token。" +
        " Dianshu sign-in: browser = fully automated (opens a browser window, " +
        "captures the credential via the official auth-code PKCE flow, falling " +
        "back to the site token; no manual copy); bind a token manually as " +
        "fallback; check status; or sign out.",
      parameters: {
        action: {
          type: "string",
          required: true,
          enum: ["browser", "bind", "status", "logout"],
          description:
            "操作：browser 全自动浏览器登录（依赖 playwright，宿主环境里可能不可用）| " +
            "bind 绑定 token（可整串粘贴 document.cookie）| status 查询 | logout 退出",
        },
        token: {
          type: "string",
          description:
            "action=bind 时必填：站点凭据。可以只贴 token，也可以贴整串 document.cookie" +
            "（会从中提取 token）；浏览器 F12 → Console → 输入 document.cookie 复制即可。" +
            " Site credential for bind; a whole document.cookie string works too.",
        },
      },
      output: stringOutput(),
      async execute(args, exec) {
        const action = args?.action;
        if (action === "browser") {
          // 幂等：已登录且 token 仍有效时不折腾浏览器。
          // Idempotent: skip the dance when a valid session exists.
          const existing = await tokens.read();
          if (existing) {
            try {
              const u = await client.getUserInfo();
              if (u) {
                return `已登录典枢（${u.userName ?? u.userNo ?? ""}），无需重复登录。`;
              }
            } catch {
              /* 失效则继续走登录流程 / expired — fall through */
            }
          }
          let token;
          try {
            token = await browserLoginImpl({ log, signal: exec?.signal });
          } catch (err) {
            // 可预期结局给软文案 + 手动兜底，不 throw。
            // Expected outcomes return guidance instead of throwing.
            if (err?.code === "playwright-missing" || err?.code === "no-browser") {
              // 全自动链路缺件（依赖或本机浏览器）：说清楚补法，再给手动路。
              // Automated path unavailable (dep or local browser missing).
              return (
                `⚠️ 无法自动打开浏览器：${err.message}。` +
                "兜底：手动访问 dianshudata.com 登录，在开发者工具（F12）→ " +
                "Application/存储 → Local Storage 复制 token 的值，" +
                '再调用本工具（action="bind", token="..."）。'
              );
            }
            if (err?.code === "page-missing") {
              return (
                "ℹ️ 站点登录协助页不可访问，本机浏览器兜底也未能完成。" +
                NOT_LOGGED_IN
              );
            }
            if (err?.code === "open-failed") {
              return (
                "⚠️ 打开浏览器失败。请手动访问 dianshudata.com 登录后，" +
                "复制 Local Storage 里的 token，调用 dianshu_login" +
                '（action="bind", token="..."）绑定。'
              );
            }
            if (err?.code === "timeout" || err?.code === "aborted") {
              return (
                "⚠️ 浏览器登录未完成（超时或已取消）。可重试 action=browser，" +
                '或手动复制 token 走 action="bind"。'
              );
            }
            throw err;
          }
          return bindAndVerify(token, "浏览器登录完成，已绑定");
        }
        if (action === "bind") {
          // 用户粘过来的常常是整串 document.cookie 或带 JSON 的片段，
          // 统一在这里清洗成裸 token，避免「粘对了一部分还是失败」。
          const token = extractToken(args?.token);
          if (!token) {
            // 缺参按错误抛，文案教模型怎么补。
            // Missing arg throws outright; the message teaches the retry.
            throw new Error(
              '设置 token 失败: 缺少可用 token。获取方式：浏览器登录站点后按 F12 打开控制台，' +
              '输入 document.cookie 回车，把输出整串复制过来，重新调用 ' +
              '（action="bind", token="粘贴整串"）——不需要自己挑出 token。',
            );
          }
          // 先存后验：验证失败即回滚删除，避免留下坏凭据。
          // Store-then-verify: roll back on failure, never keep a bad token.
          return bindAndVerify(token, "已绑定");
        }
        if (action === "status") {
          const st = await tokens.status();
          if (!st.configured) return "未登录典枢。" + NOT_LOGGED_IN;
          try {
            const u = await client.getUserInfo();
            return `已登录（凭据来源：${st.source}）\n${u ? formatProfile(u) : "（token 存在但接口未返回资料，可能已过期）"}`;
          } catch (err) {
            const hint = authHint(err);
            return hint ?? `⚠️ 凭据存在（${st.source}），但接口调用失败：${err?.message ?? err}`;
          }
        }
        if (action === "logout") {
          await tokens.clear();
          return "✅ 已退出典枢登录（本地凭据已删除）。";
        }
        throw new Error(`未知 action: ${action}（支持 browser|bind|status|logout）`);
      },
    },

    // ── 2. 账户概览：资料+钱包 / account overview ────────────────
    {
      name: "dianshu_account",
      description:
        "查看当前典枢账号的资料与钱包余额（昵称、典枢号、可用/冻结/可提现）。" +
        " Show Dianshu profile and wallet balance in one call.",
      parameters: {},
      output: stringOutput(),
      async execute(_args, exec) {
        await requireLogin(currentToken, "获取资料失败: ");
        // 无外层 try：错误只在此处成型一次，避免 failWith 再包一层双前缀。
        // No outer try — each error is wrapped exactly once.
        const [user, wallet] = await Promise.all([
          client.getUserInfo(exec?.signal).catch((e) => ({ __err: e })),
          client.getWalletBalance(exec?.signal).catch((e) => ({ __err: e })),
        ]);
        if (user?.__err) failWith("获取资料失败: ", user.__err);
        const lines = [
          user ? formatProfile(user) : "（未取到资料）",
          "",
          wallet?.__err
            ? `获取钱包失败: ${wallet.__err?.message ?? wallet.__err}`
            : formatWallet(wallet),
        ];
        return lines.join("\n");
      },
    },

    // ── 3. 交易明细 / transactions ──────────────────────────────
    {
      name: "dianshu_transactions",
      description:
        "典枢钱包交易明细分页列表（类型、状态、金额、关联数据集、时间）。" +
        " Paged wallet transaction history for the Dianshu account.",
      parameters: {
        pageNo: { type: "integer", description: "页码，从 1 开始，默认 1 / 1-based page" },
        pageSize: { type: "integer", description: "每页条数，默认 10，上限 100 / rows per page" },
      },
      output: stringOutput(),
      async execute(args, exec) {
        await requireLogin(currentToken, "查询交易明细失败: ");
        const { pageNo, pageSize } = paging(args?.pageNo, args?.pageSize, 10);
        try {
          const result = await client.listWalletTransactions({ pageNo, pageSize }, exec?.signal);
          return formatTransactions(result);
        } catch (err) {
          failWith("查询交易明细失败: ", err);
        }
      },
    },

    // ── 4. 数据集：搜索/推荐/我的 + 详情入口 ─────────────────────
    {
      name: "dianshu_search",
      description:
        "典枢数据集检索。scope=market 按关键词搜市场（keyword 必填）；" +
        "recommend 取首页推荐（无需登录）；mine 查我发布的。结果含详情页 URL。" +
        " Search the marketplace, list homepage picks, or my own datasets.",
      parameters: {
        scope: {
          type: "string",
          enum: ["market", "recommend", "mine"],
          description: "检索范围，默认 market / search scope, defaults to market",
        },
        keyword: {
          type: "string",
          description: "市场搜索关键词（scope=market 时必填）/ keyword for market search",
        },
        pageNo: { type: "integer", description: "页码，默认 1 / 1-based page" },
        pageSize: { type: "integer", description: "每页条数：market 默认 10，mine 默认 10，上限 100（超出会被截断）/ page size, capped at 100" },
        status: {
          type: "integer",
          enum: [1, 2, 3, 4],
          description:
            "仅 scope=mine 生效：按上下架状态过滤。1 已上架 / 2 已下架 / 3 待审核 / 4 审核不通过；不传则返回全部。" +
            " 结果里每条都带状态与下架原因。" +
            " mine only: filter by listing status (1 on sale, 2 offline, 3 pending, 4 rejected); omit for all.",
        },
      },
      output: stringOutput(),
      async execute(args, exec) {
        const scope = args?.scope ?? "market";
        // 每个 scope 用 统一前缀，登录门禁同样按 scope 文案。
        const prefix = scope === "recommend" ? "获取首页推荐失败: "
          : scope === "mine" ? "获取我的数据集失败: " : "搜索数据集失败: ";
        // 登录门禁在 try 之外：requireLogin 的「未登录」文案不能被
        // failWith 再映射成「登录已过期」（那是会话失效专用文案）。
        // Gate outside try so our own 未登录 wording is not remapped.
        if (scope !== "recommend") await requireLogin(currentToken, prefix);
        try {
          if (scope === "recommend") {
            // 推荐是公开 GraphQL，不要求登录态。
            // Public GraphQL endpoint — no session required.
            const rec = await client.getHomepageRecommend(exec?.signal);
            return formatHomepageRecommend(rec);
          }
          if (scope === "mine") {
            const { pageNo, pageSize } = paging(args?.pageNo, args?.pageSize, 10);
            // keyword 在 mine 视图里当名称过滤；status 交给后端按 datasetStatus 筛
            const keyword = String(args?.keyword ?? "").trim();
            const result = await client.listMyDatasets(
              { pageNo, pageSize, status: args?.status, name: keyword || undefined },
              exec?.signal,
            );
            return formatMyDatasetList(result);
          }
          // scope=market：keyword 为空直接给提示。
          // Empty keyword is rejected up-front (parity with the site behaviour).
          const keyword = String(args?.keyword ?? "").trim();
          if (!keyword) return "⚠️ scope=market 需要 keyword 关键词，例如「医疗 影像」。想逛市场可先用 scope=recommend。";
          const { pageNo, pageSize } = paging(args?.pageNo, args?.pageSize, 10);
          const result = await client.searchDatasets({ keyword, pageNo, pageSize }, exec?.signal);
          return formatDatasetSearch(result);
        } catch (err) {
          failWith(prefix, err);
        }
      },
    },

    // ── 5. 数据集详情 / dataset detail ──────────────────────────
    {
      name: "dianshu_dataset",
      description:
        "按数据集 ID 查看典枢数据集详情（卖家、价格、格式、大小、描述、页面 URL）。" +
        " Fetch one dataset's detail by its numeric id.",
      parameters: {
        datasetId: {
          type: "integer",
          required: true,
          description: "数据集 ID（来自搜索结果）/ dataset id from search results",
        },
      },
      output: stringOutput(),
      async execute(args, exec) {
        await requireLogin(currentToken, "获取数据集详情失败: ");
        const id = Number(args?.datasetId);
        if (!Number.isInteger(id) || id <= 0) throw new Error("datasetId 需为正整数 / datasetId must be a positive integer");
        try {
          const detail = await client.getDatasetDetail(id, exec?.signal);
          return formatDatasetDetail(detail);
        } catch (err) {
          failWith("获取数据集详情失败: ", err);
        }
      },
    },

    // ── 5b. 数据集上下架 / dataset listing ──────────────────────
    {
      name: "dianshu_dataset_listing",
      description:
        "上架 / 下架 / 删除自己发布的数据集。offline=下架，立即生效、市场不可见；" +
        "online=重新上架，会提交审核（状态变「待审核」，审核通过后自动上架，不是立刻恢复）。" +
        "已上架或审核中的数据重复提交会直接被拒。" +
        "delete=删除，不可逆，仅「已下架」或「审核不通过」的可删，已上架必须先 offline；已购用户的订单不受影响。" +
        " 用 dianshu_search(scope=mine) 可先查到自己数据集的 ID 与上下架状态。" +
        " Toggle listing of your own dataset: offline (immediate) or online " +
        "(re-submits for review, goes live after approval); delete removes it permanently " +
        "(only offline/rejected rows).",
      parameters: {
        datasetId: {
          type: "integer",
          required: true,
          description: "自己发布的数据集 ID（dianshu_search scope=mine 结果里的 ID）/ your dataset id",
        },
        action: {
          type: "string",
          required: true,
          enum: ["offline", "online", "delete"],
          description:
            "offline 下架（立即生效）| online 重新上架（提交审核）| delete 删除（不可审核中/已上架不可删；其他状态不可删）/ offline, online or delete",
        },
      },
      output: stringOutput(),
      async execute(args, exec) {
        const action = args?.action;
        const prefix =
          action === "offline" ? "下架数据集失败: "
            : action === "delete" ? "删除数据集失败: "
              : "上架数据集失败: ";
        await requireLogin(currentToken, prefix);
        const id = Number(args?.datasetId);
        if (!Number.isInteger(id) || id <= 0) {
          return "⚠️ datasetId 必须是正整数：先在 dianshu_search(scope=mine) 的结果里找到要操作的数据集 ID。";
        }
        try {
          await listingRunner({ client, getApiBase, log }, id, action, exec?.signal);
          return action === "offline"
            ? `✅ 已下架数据集 ${id}（立即生效，市场已不可见）。之后可用 action="online" 重新上架，或 action="delete" 删除。`
            : action === "delete"
              ? `✅ 已删除数据集 ${id}（不可逆：市场与「我的数据」里都不再展示；已购用户的订单不受影响）。`
              : `✅ 已提交重新上架：数据集 ${id}（状态变为「待审核」，审核通过后自动上架）。`;
        } catch (err) {
          failWith(prefix, err);
        }
      },
    },

    // ── 6. 订单 / 可下载（两种视图合一）────────────────
    {
      name: "dianshu_orders",
      description:
        "典枢已购任务列表。downloadableOnly=true 时只列可下载的数据产品" +
        "（文件类型/标识），否则列全部订单（含支付状态）。" +
        " List purchased orders, or only downloadable products.",
      parameters: {
        downloadableOnly: {
          type: "boolean",
          description: "仅显示可下载项，默认 false / downloadable view switch",
        },
        pageNo: { type: "integer", description: "页码，默认 1 / 1-based page" },
        pageSize: { type: "integer", description: "每页条数：普通列表默认 20，downloadableOnly 默认 50 / page size" },
      },
      output: stringOutput(),
      async execute(args, exec) {
        const downloadable = args?.downloadableOnly === true;
        // 两种视图各用各的默认页宽（订单 20 / 可下载 50）。
        await requireLogin(currentToken, downloadable ? "查询可下载列表失败: " : "查询订单失败: ");
        const { pageNo, pageSize } = paging(args?.pageNo, args?.pageSize, downloadable ? 50 : 20);
        try {
          const tasks = await client.listTasks({ pageNo, pageSize }, exec?.signal);
          return downloadable ? formatDownloadList(tasks) : formatOrderList(tasks);
        } catch (err) {
          failWith(downloadable ? "查询可下载列表失败: " : "查询订单失败: ", err);
        }
      },
    },

    // ── 7. 已购 API：列表 + 详情（带 apiId 即详情）───────────────
    {
      name: "dianshu_apis",
      description:
        "已购数据 API。不传 apiId 列全部（名称/ID/用量）；传 apiId 看详情" +
        "（请求头、Query/Body 参数与示例）。详情参数列表请原样展示给用户，" +
        "参数名与示例值禁止推测编造；调用请用 dianshu_call_api。" +
        " List purchased data APIs, or fetch one API's parameter detail.",
      parameters: {
        apiId: {
          type: "integer",
          description: "可选：查看该 API 详情；缺省则列表 / optional detail lookup",
        },
        pageNo: { type: "integer", description: "列表页码，默认 1 / list page" },
        pageSize: { type: "integer", description: "列表每页条数，默认 50 / list page size" },
      },
      output: stringOutput(),
      async execute(args, exec) {
        const detailMode = args?.apiId !== undefined && args?.apiId !== null;
        await requireLogin(currentToken, detailMode ? "获取 API 详情失败: " : "查询已购 API 失败: ");
        try {
          if (detailMode) {
            const id = Number(args.apiId);
            if (!Number.isInteger(id) || id <= 0) throw new Error("apiId 需为正整数 / apiId must be a positive integer");
            const detail = await client.getApiDetail(id, exec?.signal);
            if (!detail) return `API ${id} 不存在`;
            return formatApiDetail(detail);
          }
          const { pageNo, pageSize } = paging(args?.pageNo, args?.pageSize, 50);
          const result = await client.listPurchasedApis({ pageNo, pageSize }, exec?.signal);
          return formatAPIList(result);
        } catch (err) {
          failWith(detailMode ? "获取 API 详情失败: " : "查询已购 API 失败: ", err);
        }
      },
    },

    // ── 8. 数据 API 调用（M1）/ data API call ───────────────────
    {
      name: "dianshu_call_api",
      description:
        "调用已购数据 API（ECDH 加密参数 + 加密响应解密，全流程自动）。" +
        "需要先用 dianshu_apis 查到 apiId 或 uniqueApiId；appCode 缺省取当前账号资料。" +
        " query/body 的键值都会被序列化为字符串并合并为一组参数；" +
        "每次成功调用结果同时落盘到输出目录 api-data/ 下。" +
        "Call a purchased data API end-to-end (encrypted request/response).",
      parameters: {
        apiId: { type: "integer", description: "已购 API 的数字 ID / numeric API id" },
        uniqueApiId: { type: "string", description: "已购 API 的唯一 ID（优先用）/ unique API id" },
        appCode: { type: "string", description: "可选：应用编码，缺省自动取 / optional app code" },
        method: { type: "string", enum: ["GET", "POST"], description: "缺省按 API 详情的请求方式 / default from detail" },
        // 宿主 DSL 规则：type:"object" 必须显式 additionalProperties
        // （schema.ts:368）。键值开放集合 → true；值统一被 stringifyParams 转字符串。
        // Host DSL rule: object nodes must declare openness explicitly.
        query: {
          type: "object",
          additionalProperties: true,
          description: "GET 查询参数 {键:值} / query params",
        },
        body: {
          type: "object",
          additionalProperties: true,
          description: "POST 表单参数 {键:值} / body params",
        },
      },
      output: stringOutput(),
      async execute(args, exec) {
        await requireLogin(currentToken, "调用 API 失败: ");
        const signal = exec?.signal;
        try {
          // ── uniqueApiId 解析（权威路径）──
          // 永远走 GetAPIDetail(apiId) 拿 detail.UniqueAPIID ——
          // 已购列表项（PurchasedAPIItem 结构）根本没有 uniqueApiId 字段，
          // v0.5 之前从列表里捞是死路（测试替身造了个假字段才没露馅）。
          // The authoritative source is the API detail; list items lack the field.
          const apiId = args?.apiId != null && args?.apiId !== "" ? Number(args.apiId) : null;
          if (args?.apiId != null && args?.apiId !== "" && (!Number.isInteger(apiId) || apiId <= 0)) {
            throw new Error("apiId 需为正整数 / apiId must be a positive integer");
          }
          let detail = null;
          if (apiId) detail = await client.getApiDetail(apiId, signal);
          const uniqueApiId = String(args?.uniqueApiId || detail?.uniqueApiId || detail?.apiCode || "").trim();
          if (!uniqueApiId) {
            throw new Error("需要 apiId 或 uniqueApiId（先用 dianshu_apis 查询）。");
          }
          // ── method：显式 > 详情 requestMethod（1=GET 其余 POST）> POST ──
          // 缺省零值 requestMethod 走 POST，不再无脑 GET。
          let method = String(args?.method || "").toUpperCase();
          if (!method) {
            method = detail ? (Number(detail.requestMethod) === 1 ? "GET" : "POST") : "POST";
          }
          // ── appCode 一律取账号资料，显式传入优先 ──
          let appCode = String(args?.appCode || "").trim();
          if (!appCode) {
            const info = await client.getUserInfo(signal);
            appCode = String(info?.appCode || "").trim();
          }
          if (!appCode) throw new Error("当前账号资料缺少 appCode，请显式传入。");
          // ── 参数合并：单一 params map，
          // query/body 只是入参习惯，最终都并进同一组；同键 body 覆盖 query。
          // Single merged param map, single-map (no silent slot dropping).
          const params = { ...stringifyParams(args?.query), ...stringifyParams(args?.body) };
          const cli = await sdkFactory({
            appCode: String(appCode),
            uniqueApiId: String(uniqueApiId),
            log,
            ...(signal ? { signal } : {}),
          });
          const raw = method === "GET" ? await cli.get(params, signal) : await cli.post(params, signal);
          const text = typeof raw === "string" ? raw : JSON.stringify(raw, null, 2);
          // ── 结果落盘：失败只 warn；返回全文不截断 ──
          // Persist like the official saveAPIData (warn-only), then return FULL text.
          const saved = getApiDataKeep()
            ? await saveAPIDataImpl({
                outputDir: getOutputDir(),
                apiName: detail?.apiName || uniqueApiId,
                resultText: text,
                log,
              })
            : null;
          return saved ? `${text}\n\n📁 结果已保存: ${saved}` : text;
        } catch (err) {
          failWith("调用 API 失败: ", err);
        }
      },
    },

    // ── 9. 数据下载（M2）/ sealed file download ─────────────────
    {
      name: "dianshu_download",
      description:
        "下载并解密已购数据文件（KMS 取回 keystore 口令 → 解密封装密钥 → " +
        "CDN 下载 → 逐块 AES-GCM 解密落盘）。任务需已支付且有文件。" +
        "首次下载若需上链授权会自动发起并轮询（最长约 10 分钟）。" +
        " Download & decrypt a purchased sealed dataset file. " +
        "Returns the output path for dianshu_data_inspect/analyze.",
      parameters: {
        taskCode: { type: "string", required: true, description: "任务/订单编码（见 dianshu_orders）/ task code" },
        outputDir: { type: "string", description: "可选：本次输出目录，缺省用设置里的 outputDir / optional override" },
      },
      output: stringOutput(),
      async execute(args, exec) {
        await requireLogin(currentToken, "下载失败: ");
        const taskCode = String(args?.taskCode || "").trim();
        if (!taskCode) throw new Error("下载失败: taskCode 不能为空");
        try {
          // 默认落盘目录是 OutputDir/downloads；
          // 显式 outputDir 参数则原样使用。
          const base = getOutputDir();
          const outDir = String(args?.outputDir || "").trim() || path.join(base, "downloads");
          const out = await downloadRunner(
            { client, chain, kms, outputDir: outDir, log, signal: exec?.signal, pollTimeoutMs: getDownloadPollTimeoutMs() },
            taskCode,
          );
          workspace?.record({ taskCode, outPath: out.outPath, size: out.size, blocks: out.blocks });
          const warn = (out.warnings ?? []).length
            ? `\n提示: ${out.warnings.join("；")}`
            : "";
          return `✅ 下载完成: ${out.outPath}\n大小: ${fmtBytes(out.size)}（${out.blocks} 块）${warn}`;
        } catch (err) {
          failWith("下载失败: ", err);
        }
      },
    },

    // ── 10. 数据探查 / local data inspection ────────────────────
    {
      name: "dianshu_data_inspect",
      description:
        "探查本地数据文件（csv/tsv/json/jsonl/txt）：格式识别、行列规模、" +
        "每列类型/空值/去重数/示例值、前若干行预览。path 与 taskCode 二选一。" +
        " Profile a downloaded file locally: columns, stats, preview.",
      parameters: {
        path: { type: "string", description: "本地文件路径（相对输出目录或绝对路径）/ file path" },
        taskCode: { type: "string", description: "或按下载台账的任务编码定位文件 / task code lookup" },
        previewRows: { type: "integer", description: "预览行数，默认 5 / preview rows" },
      },
      output: stringOutput(),
      async execute(args) {
        try {
          const filePath = resolveLocalFile(args, workspace, getOutputDir);
          if (!filePath) return "需要 path 或 taskCode（本插件下载台账内可免路径）。";
          const info = inspectFn(filePath, { previewRows: args?.previewRows ?? 5 });
          const lines = [
            `🔎 ${path.basename(info.path)}  [${info.format}]  ${fmtBytes(info.sizeBytes)}`,
            `行数: ${info.rowCount ?? "-"}${info.delimiter ? ` 分隔符: ${info.delimiter === "\t" ? "TAB" : info.delimiter}` : ""}`,
          ];
          if (info.note) lines.push(`备注: ${info.note}`);
          if (info.columns?.length) {
            lines.push("列: 名称 | 类型 | 空值 | 去重 | 示例");
            for (const c of info.columns.slice(0, 60)) {
              const rng = c.type === "number" && c.min !== undefined ? `（${c.min}~${c.max}）` : "";
              lines.push(`  ${c.name} | ${c.type} | ${c.nulls} | ${c.distinct}${rng} | ${JSON.stringify(c.examples.join(" / "))}`);
            }
            if (info.columns.length > 60) lines.push(`  …共 ${info.columns.length} 列`);
          }
          if (info.preview?.length) {
            lines.push("预览:");
            for (const r of info.preview) lines.push(`  ${r.map((v) => clipText(String(v ?? ""), 40)).join(" | ")}`);
          }
          return lines.join("\n");
        } catch (err) {
          // 本地文件工具不涉及登录态；错误直接带前缀抛。
          throw new Error(`数据探查失败: ${err?.message ?? err}`);
        }
      },
    },

    // ── 11. 数据分析（SQL）/ analyze with SQL ───────────────────
    {
      name: "dianshu_data_analyze",
      description:
        "把本地数据文件装进内存 SQLite 并跑一条只读 SQL（SELECT/WITH）。" +
        "表名取自文件名（去扩展名，非法字符转下划线），列名取自表头；" +
        "所有值按 TEXT 存储，数字比较请用 CAST(col AS REAL)。" +
        "不传 path/taskCodes 时载入输出目录全部数据文件（≤50 个）。" +
        " Load local data files into an in-memory SQLite and run a read-only query.",
      parameters: {
        sql: { type: "string", required: true, description: "只读 SQL / read-only SQL" },
        path: { type: "string", description: "单文件 / one file" },
        taskCodes: { type: "array", items: { type: "string" }, description: "按任务编码取多个文件 / files by task codes" },
        maxRows: { type: "integer", description: "结果行上限，默认 200 / row cap" },
      },
      output: stringOutput(),
      async execute(args) {
        try {
          const files = [];
          const push = (filePath) => {
            if (!filePath) return;
            files.push({ name: sanitizeIdent(path.basename(filePath, path.extname(filePath))), filePath });
          };
          if (args?.path) push(resolveLocalFile(args, workspace, getOutputDir));
          if (Array.isArray(args?.taskCodes)) {
            for (const tc of args.taskCodes) push(workspace?.find(tc)?.outPath);
          }
          if (!files.length) {
            const listing = workspace?.listFiles?.();
            for (const f of (listing?.files ?? []).slice(0, 50)) push(path.join(listing.outputDir, f.name));
            if (!files.length) return "输出目录里没有可分析的数据文件，请先 dianshu_download 或指定 path。";
          }
          const { db, tables } = loadSqlite(files);
          const { rows, truncated } = queryFn(db, String(args.sql), { maxRows: args?.maxRows ?? 200 });
          const head = `📊 装载 ${tables.length} 表: ${tables.map((t) => `${t.name}(${t.rowCount})`).join(", ")}`;
          if (!rows.length) return `${head}\n查询返回 0 行。`;
          const cols = Object.keys(rows[0]);
          const out = [head, cols.join(" | ")];
          for (const r of rows) out.push(cols.map((c) => clipText(String(r[c] ?? ""), 60)).join(" | "));
          if (truncated) out.push(`…截断于 ${rows.length} 行（maxRows）`);
          return out.join("\n");
        } catch (err) {
          throw new Error(`数据分析失败: ${err?.message ?? err}`);
        }
      },
    },

    // ── 12. 工作区管理 / workspace ledger ──────────────────────
    {
      name: "dianshu_workspace",
      description:
        "管理本地下载工作区：list 列输出目录与下载台账；read 预览某文件前 N 行原文；" +
        "forget 删除台账记录（不动磁盘文件）。 " +
        "Inspect/manage the local download workspace.",
      parameters: {
        action: { type: "string", required: true, enum: ["list", "read", "forget"], description: "操作 / action" },
        path: { type: "string", description: "read 时的文件 / file for read" },
        taskCode: { type: "string", description: "forget 指定任务，缺省清全部台账 / task for forget" },
        lines: { type: "integer", description: "read 行数，默认 50 / lines to read" },
      },
      output: stringOutput(),
      async execute(args) {
        const action = String(args?.action || "");
        if (action === "list") {
          const { outputDir, files } = workspace?.listFiles?.() ?? { outputDir: getOutputDir(), files: [] };
          const entries = workspace?.entries?.() ?? [];
          const lines = [`📁 输出目录: ${outputDir}`, `数据文件 ${files.length} 个:`];
          for (const f of files.slice(0, 40)) lines.push(`  ${f.name}  ${fmtBytes(f.sizeBytes)}  ${f.mtime}`);
          if (entries.length) {
            lines.push(`下载台账 ${entries.length} 条:`);
            for (const e of entries.slice(0, 20)) lines.push(`  ${e.taskCode} → ${e.outPath} (${fmtBytes(e.size)}, ${e.at})`);
          }
          return lines.join("\n");
        }
        if (action === "read") {
          const filePath = resolveLocalFile(args, workspace, getOutputDir);
          if (!filePath) return "read 需要 path。";
          const { text, totalLines, sampled } = readFileWindow(filePath, Math.min(Math.max(Number(args?.lines) || 50, 1), 500));
          return `📄 ${filePath}（共 ${totalLines} 行${sampled ? "，采样计数" : ""}，显示前 ${text.split("\n").length} 行）\n${clipText(text, 20000)}`;
        }
        if (action === "forget") {
          const n = workspace?.forget(args?.taskCode) ?? 0;
          return `已从台账移除 ${n} 条（磁盘文件保留）。`;
        }
        return "action 需为 list/read/forget。";
      },
    },

    // ── 13. 配置读写（聊天侧等价设置页卡片）/ config in chat ─────
    {
      name: "dianshu_config",
      description:
        "查看/修改典枢插件的配置项（设置页卡片的聊天等价入口，三行组件，" +
        "get 按组件分组列全部字段）。action=set 需 key+value；" +
        "component 省略时写入所有声明该字段的组件行（如 outputDir 同时属于" +
        "数据市场与安全柜），显式指定则只写该行；value 传 null 表示恢复默认。" +
        "字段含义见 get 的返回。 " +
        "View or change the Dianshu plugin settings (chat parity of the card; three " +
        "component rows. On set, omitting component applies the key to " +
        "every row that declares it, e.g. outputDir lives in marketplace and safebox).",
      parameters: {
        action: { type: "string", required: true, enum: ["get", "set"], description: "操作 / action" },
        component: {
          type: "string",
          enum: ["dianshu", "dianshu-lib", "dianshu-safebox"],
          description: "可选：只写该组件行；省略=写所有含该字段的行 / optional row scope",
        },
        key: { type: "string", description: "set 时必填：字段名（先 get 看清单）/ field name" },
        value: { type: "json", description: "set 时必填：新值；null=恢复默认 / new value; null resets" },
      },
      output: stringOutput(),
      async execute(args) {
        // 未接线（老宿主/测试环境）：明确报错而不是静默。
        // Unwired handler: fail loudly.
        if (typeof handleConfig !== "function") {
          throw new Error("配置能力未接线 / config bridge unavailable");
        }
        const action = String(args?.action || "");
        if (action === "get") {
          const res = await handleConfig({ action: "get" });
          if (!res?.ok) throw new Error(`读取配置失败: ${res?.message ?? "未知错误"}`);
          const lines = [];
          for (const row of res.rows ?? []) {
            lines.push(`【${row.rowId}】${row.entryFound ? "" : "（行未安装/未激活）"}`);
            for (const f of row.fields ?? []) {
              const cur = JSON.stringify(f.current);
              const def = JSON.stringify(f.default);
              lines.push(`  ${f.key} = ${cur}${cur === def ? "" : `（默认 ${def}）`}  — ${f.description || f.label || ""}`);
            }
          }
          lines.push("", "修改：dianshu_config action=set key=<字段> value=<新值>；value=null 恢复默认。");
          return lines.join("\n");
        }
        if (action === "set") {
          // v0.9.7 三行：component 省略时【扇出】到所有声明该 key 的行——
          // outputDir 这类同名跨行字段要一次改齐，符合用户「下载目录」直觉。
          // Omitting component fans the key out to every row declaring it
          // (outputDir spans marketplace + safebox; one edit, both move).
          const component = args?.component ? String(args.component) : null;
          const key = String(args?.key || "");
          if (!key) throw new Error("set 需要 key（可先 action=get 看清单）。");
          if (!Object.prototype.hasOwnProperty.call(args ?? {}, "value") && args?.value === undefined) {
            throw new Error("set 需要 value（恢复默认请显式传 null）。");
          }
          const res = await handleConfig({ action: "set", rowId: component, key, value: args?.value ?? null });
          if (!res?.ok) throw new Error(`写入配置失败: ${res?.message ?? "未知错误"}`);
          const done = (res.results ?? []).map((r) => `${r.rowId} = ${JSON.stringify(r.value)}`).join("；");
          return `✅ ${res.key} 已更新：${done || "（无行命中）"}（volatile 字段就地生效，无需重启）。`;
        }
        return "action 需为 get/set。";
      },
    },

    // ── 发布数据 / publish a dataset ───────────────────────────
    {
      name: "dianshu_publish_data",
      description:
        "发布数据【第一步 · 只出草案，绝不会真正发布】：体检参数并生成一份发布草案，" +
        "内容包括名称/价格/说明/标签/封面/文件数与大小/封装后大小估算/交付方式" +
        "（公开或安全可控）/审计模式/评估算法/分佣，外加一个 6 位确认码。" +
        "这一步只读：不加密、不上传、不建数据集、不上链。" +
        "用户看完草案并明确同意后，必须再调用 dianshu_publish_confirm（带 draftId 与确认码）" +
        "才会真正发布——发布不可撤销，所以中间必须有人审。" +
        " 需要生成数据描述文章时，先按 dianshu-dataset-article 技能写好文章，" +
        "再把正文传给 description（descFormat=markdown）。" +
        " Generate a publish DRAFT only (read-only preflight): no sealing, no upload, " +
        "no dataset, no on-chain. The user must approve it, then call " +
        "dianshu_publish_confirm with the draft id and confirmation code. " +
        "For a description article, use the dianshu-dataset-article skill first.",
      parameters: {
        source: {
          type: "string",
          required: true,
          description: "要发布的数据：本地文件或目录的绝对路径（目录会先打成 zip）。",
        },
        name: {
          type: "string",
          required: true,
          description: "数据集展示名称（市场里看到的标题）。",
        },
        price: {
          type: "number",
          required: true,
          description: "售价，单位：元，最低 0.1。",
        },
        pattern: {
          type: "string",
          description:
            "数据集文件类型（=文件后缀，如 zip / csv / txt），不填则按源文件后缀自动推断（目录发布视为 zip）。" +
            "后端用它匹配评估算法；一般不用手填。",
        },
        description: {
          type: "string",
          description: "数据说明（富文本 HTML 或 Markdown，按 descFormat 解释）。",
        },
        tag: {
          type: "string",
          description:
            "标签，多个用逗号或分号分隔（如「微博,社交媒体,用户行为分析」）。插件会自动转成平台要求的分号格式；请一次给全 3~8 个能覆盖主题、领域、数据形态的词。",
        },
        cover: {
          type: "string",
          description: "封面（单张）：本地图片路径（自动上传到站点取 URL）或现成的 https 图片地址。",
        },
        covers: {
          type: "array",
          items: { type: "string" },
          description: "封面（多张，优先于 cover）：每项是本地图片路径或 https 地址，顺序即展示顺序。",
        },
        controllable: {
          type: "boolean",
          description:
            "安全可控交付（SL_SECURED）：发布后自动准备/复用典枢安全域并绑定到数据集。" +
            "需要配置 domainBackendUrl / dsboxManagerUrl / kmsUrl；默认 false（公开交付 SL_PERMISSIVE）。",
        },
        securityLevel: {
          type: "string",
          description:
            "安全等级枚举：SL_PERMISSIVE（公开）/ SL_SECURED 或 SL_ADJUSTING（=可控）。" +
            "传 SL_SECURED 等价于 controllable=true。",
        },
        auditType: {
          type: "number",
          description:
            "审计类型：0=平台托管算法审计（默认），1=自有服务器审计（需同时给 serverUrl/serverPublicKey）。",
        },
        serverUrl: {
          type: "string",
          description: "自有审计服务器地址（auditType=1 时必填）。",
        },
        serverPublicKey: {
          type: "string",
          description: "自有审计服务器公钥（128 位 hex，auditType=1 时必填，也用作 PKEY）。",
        },
        algorithmId: {
          type: "number",
          description: "指定评估算法 id（默认取该文件类型下第一个真实评估算法，平台占位条目会被忽略）。",
        },
        estimateAlgorithmIds: {
          type: "array",
          items: { type: "number" },
          description: "要附带的评估算法 id 列表（默认只用主评估算法）。",
        },
        rcrFromSeller: {
          type: "number",
          description: "卖方佣金比例（0 表示不额外分佣）。",
        },
        datasetChargeRatio: {
          type: "number",
          description: "数据集分佣比例（站点表单里的同名字段，不传则不下发）。",
        },
        descFormat: {
          type: "string",
          enum: ["html", "markdown"],
          description: "说明的格式：html（默认）或 markdown。站点按这个字段渲染。",
        },
        descriptionTxt: {
          type: "string",
          description: "纯文本说明（给搜索/列表用的摘要，可选）。",
        },
      },
      output: stringOutput(),
      async execute(args, exec) {
        const prefix = "生成发布草案失败: ";
        try {
          await requireLogin(currentToken, prefix);
          // 宿主给的取消信号（老宿主可能没有，取到 undefined 就去掉超时保护）
          const signal = exec?.signal;
          const draft = await prepareRunner(
            {
              client,
              kms,
              chain,
              log,
              getApiBase,
              getDosBase,
              getDomainBackendUrl,
              getDsboxManagerUrl,
              getKmsUrl,
              getOutputDir,
              signal,
            },
            args ?? {},
          );
          return formatDraft(draft);
        } catch (err) {
          failWith(prefix, err);
        }
      },
    },

    // ── 确认发布（第二步）/ confirm a publish draft ────────────
    {
      name: "dianshu_publish_confirm",
      description:
        "发布数据【第二步 · 真正执行】：凭草案 id 与 6 位确认码执行发布" +
        "（加密封装 → 上传 .sealed 与 .meta.json → 建数据集 → 绑定安全域 → 上链 → 等完成）。" +
        "⚠️ 只在用户看过草案、明确说「确认发布 / 就按这个发」之后调用；" +
        "confirmCode 必须原样用草案里给出的那 6 位，不要自己编。" +
        "草案 30 分钟内有效且只能执行一次；源数据在出草案后被改动会被拒绝。" +
        " Execute a previously generated publish draft: seal → upload → create dataset → " +
        "bind domain → on-chain. Call ONLY after the user explicitly approves the draft.",
      parameters: {
        draftId: {
          type: "string",
          required: true,
          description: "草案 id（dianshu_publish_data 返回的那串 32 位 hex）。",
        },
        confirmCode: {
          type: "string",
          required: true,
          description: "草案里给出的 6 位确认码（大小写不敏感）。",
        },
      },
      output: stringOutput(),
      async execute(args, exec) {
        const prefix = "确认发布失败: ";
        try {
          await requireLogin(currentToken, prefix);
          const signal = exec?.signal;
          const result = await confirmRunner(
            {
              client,
              kms,
              chain,
              log,
              getApiBase,
              getDosBase,
              getDomainBackendUrl,
              getDsboxManagerUrl,
              getKmsUrl,
              getOutputDir,
              signal,
            },
            {
              draftId: String(args?.draftId ?? "").trim(),
              confirmCode: String(args?.confirmCode ?? "").trim(),
            },
          );
          return [
            `✅ 发布完成：#${result.datasetId}`,
            `名称：${result.datasetName}`,
            `编码：${result.datasetCode}`,
            `大小：${fmtBytes(result.datasetActualSize)}（封装后 ${fmtBytes(result.datasetSize)}）`,
            `安全等级：${result.securityLevel}${result.domain ? `（安全域 ${result.domain.domainCode}${result.domain.isNewlyCreated ? "，新建" : "，复用"}）` : ""}`,
            `封装文件：${result.sealedFileUri}`,
            `元信息：${result.metaFileUri}`,
            `数据哈希：${result.dataHash}`,
            `上链：publishStatus=${result.transaction?.publishStatus}${result.transaction?.txHash ? ` tx=${result.transaction.txHash}` : ""}`,
            `页面：${result.url}`,
          ].join("\n");
        } catch (err) {
          failWith(prefix, err);
        }
      },
    },
    {
      // v0.11.2-dianshu_dataset_edit 第一步：编辑草案（只读体检，绝不提交）
      name: "dianshu_dataset_edit",
      description:
        "编辑已发布数据集的元数据【第一步 · 只出草案，绝不真正提交】：" +
        "取线上详情做基线，输出「哪个字段从什么改成什么」的差异清单与 6 位确认码。" +
        "这一步只读：不上传、不提交。用户看完草案并明确同意后，必须再调用 " +
        "dianshu_dataset_edit_confirm（带 draftId 与确认码）才会真正提交编辑。" +
        "⚠️ 提交后数据集状态变「待审核」，需再过一轮平台审核（实测确认）。" +
        "边界：数据文件与文件后缀 pattern 不可改（换文件请重新发布）；" +
        "审核方式等高级选项不可改；缺省字段原样保留。" +
        "Edit a published dataset's metadata — STEP 1, draft only (read-only): " +
        "returns a field-by-field diff and a 6-char confirm code. Submitting puts " +
        "the dataset back into review (status becomes pending). Call " +
        "dianshu_dataset_edit_confirm only after the user approves the draft.",
      parameters: {
        datasetId: {
          type: "integer",
          required: true,
          description: "要编辑的数据集 ID（dianshu_search scope=mine 结果里的 ID）/ dataset id to edit",
        },
        datasetName: { type: "string", description: "新名称，不传=不改 / new display name" },
        price: { type: "number", description: "新售价（元），最低 0.1，不传=不改 / new price in CNY, min 0.1" },
        tag: { type: "string", description: "新标签，逗号/分号分隔，整体替换，不传=不改 / replacement tags" },
        description: { type: "string", description: "新说明正文（按 descFormat 解释），不传=不改 / new description body" },
        descFormat: { type: "string", enum: ["html", "markdown"], description: "说明格式；不传时：改了正文按正文形态自动判定，否则沿用线上值 / description format" },
        imageUrls: {
          type: "array",
          items: { type: "string" },
          description: "封面整体替换：http(s) 图片地址或本地图片路径（本地文件在确认时上传图床），不传=不改封面 / replacement covers (URLs or local paths)" },
        rcrFromSeller: { type: "number", description: "卖方佣金比例 0~90，不传=沿用线上值 / seller commission ratio" },
      },
      output: stringOutput(),
      async execute(args, exec) {
        const prefix = "生成编辑草案失败: ";
        await requireLogin(currentToken, prefix);
        try {
          const draft = await editPrepareRunner(
            {
              client,
              log,
              getApiBase,
              getOutputDir,
              signal: exec?.signal,
            },
            args ?? {},
          );
          return formatEditDraft(draft);
        } catch (err) {
          failWith(prefix, err);
        }
      },
    },
    {
      // v0.11.2-dianshu_dataset_edit 第二步：凭草案真正提交编辑
      name: "dianshu_dataset_edit_confirm",
      description:
        "提交编辑【第二步 · 真正执行】：凭草案 id 与 6 位确认码把元数据改动提交给平台" +
        "（本地封面会先上传图床，再走保存接口）。" +
        "⚠️ 只在用户看过草案、明确说「确认提交编辑」之后调用；confirmCode 必须原样用草案里给出的那 6 位，不要自己编。" +
        "草案 30 分钟内有效且只能执行一次；生成草案后字段又被改动不会自动感知——提交后状态变「待审核」。" +
        "Execute a previously generated edit draft. Call ONLY after the user explicitly approves the draft.",
      parameters: {
        draftId: { type: "string", required: true, description: "草案 id（dianshu_dataset_edit 返回的那串 32 位 hex）。" },
        confirmCode: { type: "string", required: true, description: "草案里给出的 6 位确认码（大小写不敏感）。" },
      },
      output: stringOutput(),
      async execute(args, exec) {
        const prefix = "确认提交编辑失败: ";
        await requireLogin(currentToken, prefix);
        try {
          const result = await editConfirmRunner(
            {
              client,
              log,
              getApiBase,
              getOutputDir,
              signal: exec?.signal,
            },
            args ?? {},
          );
          return [
            `✅ 编辑已提交：数据集 ${result.datasetId}`,
            result.datasetCode ? `编码：${result.datasetCode}` : "",
            `状态：已变为「待审核」，审核通过后按新信息上架。`,
            result.reChainFlag ? "（服务端已触发重新上链）" : "",
          ].filter(Boolean).join("\n");
        } catch (err) {
          failWith(prefix, err);
        }
      },
    },
  ];
}

// ---------- 新工具共用小件 / shared helpers for the new tools ----------

/**
 * 把编辑草案渲染成人可读的差异清单（用户审的就是这段文字）。
 * v0.11.2-dianshu_dataset_edit
 * @param {object} draft prepareEditDataset 的返回值
 * @returns {string}
 */
export function formatEditDraft(draft) {
  const s = draft?.summary ?? {};
  const lines = [];
  lines.push(`编辑草案（数据集 #${s.datasetId ?? "—"}）`);
  lines.push(`名称：${s.datasetName ?? "—"}`);
  lines.push(`当前状态：${s.statusLabel ?? "—"}　文件类型：${s.pattern ?? "—"}`);
  lines.push("");
  lines.push("改动内容：");
  const changes = Array.isArray(s.changes) ? s.changes : [];
  if (!changes.length) lines.push("  （无字段变化——这不应该发生，请重新生成草案）");
  for (const c of changes) {
    lines.push(`  · ${c.label ?? c.field}：${c.from ?? "—"} → ${c.to ?? "—"}`);
  }
  lines.push("");
  lines.push("⚠️ 提交后状态变「待审核」，需再过一轮平台审核；数据文件与文件后缀不可改。");
  lines.push("确认无误后，调用 dianshu_dataset_edit_confirm：");
  lines.push(`  draftId: ${draft?.draftId}`);
  lines.push(`  confirmCode: ${draft?.confirmCode}`);
  return lines.join("\n");
}

/**
 * 把发布草案渲染成人可读的清单（用户审的就是这段文字）。
 *
 * 只做展示，不做任何网络/文件操作；字段缺失时给「—」占位，避免出现 undefined。
 *
 * @param {object} draft preparePublish 的返回值
 * @returns {string}
 */
export function formatDraft(draft) {
  const s = draft?.summary ?? {};
  const lines = [];
  lines.push("📝 发布草案（尚未发布，等你确认）");
  lines.push(`名称：${s.name || "—"}`);
  lines.push(`价格：¥${s.price ?? "—"}`);
  lines.push(`文件类型：${s.pattern || "—"}`);
  if (s.env?.api || s.env?.dos) {
    // 先确认「发到哪儿」，再看「发什么」——测试/生产切错是最贵的失误
    lines.push(`环境：${s.env?.api || "（未配置）"} / DOS ${s.env?.dos || "（未配置）"}`);
  }
  const desc = String(s.description ?? "");
  lines.push(`说明：${desc ? `${desc.slice(0, 120)}${desc.length > 120 ? "…" : ""}（${desc.length} 字，${s.descFormat === "markdown" ? "Markdown" : "HTML"}）` : "（无）"}`);
  if (s.descriptionTxt) lines.push(`纯文本说明：${String(s.descriptionTxt).slice(0, 100)}`);
  lines.push(`标签：${s.tag || "（无）"}`);
  const coverText = (s.covers ?? []).length
    ? (s.covers ?? [])
        .map((c) =>
          c.kind === "url" ? c.value : `${c.value}（本地 ${fmtBytes(c.bytes ?? 0)}，确认时会上传到站点图床）`,
        )
        .join("；")
    : "（无）";
  lines.push(`封面：${coverText}`);
  lines.push(
    `源：${s.source}（${s.sourceType === "directory" ? "目录" : "单文件"}，${s.fileCount ?? "?"} 个文件，${fmtBytes(s.plainBytes ?? 0)}）`,
  );
  lines.push(`封装后大小（估算）：${fmtBytes(s.sealedBytesEstimate ?? 0)}`);
  lines.push(
    `交付方式：${s.controllable ? "安全可控（SL_SECURED）" : "公开（SL_PERMISSIVE）"}` +
      (s.controllable
        ? s.domain?.isNewlyCreated
          ? "；当前账号没有「典枢安全域」，确认后会新建一个并绑定"
          : `；复用安全域 ${s.domain?.domainCode ?? ""}`
        : ""),
  );
  lines.push(
    `审计：${s.auditMode}` +
      (s.auditType === 1 ? `（服务器 ${s.serverUrl}，公钥 ${s.serverPublicKey}）` : `（PKEY ${s.pkey}，来自${s.pkeySource || "配置"}）`),
  );
  lines.push(
    `评估算法：${s.algorithm?.name ? `#${s.algorithm.id} ${s.algorithm.name}` : `#${s.algorithm?.id ?? "—"}`}（hash ${String(s.algorithm?.hash ?? "").slice(0, 12)}…）`,
  );
  lines.push(
    `分佣：卖家 ${s.rcrFromSeller ?? 0}%` + (s.datasetChargeRatio === null ? "" : `，数据集分佣 ${s.datasetChargeRatio}%`),
  );
  lines.push("──────────────");
  lines.push(`确认码：${draft.confirmCode}（${Math.round((draft.expiresAt - Date.now()) / 60000)} 分钟内有效，只能用一次）`);
  lines.push(`草案 id：${draft.draftId}`);
  lines.push("");
  lines.push("以上步骤**没有**上传、建集、上链。请把这份草案交给用户确认；用户明确同意后，");
  lines.push("调用 dianshu_publish_confirm（draftId + confirmCode）才会真正发布，且发布不可撤销。");
  return lines.join("\n");
}

/**
 * 把 {k:v} 参数值统一成字符串（API 网关侧全按字符串收）。
 * 参数值统一字符串化：对象/数组走 JSON；
 * JS 侧对像/数组改走 JSON.stringify（网关按 JSON 解析的语义更正确），
 * 其余标量 String()，null/undefined → ""。
 * Flatten param values to strings; objects/arrays are JSON-encoded.
 */
function stringifyParams(obj) {
  const out = {};
  for (const [k, v] of Object.entries(obj ?? {})) {
    if (v === null || v === undefined) out[k] = "";
    else if (typeof v === "object") out[k] = JSON.stringify(v);
    else out[k] = String(v);
  }
  return out;
}

/** 超长文本截断 / clip long text */
function clipText(s, max) {
  return s.length <= max ? s : `${s.slice(0, max)}\n…（截断，共 ${s.length} 字符）`;
}

/**
 * 解析本地文件参数：显式 path 优先（相对名落 outputDir），
 * 其次 taskCode 查下载台账。
 * Resolve path/taskCode args to an absolute file path, or null.
 */
function resolveLocalFile(args, workspace, getOutputDir) {
  if (args?.path) {
    const p = String(args.path);
    return path.isAbsolute(p) ? p : path.join(getOutputDir(), p);
  }
  if (args?.taskCode && workspace) {
    const hit = workspace.find(args.taskCode);
    if (hit) return hit.outPath;
  }
  return null;
}
