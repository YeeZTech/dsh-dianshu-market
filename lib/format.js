/**
 * 典枢工具输出格式化（Node 版）
 * Text formatters for Dianshu tool output (Node port).
 *
 * 文案格式与站点官方客户端逐字符一致，模型侧观感跨端保持不变。
 * Output strings are character-identical to the official client so the
 * model-facing experience does not change between backends.
 *
 * 一处刻意修正 / One intentional fix:
 * - 截断按「字符」（Array.from 以码点计）而非字节，避免中文被切坏。
 *   Truncation counts code points, not bytes, so CJK never splits.
 */
import { sitePage } from "./env.js";
import { datasetStatusLabel } from "./dataset-status.js";

// ── 基础小件 / Primitives ───────────────────────────────────────

/**
 * 字符串截断（按 Unicode 码点），空值显示为 "-"。
 * Truncate by code points; empty/absent renders as "-".
 * @param {string|null|undefined} s 原字符串 / input
 * @param {number} max 保留码点数 / code points to keep
 * @returns {string}
 */
export function ptrToStr(s, max) {
  if (s === null || s === undefined || s === "") return "-";
  const chars = Array.from(s);
  if (chars.length <= max) return s;
  return chars.slice(0, max).join("") + "...";
}

/**
 * 数据集/详情页 URL（pattern==="api" 是 API 产品，其余是数据集）。
 * Detail-page URL: pattern "api" routes to the API product page.
 * @param {number|string} id
 * @param {string} pattern
 * @returns {string}
 */
export function datasetPageURL(id, pattern) {
  return pattern === "api"
    ? sitePage(`/dataAPIDetail/${id}`)
    : sitePage(`/dataDetail/${id}`);
}

/**
 * 请求方法编码 → 字符串（1=GET，其余一律 POST）。
 * Request-method code → string (1=GET, everything else POST).
 * @param {number} m
 * @returns {"GET"|"POST"}
 */
export function methodName(m) {
  return m === 1 ? "GET" : "POST";
}

/**
 * 毫秒时间戳 → 本地时间 "YYYY-MM-DD HH:mm:ss"。
 * Millis → local "YYYY-MM-DD HH:mm:ss" (time.UnixMilli().Format).
 * @param {number} ms
 * @returns {string}
 */
export function formatTimeMs(ms) {
  // null/undefined → "-"；0 保留 epoch，
  // epoch 0 也照常格式化输出（回归向量优先）。
  // null/undefined → "-" (nil-pointer equivalent); 0 keeps the epoch rendering.
  if (ms === null || ms === undefined) return "-";
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return String(ms);
  const pad = (n) => String(n).padStart(2, "0");
  return (
    `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ` +
    `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
  );
}

// ── 订单 / 下载 ──────────────────────────────────────────────────

/**
 * 订单列表 → 文本。
 * Tasks → orders text block.
 * @param {object[]} tasks  TaskItem[]（JSON 原样）/ raw TaskItem list
 * @returns {string}
 */
export function formatOrderList(tasks) {
  if (!tasks || tasks.length === 0) return "暂无订单数据";
  const blocks = tasks.map((task, i) => {
    // 支付状态映射：1=已支付 4=已退款 其他=未支付。
    // Pay-status mapping fixed mapping: 1 paid, 4 refunded, else unpaid.
    const payStatus = task.payStatus === 1 ? "已支付" : task.payStatus === 4 ? "已退款" : "未支付";
    return (
      `【订单 ${i + 1}】\n` +
      `任务编码: ${task.taskCode}\n` +
      `任务ID: ${task.id}\n` +
      `数据集ID: ${task.datasetId}\n` +
      `数据集: ${task.datasetName}\n` +
      `支付状态: ${payStatus}\n` +
      `创建时间: ${task.createTimeSql}\n`
    );
  });
  return blocks.join("\n");
}

/**
 * 过滤出「可下载」任务（fileUrl 非空 或 pattern 非空 或 downloadList 非空）。
 * Keep downloadable tasks only (fileUrl / pattern / downloadList any set).
 * @param {object[]} tasks
 * @returns {object[]}
 */
export function filterDownloadable(tasks) {
  return (tasks ?? []).filter(
    (t) => t.fileUrl || t.pattern || Object.keys(t.downloadList ?? {}).length > 0,
  );
}

/**
 * 可下载任务 → 文本。
 * Downloadable tasks → text block.
 * @param {object[]} tasks
 * @returns {string}
 */
export function formatDownloadList(tasks) {
  const downloads = filterDownloadable(tasks);
  if (downloads.length === 0) return "暂无已购买的可下载数据产品";
  const blocks = downloads.map((task, i) =>
    `【下载 ${i + 1}】\n` +
    `数据集: ${task.datasetName}\n` +
    `数据集 ID: ${task.datasetId}\n` +
    `任务编码: ${task.taskCode}\n` +
    `文件类型: ${task.pattern}\n` +
    `文件标识: ${task.fileUrl}\n`,
  );
  return blocks.join("\n");
}

// ── 已购 API ─────────────────────────────────────────────────────

/**
 * 已购 API 列表 → 文本。
 * Purchased API list → text ("usage" carries used/total from the server).
 * @param {{data:object[]}|null} result
 * @returns {string}
 */
export function formatAPIList(result) {
  if (!result || !result.data || result.data.length === 0) return "暂无已购买的 API 产品";
  const blocks = result.data.map(
    (item, i) =>
      `【API ${i + 1}】\n` +
      `名称: ${item.apiName}\n` +
      `API ID: ${item.apiId}\n` +
      `已用/总数: ${item.usage}\n`,
  );
  return blocks.join("\n");
}

/**
 * API 详情 → 文本。
 * API detail → text. Headers render without example; params include it —
 * exactly like the site client.
 * @param {object|null} detail  APIDetail
 * @returns {string}
 */
export function formatApiDetail(detail) {
  if (!detail) return "";
  let out =
    `📋 API 详情\n\n` +
    `名称: ${detail.apiName}\n` +
    `描述: ${detail.descriptionTxt}\n` +
    `方法: ${methodName(detail.requestMethod)}\n`;
  if ((detail.requestHeaders ?? []).length > 0) {
    out += "\n📋 请求头:\n";
    for (const h of detail.requestHeaders) {
      out += `  • ${h.paramName} (${h.typeName}): ${h.description}\n`;
    }
  }
  if ((detail.queryParams ?? []).length > 0) {
    out += "\n📝 Query参数:\n";
    for (const p of detail.queryParams) {
      out += `  • ${p.paramName} (${p.typeName}): ${p.description} [示例: ${p.exampleValue}]\n`;
    }
  }
  if ((detail.bodyParams ?? []).length > 0) {
    out += "\n📝 Body参数:\n";
    for (const p of detail.bodyParams) {
      out += `  • ${p.paramName} (${p.typeName}): ${p.description} [示例: ${p.exampleValue}]\n`;
    }
  }
  return out;
}

// ── 数据集：详情 / 搜索 / 我的 / 推荐 ────────────────────────────

/**
 * 数据集详情 → 文本。
 * Dataset detail → text (price rendered with 4 decimals, as the site client).
 * @param {object|null} detail
 * @returns {string}
 */
export function formatDatasetDetail(detail) {
  if (!detail) return "暂无数据集详情";
  return (
    `📦 ${detail.datasetName}\n` +
    `卖家: ${detail.createCompanyName}\n` +
    `价格: ${detail.price.toFixed(4)}\n` +
    `格式: ${detail.pattern}\n` +
    `大小: ${detail.datasetSize}\n` +
    `描述: ${detail.description}\n` +
    `\n📋 ${datasetPageURL(detail.id, detail.pattern)}`
  );
}

/**
 * 搜索结果 → 文本。
 * Search results → text; renders at most 10 rows, then a paging hint.
 * @param {{data:object[],page:object}} result
 * @returns {string}
 */
export function formatDatasetSearch(result) {
  if (!result || !result.data || result.data.length === 0) return "未找到匹配的数据集";
  const page = result.page ?? {};
  let out = `🔍 搜索结果（第 ${page.pageNo ?? 1}/${page.totalPage ?? "?"} 页，共 ${page.count ?? result.data.length} 条）\n\n`;
  result.data.forEach((ds, i) => {
    if (i >= 10) {
      // 超限时只在末尾追加一行提示（forEach 每轮都会加，
      // 故这里改为仅第一条超限时加）。
      // the loop breaks at 10; we guard so the hint appears once.
      if (i === 10) out += "...更多结果请翻页\n";
      return;
    }
    out +=
      `【${i + 1}】${ds.datasetName}\n` +
      `卖家: ${ds.createCompanyName} | 价格: ${ds.price.toFixed(4)} | 格式: ${ds.pattern}\n` +
      `描述: ${ptrToStr(ds.description, 100)}\n` +
      `📋 ${datasetPageURL(ds.id, ds.pattern)}\n\n`;
  });
  return out;
}

/**
 * 首页推荐 → 文本。
 * Homepage recommendations → text; at most 3 items per block.
 * @param {{data:object[]}|object} result  queryRecommend 子信封 / inner envelope
 * @returns {string}
 */
export function formatHomepageRecommend(result) {
  const blocks = result?.data ?? [];
  if (!Array.isArray(blocks) || blocks.length === 0) return "暂无推荐数据";
  let out = "📢 典枢首页推荐\n\n";
  for (const block of blocks) {
    out += `【${block.name}】\n`;
    (block.details ?? []).forEach((item, i) => {
      if (i >= 3) return; // guarded; forEach guarded — cap at 3 per block
      out += `  • ${ptrToStr(item.datasetName, 20)} (ID: ${item.datasetId}, ${ptrToStr(item.pattern, 10)})\n`;
    });
    out += "\n";
  }
  return out;
}

/**
 * 我的数据集 → 文本。
 * My published datasets → text.
 * @param {{data:object[],page:object}} result
 * @returns {string}
 */
export function formatMyDatasetList(result) {
  if (!result || !result.data || result.data.length === 0) return "暂无发布的数据集";
  const page = result.page ?? {};
  let out = `📂 我的数据集（第 ${page.pageNo ?? 1}/${page.totalPage ?? "?"} 页，共 ${page.count ?? result.data.length} 条）\n\n`;
  result.data.forEach((ds, i) => {
    // 价格可能是字符串（站点返回 "0.1"），Number() 兜一层，避免 toFixed 崩
    const price = Number(ds.price);
    const priceText = Number.isFinite(price) ? price.toFixed(4) : String(ds.price ?? "-");
    out += `【${i + 1}】${ds.datasetName}\n`;
    out += `ID: ${ds.id} | 价格: ${priceText} | 状态: ${datasetStatusLabel(ds.datasetStatus)}\n`;
    // 下架原因只在已下架时有意义；审核意见只在被拒时有意义
    if (ds.delistReason) out += `下架原因: ${ds.delistReason}\n`;
    if (ds.auditReason && Number(ds.datasetStatus) === 4) out += `审核意见: ${ds.auditReason}\n`;
    out += "\n";
  });
  return out;
}

// ── 账户 / 钱包 ──────────────────────────────────────────────────

/**
 * 用户资料 → 文本。
 * User profile → text.
 * @param {object} u  UserInfo
 * @returns {string}
 */
export function formatProfile(u) {
  return (
    `👤 我的资料\n` +
    `昵称: ${u.userName ?? "-"}\n` +
    `典枢号: ${u.dsUserNo ?? "-"}\n` +
    `AppCode: ${u.appCode ?? "-"}\n` +
    `手机号: ${u.mobile ?? "-"}`
  );
}

/**
 * 钱包余额 → 文本。
 * Wallet balance → text (2 decimals, as the site client).
 * @param {object|null} b  {available,frozen,withDrawable}
 * @returns {string}
 */
export function formatWallet(b) {
  if (!b) return "暂无钱包数据";
  return (
    `💰 我的钱包\n` +
    `可用余额: ${Number(b.available ?? 0).toFixed(2)}\n` +
    `冻结金额: ${Number(b.frozen ?? 0).toFixed(2)}\n` +
    `可提现金额: ${Number(b.withDrawable ?? 0).toFixed(2)}`
  );
}

/**
 * 交易明细 → 文本。
 * Wallet transactions → text (header line + one row per item, as the site client).
 * @param {{data:object[],page:object}} result
 * @returns {string}
 */
export function formatTransactions(result) {
  if (!result || !result.data || result.data.length === 0) return "暂无交易明细";
  const page = result.page ?? {};
  let out = `🧾 交易明细（第 ${page.pageNo ?? 1}/${page.totalPage ?? "?"} 页，共 ${page.count ?? result.data.length} 条）\n\n`;
  result.data.forEach((item, i) => {
    out +=
      `【${i + 1}】${item.type} | ${item.status} | ${Number(item.amount1 ?? 0).toFixed(2)} | ${item.datasetName} | ${formatTimeMs(item.time)}\n`;
  });
  return out;
}
