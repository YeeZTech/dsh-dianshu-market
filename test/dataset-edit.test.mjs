/**
 * 数据集编辑 / 删除（dataset edit）单元测试。
 * Tests for the metadata-edit + delete flows added in v0.11.2.
 *
 * 覆盖四条线：
 *  1. canDelete 判定（dataset-status.js）
 *  2. API 请求体与状态拦截（publish-api.js，fetch 打桩）
 *  3. 草案两步流：prepareEditDataset → editDatasetFromDraft（含本地封面上传）
 *  4. tools 层的注入替身与文案
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { canDelete } from "../lib/dataset-status.js";
import { createPublishApi } from "../lib/publish-api.js";
import { prepareEditDataset, editDatasetFromDraft } from "../lib/publish.js";
import { buildToolSpecs } from "../lib/tools.js";
import { setDatasetListing } from "../lib/publish.js";

/** 造一个最小 JSON Response。 */
function jsonResp(obj) {
  return { status: 200, text: async () => JSON.stringify(obj) };
}

/** 编辑页返回的详情 fixture（字段形态与实测 datasetDetail 返回一致）。 */
function detail(over = {}) {
  return {
    id: 16497,
    datasetName: "mcp-test-smoke",
    price: 0.1,
    pattern: "csv",
    tag: "MCP;测试;",
    description: "旧说明",
    descFormat: "markdown",
    imageList: [{ imageUrl: "https://cdn.test/F1.png", imageOrder: 1 }],
    rcrFromSeller: 0,
    auditType: 0,
    datasetStatus: 1,
    hash: "6f95".padEnd(64, "0"),
    assessmentMethodIdList: [],
    ...over,
  };
}

test("canDelete：仅已下架 / 审核不通过可删", () => {
  assert.equal(canDelete(2), true);
  assert.equal(canDelete(4), true);
  assert.equal(canDelete(1), false);
  assert.equal(canDelete(3), false);
  assert.equal(canDelete(undefined), false);
});

test("API editDataset：未传字段全部继承详情，body 键与站点编辑页一致", async () => {
  const seen = [];
  const api = createPublishApi({
    getApiBase: () => "https://api.example.test",
    getToken: () => "T",
    fetchImpl: async (url, init) => {
      seen.push({ url, body: init.body ? JSON.parse(init.body) : null });
      if (url.includes("datasetDetail")) return jsonResp({ resultCode: 100, data: detail() });
      return jsonResp({ resultCode: 100, data: { datasetId: 16497, reChainFlag: true } });
    },
  });
  const r = await api.editDataset(16497, { price: 0.2 });
  assert.equal(r.reChainFlag, true);
  const body = seen.at(-1).body;
  assert.equal(seen.at(-1).url, "https://api.example.test/dataset/new/save");
  assert.equal(body.id, 16497);
  assert.equal(body.price, 0.2);
  // 继承线
  assert.equal(body.datasetName, "mcp-test-smoke");
  assert.equal(body.pattern, "csv");
  assert.equal(body.tag, "MCP;测试;");
  assert.equal(body.description, "旧说明");
  assert.equal(body.descFormat, "markdown");
  assert.deepEqual(body.imageList, [{ imageUrl: "https://cdn.test/F1.png", imageOrder: 1 }]);
  assert.equal(body.rcrFromSeller, 0);
  assert.equal(body.auditType, 0);
  // 实测确认：datasetSize 详情里没有 → 不带；评估列表省略也被服务端接受
  assert.equal("datasetSize" in body, false);
  assert.equal("estimateAlgorithmList" in body, false);
  assert.equal("hash" in body, false);
});

test("API editDataset：审核中拒绝，不发 save", async () => {
  const seen = [];
  const api = createPublishApi({
    getApiBase: () => "https://api.example.test",
    getToken: () => "T",
    fetchImpl: async (url) => {
      seen.push(url);
      return jsonResp({ resultCode: 100, data: detail({ datasetStatus: 3 }) });
    },
  });
  await assert.rejects(() => api.editDataset(16497, { price: 1 }), /正在审核中/);
  assert.equal(seen.length, 1, "只应查详情，不应提交 save");
});

test("API editDataset：换封面重建 imageList；改正文自动判定 html；rcr 显式值优先", async () => {
  const seen = [];
  const api = createPublishApi({
    getApiBase: () => "https://api.example.test",
    getToken: () => "T",
    fetchImpl: async (url, init) => {
      seen.push({ url, body: init.body ? JSON.parse(init.body) : null });
      if (url.includes("datasetDetail")) return jsonResp({ resultCode: 100, data: detail() });
      return jsonResp({ resultCode: 100, data: {} });
    },
  });
  await api.editDataset(16497, {
    description: "<h1>新标题</h1><p>正文</p>",
    imageUrls: ["https://cdn.test/a.png", "https://cdn.test/b.png"],
    rcrFromSeller: 30,
  });
  const body = seen.at(-1).body;
  assert.deepEqual(body.imageList, [
    { imageUrl: "https://cdn.test/a.png", imageOrder: 1 },
    { imageUrl: "https://cdn.test/b.png", imageOrder: 2 },
  ]);
  // 旧值是 markdown，但正文没指定格式且明显是 HTML → 按正文形态判
  assert.equal(body.descFormat, "html");
  assert.equal(body.rcrFromSeller, 30);
});

test("API editDataset：详情 rcrFromSeller 为 null 且未显式传 → body 不带该键", async () => {
  const seen = [];
  const api = createPublishApi({
    getApiBase: () => "https://api.example.test",
    getToken: () => "T",
    fetchImpl: async (url, init) => {
      seen.push({ url, body: init.body ? JSON.parse(init.body) : null });
      if (url.includes("datasetDetail")) {
        return jsonResp({ resultCode: 100, data: detail({ rcrFromSeller: null }) });
      }
      return jsonResp({ resultCode: 100, data: {} });
    },
  });
  await api.editDataset(16497, { price: 1 });
  assert.equal("rcrFromSeller" in seen.at(-1).body, false);
});

test("API deleteDataset：已上架 / 审核中拒绝；已下架放行并打 deleteDataset", async () => {
  for (const [status, pattern] of [[1, /请先下架/], [3, /正在审核中/]]) {
    const seen = [];
    const api = createPublishApi({
      getApiBase: () => "https://api.example.test",
      getToken: () => "T",
      fetchImpl: async (url) => {
        seen.push(url);
        return jsonResp({ resultCode: 100, data: detail({ datasetStatus: status }) });
      },
    });
    await assert.rejects(() => api.deleteDataset(9), pattern);
    assert.equal(seen.length, 1);
  }
  const seen = [];
  const api = createPublishApi({
    getApiBase: () => "https://api.example.test",
    getToken: () => "T",
    fetchImpl: async (url, init) => {
      seen.push({ url, body: init.body ? JSON.parse(init.body) : null });
      if (url.includes("datasetDetail")) return jsonResp({ resultCode: 100, data: detail({ datasetStatus: 2 }) });
      return jsonResp({ resultCode: 100, data: null });
    },
  });
  await api.deleteDataset(16497);
  assert.match(seen.at(-1).url, /\/system\/dataset\/deleteDataset$/);
  assert.deepEqual(seen.at(-1).body, { datasetId: 16497 });
});

test("草案流：prepareEditDataset 出差异清单，editDatasetFromDraft 凭码提交且一次性", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ds-edit-test-"));
  const seen = [];
  const deps = {
    client: { getToken: async () => "T" },
    getApiBase: () => "https://api.example.test",
    getOutputDir: () => dir,
    log: () => {},
    fetchImpl: async (url, init) => {
      // 上传走 FormData，只有 JSON 请求体才解析
      const raw = typeof init.body === "string" ? JSON.parse(init.body) : null;
      seen.push({ url, body: raw });
      if (url.includes("datasetDetail")) return jsonResp({ resultCode: 100, data: detail() });
      if (url.includes("/common/upload")) return jsonResp({ resultCode: 100, data: { url: "https://cdn.test/up.png" } });
      return jsonResp({ resultCode: 100, data: { datasetId: 16497, datasetCode: "D1", reChainFlag: true } });
    },
  };
  try {
    // 本地封面 fixture
    const img = path.join(dir, "cover.png");
    fs.writeFileSync(img, Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]));

    const draft = await prepareEditDataset(deps, {
      datasetId: 16497,
      price: 0.5,
      imageUrls: [img],
    });
    assert.match(draft.confirmCode, /^[2-9A-HJ-NP-Z]{6}$/);
    assert.equal(draft.summary.datasetId, 16497);
    assert.equal(draft.summary.statusLabel, "已上架");
    const priceChange = draft.summary.changes.find((c) => c.field === "price");
    assert.equal(priceChange.from, "¥0.1");
    assert.equal(priceChange.to, "¥0.5");
    const coverChange = draft.summary.changes.find((c) => c.field === "imageList");
    assert.match(coverChange.to, /本地 \d+ B/);

    // 确认码错 → 拒绝且不提交
    await assert.rejects(
      () => editDatasetFromDraft(deps, { draftId: draft.draftId, confirmCode: "XXXXXX" }),
      /确认码|不正确|错误/,
    );
    assert.equal(seen.some((s) => s.url.endsWith("/dataset/new/save")), false);

    const r = await editDatasetFromDraft(deps, { draftId: draft.draftId, confirmCode: draft.confirmCode });
    assert.equal(r.datasetId, 16497);
    // 本地封面先传图床，再带上传后的 URL 提交
    assert.ok(seen.some((s) => s.url.includes("/common/upload")));
    const save = seen.find((s) => s.url.endsWith("/dataset/new/save"));
    assert.deepEqual(save.body.imageList, [{ imageUrl: "https://cdn.test/up.png", imageOrder: 1 }]);
    assert.equal(save.body.price, 0.5);

    // 草案已消费，重放被拒
    await assert.rejects(
      () => editDatasetFromDraft(deps, { draftId: draft.draftId, confirmCode: draft.confirmCode }),
      /不存在或已过期/,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("草案流：无改动字段 / 非法 price / 审核中数据集 → 出草案即失败", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ds-edit-test-"));
  const deps = {
    client: { getToken: async () => "T" },
    getApiBase: () => "https://api.example.test",
    getOutputDir: () => dir,
    log: () => {},
    fetchImpl: async () => jsonResp({ resultCode: 100, data: detail({ datasetStatus: 3 }) }),
  };
  try {
    await assert.rejects(() => prepareEditDataset(deps, { datasetId: 16497 }), /没有任何要修改的字段/);
    await assert.rejects(
      () => prepareEditDataset(deps, { datasetId: 16497, price: 0.05 }),
      /price 最小 0\.1/,
    );
    await assert.rejects(
      () => prepareEditDataset(deps, { datasetId: 16497, price: 1 }),
      /正在审核中/,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("tools 层：edit 两步替身注入 + listing delete 文案", async () => {
  const client = {
    getToken: async () => "T",
    getUserInfo: async () => ({ userName: "u", userNo: "n", privateKey: "x" }),
    listMyDatasets: async () => ({ data: [], page: {} }),
  };
  const tokens = {
    read: async () => "T",
    set: async () => {},
    clear: async () => {},
    mask: (t) => (t ? `${t.slice(0, 4)}…` : "(none)"),
  };
  const calls = [];
  const specs = buildToolSpecs({
    client,
    tokens,
    log: () => {},
    editPrepareRunner: async (_d, args) => {
      calls.push(["prepare", args.datasetId]);
      return {
        draftId: "d1",
        confirmCode: "ABC123",
        summary: {
          datasetId: args.datasetId, datasetName: "X", statusLabel: "已上架", pattern: "csv",
          changes: [{ field: "price", label: "价格", from: "¥0.1", to: 0.5 }],
        },
      };
    },
    editConfirmRunner: async (_d, p) => {
      calls.push(["confirm", p.draftId]);
      return { datasetId: 16497, datasetCode: "D1", reChainFlag: true };
    },
    listingRunner: async (_d, id, action) => { calls.push(["listing", id, action]); return { datasetId: id, action }; },
  });
  const byName = Object.fromEntries(specs.map((s) => [s.name, s]));

  const draftOut = await byName.dianshu_dataset_edit.execute({ datasetId: 16497, price: 0.5 }, {});
  assert.match(draftOut, /编辑草案（数据集 #16497）/);
  assert.match(draftOut, /价格：¥0\.1 → 0\.5/);
  assert.match(draftOut, /confirmCode: ABC123/);
  assert.match(draftOut, /待审核/);

  const confirmOut = await byName.dianshu_dataset_edit_confirm.execute({ draftId: "d1", confirmCode: "ABC123" }, {});
  assert.match(confirmOut, /编辑已提交：数据集 16497/);
  assert.match(confirmOut, /重新上链/);

  const delOut = await byName.dianshu_dataset_listing.execute({ datasetId: 5, action: "delete" }, {});
  assert.match(delOut, /已删除数据集 5/);
  assert.match(delOut, /不可逆/);
  assert.deepEqual(calls, [["prepare", 16497], ["confirm", "d1"], ["listing", 5, "delete"]]);
});

test("publish.setDatasetListing：delete 分支走 api.deleteDataset", async () => {
  const seen = [];
  const deps = {
    client: { getToken: async () => "T" },
    getApiBase: () => "https://api.example.test",
    log: () => {},
    fetchImpl: async (url, init) => {
      seen.push({ url, body: typeof init.body === "string" ? JSON.parse(init.body) : null });
      if (url.includes("datasetDetail")) return jsonResp({ resultCode: 100, data: detail({ datasetStatus: 2 }) });
      return jsonResp({ resultCode: 100, data: null });
    },
  };
  const r = await setDatasetListing(deps, 16497, "delete");
  assert.deepEqual(r, { datasetId: 16497, action: "delete" });
  assert.match(seen.at(-1).url, /\/system\/dataset\/deleteDataset$/);
  await assert.rejects(() => setDatasetListing(deps, 16497, "destroy"), /只支持 offline \/ online \/ delete/);
});
