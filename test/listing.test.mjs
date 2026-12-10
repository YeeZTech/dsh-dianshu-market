/**
 * 数据集上下架（listing）单元测试。
 * Tests for listing status helpers, formatter, the tool, and the API bodies.
 *
 * 覆盖三条线：
 *  1. 状态常量/判定（dataset-status.js）
 *  2. 「我的数据」列表文案（format.js）
 *  3. 工具执行与接口请求体（tools.js + publish-api.js，fetch 打桩）
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import {
  DATASET_STATUS,
  datasetStatusLabel,
  canOffline,
  canRelist,
} from "../lib/dataset-status.js";
import { formatMyDatasetList } from "../lib/format.js";
import { buildToolSpecs } from "../lib/tools.js";
import { createPublishApi } from "../lib/publish-api.js";

/** 造一个最小 tools 依赖（只关心 listingRunner 这条线）。 */
function harness(extra = {}, token = "T") {
  const client = {
    getToken: async () => token,
    getUserInfo: async () => ({ userName: "u", userNo: "n", privateKey: "x" }),
    listMyDatasets: async () => ({ data: [], page: {} }),
  };
  const store = { token };
  const tokens = {
    read: async () => store.token,
    set: async (v) => { store.token = v; },
    clear: async () => { store.token = ""; },
    mask: (t) => (t ? `${t.slice(0, 4)}…` : "(none)"),
  };
  const specs = buildToolSpecs({ client, tokens, log: () => {}, ...extra });
  const byName = Object.fromEntries(specs.map((s) => [s.name, s]));
  return { byName, client };
}

test("状态标签与判定：四个状态各自可读，未知值原样透出", () => {
  assert.equal(datasetStatusLabel(DATASET_STATUS.ON_SALE), "已上架");
  assert.equal(datasetStatusLabel(DATASET_STATUS.OFFLINE), "已下架");
  assert.equal(datasetStatusLabel(DATASET_STATUS.PENDING), "待审核");
  assert.equal(datasetStatusLabel(DATASET_STATUS.REJECTED), "审核不通过");
  // 后端返回字符串也认
  assert.equal(datasetStatusLabel("2"), "已下架");
  // 新状态原样展示，别吞线索
  assert.equal(datasetStatusLabel(9), "未知(9)");
  assert.equal(datasetStatusLabel(undefined), "未标注");

  assert.equal(canOffline(1), true);
  assert.equal(canOffline(2), false);
  assert.equal(canRelist(2), true);
  assert.equal(canRelist(4), true);
  assert.equal(canRelist(1), false);
  assert.equal(canRelist(3), false);
});

test("我的数据集列表：展示状态、下架原因、审核意见，字符串价格不崩", () => {
  const out = formatMyDatasetList({
    data: [
      { id: 1, datasetName: "A", price: "0.1", datasetStatus: 1 },
      { id: 2, datasetName: "B", price: 2, datasetStatus: 2, delistReason: "卖家下架" },
      { id: 3, datasetName: "C", price: 3, datasetStatus: 4, auditReason: "描述不完整" },
    ],
    page: { pageNo: 1, totalPage: 1, count: 3 },
  });
  assert.match(out, /状态: 已上架/);
  assert.match(out, /状态: 已下架/);
  assert.match(out, /下架原因: 卖家下架/);
  assert.match(out, /状态: 审核不通过/);
  assert.match(out, /审核意见: 描述不完整/);
  // 字符串价格按数值格式化
  assert.match(out, /价格: 0\.1000/);
});

test("上下架工具：offline 调执行器并给立即生效文案", async () => {
  const calls = [];
  const { byName } = harness({
    listingRunner: async (_deps, id, action) => { calls.push([id, action]); return { datasetId: id, action }; },
  });
  const out = await byName.dianshu_dataset_listing.execute({ datasetId: 13939, action: "offline" }, {});
  assert.deepEqual(calls, [[13939, "offline"]]);
  assert.match(out, /已下架数据集 13939/);
  assert.match(out, /立即生效/);
});

test("上下架工具：online 提示待审核，执行器抛错映射到上架前缀", async () => {
  const { byName } = harness({
    listingRunner: async () => ({}),
  });
  const out = await byName.dianshu_dataset_listing.execute({ datasetId: 7, action: "online" }, {});
  assert.match(out, /待审核/);

  const { byName: failing } = harness({
    listingRunner: async () => { throw new Error("数据集正在审核中，请等待审核结果"); },
  });
  await assert.rejects(
    () => failing.dianshu_dataset_listing.execute({ datasetId: 7, action: "online" }, {}),
    /上架数据集失败: 数据集正在审核中/,
  );
});

test("上下架工具：非法 ID 直接提示，未登录抛错", async () => {
  const { byName } = harness({ listingRunner: async () => ({}) });
  const out = await byName.dianshu_dataset_listing.execute({ datasetId: 0, action: "offline" }, {});
  assert.match(out, /必须是正整数/);

  const { byName: anon } = harness({ listingRunner: async () => ({}) }, "");
  await assert.rejects(
    () => anon.dianshu_dataset_listing.execute({ datasetId: 1, action: "offline" }, {}),
    /未登录/,
  );
});

test("API：下架打 delist，上架先取详情再 save（带 id）", async () => {
  const seen = [];
  // 第一次详情查询是「下架前校验」（此时已上架），第二次是「上架前校验」（此时已下架）
  const detailStatuses = [1, 2];
  const fetchImpl = async (url, init) => {
    const body = init.body ? JSON.parse(init.body) : null;
    seen.push({ url, body });
    if (url.endsWith("/system/dataset/datasetDetail")) {
      return jsonResp({
        resultCode: 100,
        data: {
          id: 13939, datasetName: "表情包大全", price: 2, pattern: "zip",
          datasetSize: 100, description: "<p>x</p>", rcrFromSeller: 0, auditType: 0,
          datasetStatus: detailStatuses.shift(),
        },
      });
    }
    return jsonResp({ resultCode: 100, data: { datasetId: 13939 } });
  };
  const api = createPublishApi({
    getApiBase: () => "https://api.example.test",
    getToken: () => "T",
    fetchImpl,
  });

  await api.delistDataset(13939);
  assert.match(seen[0].url, /\/system\/dataset\/datasetDetail$/);
  assert.match(seen[1].url, /\/system\/dataset\/delist$/);
  assert.deepEqual(seen[1].body, { datasetId: 13939 });

  await api.relistDataset(13939);
  assert.match(seen[2].url, /\/system\/dataset\/datasetDetail$/);
  assert.match(seen[3].url, /\/dataset\/new\/save$/);
  // 站点上架只回填这 8 个字段，不能把 auditParam 之类重发一遍
  assert.equal(seen[3].body.id, 13939);
  assert.equal(seen[3].body.datasetName, "表情包大全");
  assert.equal(seen[3].body.price, 2);
  assert.equal(seen[3].body.auditType, 0);
});

test("API：已上架 / 审核中拒绝重复上架，不发 save 请求", async () => {
  for (const [status, pattern] of [[1, /已是上架状态/], [3, /正在审核中/]]) {
    const seen = [];
    const api = createPublishApi({
      getApiBase: () => "https://api.example.test",
      getToken: () => "T",
      fetchImpl: async (url) => {
        seen.push(url);
        return jsonResp({ resultCode: 100, data: { id: 1, datasetStatus: status } });
      },
    });
    await assert.rejects(() => api.relistDataset(1), pattern);
    assert.equal(seen.length, 1, "只应查询详情，不应提交 save");
  }
});

test("API：重复下架被前置拦下；详情缺状态时交给服务端判定", async () => {
  // 已下架 → 不再发 delist
  const seen = [];
  const api = createPublishApi({
    getApiBase: () => "https://api.example.test",
    getToken: () => "T",
    fetchImpl: async (url) => {
      seen.push(url);
      return jsonResp({ resultCode: 100, data: { id: 1, datasetStatus: 2 } });
    },
  });
  await assert.rejects(() => api.delistDataset(1), /已是下架状态/);
  assert.equal(seen.length, 1);

  // 老数据没有 datasetStatus → 不擅自拒绝，照常提交
  const seen2 = [];
  const api2 = createPublishApi({
    getApiBase: () => "https://api.example.test",
    getToken: () => "T",
    fetchImpl: async (url) => {
      seen2.push(url);
      if (url.includes("datasetDetail")) return jsonResp({ resultCode: 100, data: { id: 2 } });
      return jsonResp({ resultCode: 100, data: null });
    },
  });
  await api2.delistDataset(2);
  assert.match(seen2.at(-1), /\/system\/dataset\/delist$/);
});

/** 造一个最小 JSON Response。 */
function jsonResp(obj) {
  return {
    status: 200,
    text: async () => JSON.stringify(obj),
  };
}
