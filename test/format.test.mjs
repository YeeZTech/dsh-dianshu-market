/**
 * lib/format.js 单元测试——断言与官方客户端输出逐字对齐。
 * Format tests — assert byte-parity with the official client outputs.
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import {
  datasetPageURL,
  filterDownloadable,
  formatAPIList,
  formatApiDetail,
  formatDatasetDetail,
  formatDatasetSearch,
  formatDownloadList,
  formatHomepageRecommend,
  formatMyDatasetList,
  formatOrderList,
  formatProfile,
  formatTimeMs,
  formatTransactions,
  formatWallet,
  methodName,
  ptrToStr,
} from "../lib/format.js";

test("ptrToStr：空值→'-'，超长截断加省略号", () => {
  assert.equal(ptrToStr(undefined, 10), "-");
  assert.equal(ptrToStr("", 10), "-");
  assert.equal(ptrToStr("短", 10), "短");
  assert.equal(ptrToStr("abcdefghij", 4), "abcd...");
});

test("datasetPageURL：api 型走 dataAPIDetail，其余 dataDetail", () => {
  assert.equal(datasetPageURL(5, "api"), "https://dianshudata.com/dataAPIDetail/5");
  assert.equal(datasetPageURL(5, "file"), "https://dianshudata.com/dataDetail/5");
  assert.equal(datasetPageURL(5, ""), "https://dianshudata.com/dataDetail/5");
});

test("methodName：1→GET，其余→POST", () => {
  assert.equal(methodName(1), "GET");
  assert.equal(methodName(0), "POST");
  assert.equal(methodName(undefined), "POST");
});

test("formatTimeMs：毫秒→本地时间；nil→'-'；0 保 epoch 回归", () => {
  const s = formatTimeMs(new Date(2026, 0, 2, 3, 4, 5).getTime());
  assert.equal(s, "2026-01-02 03:04:05");
  assert.equal(formatTimeMs(undefined), "-");
  // 0 → epoch：断言日期时间形状即可（具体时刻随本机时区，不做死值）。
  // 0 renders the local epoch instant — shape only, TZ-independent.
  assert.match(formatTimeMs(0), /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
});

test("formatOrderList：块头 + 六行字段，空列表兜底文案", () => {
  const out = formatOrderList([{
    taskCode: "T1", id: 9, datasetId: 3, datasetName: "CT集",
    payStatus: 1, createTimeSql: "2026-01-02 03:04:05", // 直接渲染该字符串字段
  }]);
  assert.match(out, /【订单 1】/);
  assert.match(out, /任务编码: T1/);
  assert.match(out, /支付状态: 已支付/);
  assert.match(out, /创建时间: 2026-01-02 03:04:05/);
  assert.equal(formatOrderList([]), "暂无订单数据");
});

test("formatDownloadList：只保留可下载项（fileUrl/pattern/downloadList 任一）", () => {
  const tasks = [
    { datasetName: "有文件", fileUrl: "https://d.x/a", taskCode: "T1" },
    { datasetName: "无文件", taskCode: "T2" },
    { datasetName: "API型", pattern: "api" },
  ];
  assert.equal(filterDownloadable(tasks).length, 2);
  const out = formatDownloadList(tasks);
  assert.match(out, /有文件/);
  assert.doesNotMatch(out, /无文件/);
  assert.equal(formatDownloadList([{ datasetName: "无" }]), "暂无已购买的可下载数据产品");
});

test("formatTransactions：表头计数 + 行格式 + 金额两位（字段按官方响应结构）", () => {
  // 字段顺序: type/status/amount1/datasetName/time（毫秒）；
  // page 信封字段是 pageNo/totalPage/count。
  const out = formatTransactions({
    data: [{ type: "消费", status: "成功", amount1: 12.5, datasetName: "X", time: new Date(2026, 0, 2, 3, 4, 5).getTime() }],
    page: { pageNo: 1, totalPage: 3, count: 25 },
  });
  assert.match(out, /🧾 交易明细（第 1\/3 页，共 25 条）/);
  assert.match(out, /【1】消费 \| 成功 \| 12\.50 \| X \| 2026-01-02 03:04:05/);
  assert.equal(formatTransactions({ data: [], page: {} }), "暂无交易明细");
});

test("formatProfile / formatWallet 组合输出", () => {
  const p = formatProfile({ userName: "大鱼", dsUserNo: "D001", appCode: "A1", mobile: "138" });
  assert.match(p, /👤 我的资料/);
  assert.match(p, /昵称: 大鱼/);
  const w = formatWallet({ available: 10.006, frozen: 0, withDrawable: 5 });
  assert.match(w, /💰 我的钱包/);
  assert.match(w, /可用余额: 10\.01/); // 两位四舍五入
  assert.equal(formatWallet(null), "暂无钱包数据");
});

test("formatDatasetSearch：最多展示 10 条 + 翻页提示 + URL 行", () => {
  const many = Array.from({ length: 12 }, (_, i) => ({
    id: i + 1, name: `N${i}`, sellerName: "S", price: 1.5, pattern: "file", description: "x".repeat(120),
  }));
  const out = formatDatasetSearch({ data: many, page: { pageNo: 1, totalPage: 2 } });
  assert.match(out, /🔍 搜索结果（第 1\/2 页，共 12 条）/);
  assert.ok(out.includes("【10】"));
  assert.ok(!out.includes("【11】"), "第 11 条不应渲染");
  assert.match(out, /更多结果请翻页/);
  assert.match(out, /📋 https:\/\/dianshudata\.com\/dataDetail\/1/);
  assert.equal(formatDatasetSearch({ data: [], page: {} }), "未找到匹配的数据集");
});

test("formatHomepageRecommend：分组块 + 每条最多 3 + 名称截断 20", () => {
  const rec = {
    resultCode: 100,
    data: [{
      name: "热门",
      details: Array.from({ length: 4 }, (_, i) => ({ datasetName: `数据集名字超级超级长的第${i}个条目测试截断`, datasetId: i, pattern: "file" })),
    }],
  };
  const out = formatHomepageRecommend(rec);
  assert.match(out, /📢 典枢首页推荐/);
  assert.match(out, /【热门】/);
  assert.equal((out.match(/•/g) ?? []).length, 3); // 只取前 3
  assert.equal(formatHomepageRecommend({ resultCode: 100, data: [] }), "暂无推荐数据");
});

test("formatMyDatasetList / formatDatasetDetail 关键行", () => {
  assert.match(formatMyDatasetList({ data: [{ id: 1, name: "A", price: 2 }], page: { pageNo: 1 } }), /📂 我的数据集/);
  assert.equal(formatMyDatasetList({ data: [], page: {} }), "暂无发布的数据集");
  const d = formatDatasetDetail({ datasetName: "B", createCompanyName: "C", price: 3, pattern: "api", datasetSize: "10MB", description: "desc" });
  assert.match(d, /📦 B/);
  assert.match(d, /价格: 3\.0000/); // 4 位小数
  assert.match(d, /dataAPIDetail/);
  assert.equal(formatDatasetDetail(null), "暂无数据集详情");
});

test("formatAPIList：用量字段与兜底", () => {
  const out = formatAPIList({ data: [{ apiName: "行情", apiId: 7, usage: 120 }] });
  assert.match(out, /【API 1】/);
  assert.match(out, /已用\/总数: 120/); // 原文即「已用/总数」
  assert.equal(formatAPIList({ data: [] }), "暂无已购买的 API 产品");
});

test("formatApiDetail：三段参数表 + 头部无示例后缀", () => {
  const detail = {
    apiName: "接口A",
    descriptionTxt: "说明",
    requestMethod: 1,
    requestHeaders: [{ paramName: "token", typeName: "string", description: "鉴权" }],
    queryParams: [{ paramName: "q", typeName: "string", exampleValue: "abc", description: "关键词" }],
    bodyParams: [],
  };
  const out = formatApiDetail(detail);
  assert.match(out, /📋 API 详情/);
  assert.match(out, /方法: GET/);
  assert.match(out, /📋 请求头:/);
  assert.match(out, /• token \(string\): 鉴权/);
  assert.ok(!/• token.*示例/.test(out), "请求头行不带示例");
  assert.match(out, /📝 Query参数:/);
  assert.match(out, /• q \(string\): 关键词 \[示例: abc\]/);
});
