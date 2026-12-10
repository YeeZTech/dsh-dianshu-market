/**
 * 两段式发布（草案 → 确认）测试。
 * Two-step publish tests: draft generation and confirmed execution.
 *
 * 全离线：HTTP 走本地假 fetch，上传器是替身，不联网不上链。
 * Author: zhyyao
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { readFileSync } from "node:fs";

import { publicKeyFromPrivate } from "../lib/crypto.js";
import {
  estimateSealedSize,
  normalizeTags,
  preparePublish,
  publishFromDraft,
  resolveUserKeys,
  snapshotSource,
} from "../lib/publish.js";
import { draftDir } from "../lib/publish-draft.js";
import { formatDraft } from "../lib/tools.js";

const V = JSON.parse(readFileSync(new URL("./fixtures/vectors.json", import.meta.url), "utf8"));

/**
 * 假 fetch：按路径尾部派发，记录每次请求（方法 + 体）。
 * @param {object} overrides 覆盖某条路径的应答体
 */
function fakeFetch(overrides = {}) {
  const calls = [];
  const routes = {
    "/data/trusteeship/list": () => ({ resultCode: 100, data: [{ id: 1, publicKey: "dd".repeat(64) }] }),
    "/algorithm/QueryAssessmentAlgorithm": () => ({
      resultCode: 100,
      data: [{ id: 9, name: "通用质量评估", hash: "ee".repeat(32) }],
    }),
    "/dataset/new/save": () => ({ resultCode: 100, data: { datasetId: 42, datasetCode: "DS00042" } }),
    "/chain/transaction/initDataTransaction": () => ({
      resultCode: 100,
      data: { contractAddress: "0x" + "11".repeat(20), nonce: 3, gasPrice: 2_000_000_000, gasLimit: 300_000, chainId: 1314 },
    }),
    "/chain/transaction/dryRunDataTransaction": () => ({ resultCode: 100, data: true }),
    "/chain/transaction/sendDataTransaction": () => ({ resultCode: 100, data: { transactionHash: "0xdead" } }),
    "/dataset/check/dataset": () => ({ resultCode: 100, data: { publishStatus: 2 } }),
    // 本地封面图先传 /common/upload 换服务端地址（第二个参数是文件名）
    "/common/upload": () => ({ resultCode: 100, data: [{ url: "https://img.example.test/up.png" }] }),
  };
  const fn = async (url, init) => {
    const pathname = new URL(String(url)).pathname;
    // body 可能是 JSON 字符串（普通接口），也可能是 FormData（传图片/文件），后者不能当 JSON 解析
    const rawBody = init?.body;
    calls.push({
      pathname,
      body: typeof rawBody === "string" ? JSON.parse(rawBody) : rawBody ? "<non-json>" : null,
      method: init?.method ?? "GET",
    });
    const handler = routes[pathname];
    const ov = overrides[pathname];
    const payload = ov !== undefined ? (typeof ov === "function" ? ov() : ov) : handler ? handler() : null;
    if (!payload) throw new Error(`未预期的请求 ${pathname}`);
    // 生产 fetch 的 Response 有 ok；通话层依赖它判断 HTTP 是否成功
    return { ok: true, status: 200, async text() { return JSON.stringify(payload); } };
  };
  fn.calls = calls;
  return fn;
}

/**
 * 造一组发布依赖（账号/网络/上传全是替身）。
 * @param {string} outputDir 草案落盘目录
 * @param {Function} fetchImpl 假 fetch
 */
function makeDeps(outputDir, fetchImpl, extra = {}) {
  const privHex = V.keystore.privHex;
  return {
    client: {
      getToken: async () => "T",
      getUserInfo: async () => ({
        privateKey: V.keystore.scryptN8192Json,
        userNo: "10001",
        publicKey: publicKeyFromPrivate(privHex),
        userName: "tester",
      }),
    },
    kms: { login: async () => "kms-token", getAuthPassword: async () => V.keystore.password },
    fetchImpl,
    getApiBase: () => "https://api.example.test",
    getDosBase: () => "https://dos.example.test",
    getOutputDir: () => outputDir,
    uploaderFactory: () => ({
      async putObject({ objectId }) {
        return { objectUrl: `dos://${objectId}`, size: 1, protocol: "tus" };
      },
    }),
    log: () => {},
    ...extra,
  };
}

/** 可控发布需要的三条后端地址（草案阶段只用到 domainBackendUrl 查安全域） */
const CONTROLLABLE_BASE = {
  getDomainBackendUrl: () => "https://domain.example.test",
  getDsboxManagerUrl: () => "https://manager.example.test",
  getKmsUrl: () => "https://kms.example.test",
};

test("preparePublish：只读体检，绝不发写请求，草案落盘带确认码", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-draft-"));
  const src = path.join(tmp, "data.txt");
  const body = "hello dianshu\n".repeat(100);
  fs.writeFileSync(src, body);
  const fetchImpl = fakeFetch();

  const draft = await preparePublish(makeDeps(tmp, fetchImpl), {
    source: src,
    name: "草案数据集",
    price: 8,
    description: "<p>测试说明</p>",
    tag: "测试,样本",
    cover: "https://img.example.test/a.png",
  });

  // 草案内容
  assert.match(draft.draftId, /^[a-f0-9]{32}$/);
  assert.match(draft.confirmCode, /^[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{6}$/);
  assert.ok(draft.expiresAt > Date.now(), "有效期在未来");
  assert.equal(draft.summary.name, "草案数据集");
  assert.equal(draft.summary.price, 8);
  assert.equal(draft.summary.fileCount, 1);
  assert.equal(draft.summary.plainBytes, Buffer.byteLength(body));
  assert.equal(draft.summary.sealedBytesEstimate, estimateSealedSize(Buffer.byteLength(body)));
  assert.equal(draft.summary.securityLevel, "SL_PERMISSIVE");
  assert.equal(draft.summary.algorithm.id, 9);
  assert.equal(draft.summary.algorithm.name, "通用质量评估");
  // 逗号写法在草案里就必须已经规范成平台要的分号格式
  assert.equal(draft.summary.tag, "测试;样本");
  assert.deepEqual(draft.summary.covers, [{ kind: "url", value: "https://img.example.test/a.png" }]);

  // 关键：这一步只查了两条只读接口（站点这两个接口本身是 POST，所以按路径白名单判定，
  // 而不是按 HTTP 方法），建集/上链/上传一个都不许出现
  const paths = fetchImpl.calls.map((c) => c.pathname);
  assert.deepEqual(
    [...new Set(paths)].sort(),
    ["/algorithm/QueryAssessmentAlgorithm", "/data/trusteeship/list"],
    "草案阶段只允许查看算法与评估算法",
  );
  for (const forbidden of ["/dataset/new/save", "/chain/transaction/sendDataTransaction", "/chain/transaction/initDataTransaction"]) {
    assert.ok(!paths.some((p) => p.endsWith(forbidden)), `草案阶段不应请求 ${forbidden}`);
  }

  // 草案文件落盘，且不含确认码明文
  const file = path.join(draftDir(() => tmp), `${draft.draftId}.json`);
  assert.ok(fs.existsSync(file), "草案文件已落盘");
  const raw = fs.readFileSync(file, "utf8");
  assert.ok(!raw.includes(draft.confirmCode), "确认码明文不落盘");

  fs.rmSync(tmp, { recursive: true, force: true });
});

test("preparePublish：缺名称 / 价格非法 / 缺封面 / 源不存在都在体检阶段报错", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-draft-guard-"));
  const src = path.join(tmp, "a.txt");
  fs.writeFileSync(src, "x");
  const deps = makeDeps(tmp, fakeFetch());
  const base = { source: src, name: "n", price: 1, cover: "https://i.example.test/a.png" };

  await assert.rejects(() => preparePublish(deps, { ...base, source: "/nope" }), /源路径不存在/);
  await assert.rejects(() => preparePublish(deps, { ...base, name: "" }), /缺少 name/);
  await assert.rejects(() => preparePublish(deps, { ...base, price: 0 }), /price/);
  // 最低售价 0.1 元：低于它一律拒绝，等于它放行
  await assert.rejects(() => preparePublish(deps, { ...base, price: 0.05 }), /最低 0\.1 元/);
  await assert.rejects(() => preparePublish(deps, { ...base, price: -1 }), /最低 0\.1 元/);
  const okDraft = await preparePublish(deps, { ...base, price: 0.1 });
  assert.equal(okDraft.summary.price, 0.1);
  await assert.rejects(() => preparePublish(deps, { ...base, cover: undefined, covers: [] }), /缺少封面/);
  await assert.rejects(() => preparePublish(deps, { ...base, cover: path.join(tmp, "no.png") }), /封面文件不存在/);

  fs.rmSync(tmp, { recursive: true, force: true });
});

test("publishFromDraft：确认码错误被拒，草案仍可再次确认", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-draft-code-"));
  const src = path.join(tmp, "a.txt");
  fs.writeFileSync(src, "hello");
  const deps = makeDeps(tmp, fakeFetch());
  const draft = await preparePublish(deps, { source: src, name: "n", price: 1, cover: "https://i.example.test/a.png" });

  await assert.rejects(
    () => publishFromDraft(deps, { draftId: draft.draftId, confirmCode: "XXXXXX" }),
    /确认码不正确/,
  );
  // 草案没被消耗，还能用正确的码确认
  const res = await publishFromDraft(deps, { draftId: draft.draftId, confirmCode: draft.confirmCode });
  assert.equal(res.datasetId, 42);
  assert.equal(res.draftId, draft.draftId);

  fs.rmSync(tmp, { recursive: true, force: true });
});

test("publishFromDraft：正确确认后真正发布，草案文件被清理", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-draft-run-"));
  const src = path.join(tmp, "a.txt");
  fs.writeFileSync(src, "hello dianshu");
  const fetchImpl = fakeFetch();
  const deps = makeDeps(tmp, fetchImpl);
  const draft = await preparePublish(deps, {
    source: src,
    name: "确认发布",
    price: 3,
    cover: "https://i.example.test/a.png",
  });

  const res = await publishFromDraft(deps, { draftId: draft.draftId, confirmCode: draft.confirmCode });
  assert.equal(res.datasetCode, "DS00042");
  assert.equal(res.transaction.publishStatus, 2);

  // 执行阶段才出现建集 + 上链广播
  const paths = fetchImpl.calls.map((c) => c.pathname);
  assert.ok(paths.some((p) => p.endsWith("/dataset/new/save")));
  assert.ok(paths.some((p) => p.endsWith("/chain/transaction/sendDataTransaction")));

  // 草案（含 .running）已清理
  const left = fs.readdirSync(draftDir(() => tmp));
  assert.deepEqual(left, [], "确认执行成功后草案文件应被删除");

  // 同一份草案再用一次必须失败
  await assert.rejects(
    () => publishFromDraft(deps, { draftId: draft.draftId, confirmCode: draft.confirmCode }),
    /不存在或已过期/,
  );

  fs.rmSync(tmp, { recursive: true, force: true });
});

test("publishFromDraft：同一草案不能执行两次（原子核销）", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-draft-twice-"));
  const src = path.join(tmp, "a.txt");
  fs.writeFileSync(src, "x");
  const deps = makeDeps(tmp, fakeFetch());
  const draft = await preparePublish(deps, { source: src, name: "n", price: 1, cover: "https://i.example.test/a.png" });

  // 两个并发确认只能成功一个（rename 原子性）
  const results = await Promise.allSettled([
    publishFromDraft(deps, { draftId: draft.draftId, confirmCode: draft.confirmCode }),
    publishFromDraft(deps, { draftId: draft.draftId, confirmCode: draft.confirmCode }),
  ]);
  assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
  assert.equal(results.filter((r) => r.status === "rejected").length, 1);

  fs.rmSync(tmp, { recursive: true, force: true });
});

test("publishFromDraft：草案过期后拒绝", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-draft-exp-"));
  const src = path.join(tmp, "a.txt");
  fs.writeFileSync(src, "x");
  const deps = makeDeps(tmp, fakeFetch());
  const draft = await preparePublish(deps, { source: src, name: "n", price: 1, cover: "https://i.example.test/a.png" });

  // 手工把有效期改到过去
  const file = path.join(draftDir(() => tmp), `${draft.draftId}.json`);
  const obj = JSON.parse(fs.readFileSync(file, "utf8"));
  obj.expiresAt = Date.now() - 1000;
  fs.writeFileSync(file, JSON.stringify(obj), "utf8");

  await assert.rejects(
    () => publishFromDraft(deps, { draftId: draft.draftId, confirmCode: draft.confirmCode }),
    /不存在或已过期/,
  );
  assert.ok(!fs.existsSync(file), "过期草案应被顺手删掉");

  fs.rmSync(tmp, { recursive: true, force: true });
});

test("publishFromDraft：源数据在出草案后被改动 → 拒绝发布", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-draft-mut-"));
  const src = path.join(tmp, "a.txt");
  fs.writeFileSync(src, "original");
  const deps = makeDeps(tmp, fakeFetch());
  const draft = await preparePublish(deps, { source: src, name: "n", price: 1, cover: "https://i.example.test/a.png" });

  // 用户审草案期间数据被改了：审的就不是要发的那份
  fs.writeFileSync(src, "changed after review");

  await assert.rejects(
    () => publishFromDraft(deps, { draftId: draft.draftId, confirmCode: draft.confirmCode }),
    /源数据在生成草案后发生了变化/,
  );

  fs.rmSync(tmp, { recursive: true, force: true });
});

test("snapshotSource：文件数与字节数正确，目录清单哈希稳定", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-snap-"));
  fs.mkdirSync(path.join(tmp, "sub"));
  fs.writeFileSync(path.join(tmp, "b.txt"), "12345");
  fs.writeFileSync(path.join(tmp, "a.txt"), "12");
  fs.writeFileSync(path.join(tmp, "sub", "c.txt"), "1234567890");

  const s1 = snapshotSource(tmp);
  const s2 = snapshotSource(tmp);
  assert.equal(s1.sourceType, "directory");
  assert.equal(s1.fileCount, 3);
  assert.equal(s1.bytes, 5 + 2 + 10);
  assert.equal(s1.digest, s2.digest, "同一份数据两次快照必须一致");

  // 改内容（大小不变也变 mtime）→ 哈希变
  fs.writeFileSync(path.join(tmp, "a.txt"), "99");
  const s3 = snapshotSource(tmp);
  assert.notEqual(s1.digest, s3.digest);

  // 单文件
  const f = path.join(tmp, "b.txt");
  const single = snapshotSource(f);
  assert.equal(single.sourceType, "file");
  assert.equal(single.fileCount, 1);
  assert.equal(single.bytes, 5);

  fs.rmSync(tmp, { recursive: true, force: true });
});

test("normalizeTags：逗号/分号/顿号/换行都拆，去空去重，统一成分号", () => {
  // 平台契约是分号分隔，后端只补结尾分号、不认逗号——这里必须自己拆
  assert.equal(normalizeTags("微博,社交媒体,用户行为分析"), "微博;社交媒体;用户行为分析");
  assert.equal(normalizeTags("微博；社交媒体、用户行为分析"), "微博;社交媒体;用户行为分析");
  assert.equal(normalizeTags(" a ,, a ,b\n c "), "a;b;c");
  assert.equal(normalizeTags(["x", "y;z"]), "x;y;z");
  assert.equal(normalizeTags(""), undefined);
  assert.equal(normalizeTags("   "), undefined);
  assert.equal(normalizeTags(undefined), undefined);
  // 标签内部的空格不拆开
  assert.equal(normalizeTags("用户 行为, 情感 分析"), "用户 行为;情感 分析");
  // 超过 varchar(2000) 直接报错，而不是让服务端截断
  assert.throws(() => normalizeTags("a".repeat(2001)), /上限/);
});

test("estimateSealedSize：头 68 字节 + 明文 + 每 64KiB 块 132 字节", () => {
  // 每块额外：NT 头 20 + 块长 8 + item 头 12 + iv12/公钥64/tag16 = 132；块数含结尾空块（+1）
  assert.equal(estimateSealedSize(0), 68 + 132);
  assert.equal(estimateSealedSize(1), 68 + 1 + 132 * 2);
  assert.equal(estimateSealedSize(64 * 1024), 68 + 65536 + 132 * 2);
  assert.equal(estimateSealedSize(64 * 1024 + 1), 68 + 65537 + 132 * 3);
});

test("工具层：草案输出含确认码与「尚未发布」，确认工具存在且参数必填", async () => {
  const { buildToolSpecs } = await import("../lib/tools.js");
  const specs = buildToolSpecs({
    client: { getToken: async () => "T" },
    tokens: { read: () => "T" },
    getOutputDir: () => os.tmpdir(),
    // 用替身跳过网络：只验证渲染与参数契约
    prepareRunner: async () => ({
      draftId: "a".repeat(32),
      confirmCode: "A7K2M9",
      expiresAt: Date.now() + 30 * 60_000,
      summary: {
        name: "草案数据集",
        price: 9,
        pattern: "download",
        description: "说明",
        tag: "标签",
        descFormat: "html",
        covers: [{ kind: "url", value: "https://i.example.test/a.png" }],
        source: "/tmp/x",
        sourceType: "file",
        fileCount: 1,
        plainBytes: 1024,
        sealedBytesEstimate: 1024 + 68 + 16,
        controllable: false,
        securityLevel: "SL_PERMISSIVE",
        auditType: 0,
        auditMode: "平台审计",
        serverUrl: "",
        serverPublicKey: "",
        pkey: "dddddddd…dddddddd",
        pkeySource: "托管算法列表第一条",
        algorithm: { id: 9, name: "通用质量评估", hash: "ee".repeat(32) },
        domain: null,
        rcrFromSeller: 0,
        datasetChargeRatio: null,
      },
    }),
  });

  const byName = Object.fromEntries(specs.map((s) => [s.name, s]));
  assert.ok(byName.dianshu_publish_data, "草案工具存在");
  assert.ok(byName.dianshu_publish_confirm, "确认工具存在");
  assert.deepEqual(byName.dianshu_publish_confirm.parameters.draftId.required, true);
  assert.deepEqual(byName.dianshu_publish_confirm.parameters.confirmCode.required, true);

  const text = await byName.dianshu_publish_data.execute(
    { source: "/tmp/x", name: "n", price: 9, cover: "https://i.example.test/a.png" },
    {},
  );
  assert.match(text, /发布草案（尚未发布/);
  assert.match(text, /确认码：A7K2M9/);
  assert.match(text, /dianshu_publish_confirm/);
  assert.match(text, /发布不可撤销|还没有上传/);
});

test("preparePublish：pattern 取文件后缀（目录按 zip），不是交付形态下拉", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-draft-pattern-"));
  const src = path.join(tmp, "a.csv");
  fs.writeFileSync(src, "x");
  const deps = makeDeps(tmp, fakeFetch());
  const base = { source: src, name: "n", price: 1, cover: "https://i.example.test/a.png" };

  // 单文件：后缀即 pattern（站点也是这样从文件名截出来的）
  const d = await preparePublish(deps, base);
  assert.equal(d.summary.pattern, "csv");

  // 目录发布会先打包成 zip，pattern 跟着变
  const dir = path.join(tmp, "pack");
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, "b.csv"), "y");
  const d2 = await preparePublish(deps, { ...base, source: dir });
  assert.equal(d2.summary.pattern, "zip");

  // 显式覆盖仍留给高级用法
  const d3 = await preparePublish(deps, { ...base, pattern: "txt" });
  assert.equal(d3.summary.pattern, "txt");

  fs.rmSync(tmp, { recursive: true, force: true });
});

test("preparePublish：只查到 algorithmName 为空的平台占位算法时明确拒绝", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-draft-placeholder-"));
  const src = path.join(tmp, "a.docx");
  fs.writeFileSync(src, "x");
  // 后端对未配置的类型可能返回内部占位条目（id=305「发布数据的算法」那种，algorithmName 为空）
  const deps = makeDeps(
    tmp,
    fakeFetch({
      "/algorithm/QueryAssessmentAlgorithm": () => ({
        resultCode: 100,
        data: [{ id: 305, algorithmName: null, hash: "bd".repeat(32) }],
      }),
    }),
  );
  const base = { source: src, name: "n", price: 1, cover: "https://i.example.test/a.png" };
  await assert.rejects(() => preparePublish(deps, base), /没有可用的评估算法/);

  fs.rmSync(tmp, { recursive: true, force: true });
});

test("preparePublish：可控发布只读体检，已有安全域直接展示、绝不建域", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-draft-domain-"));
  const src = path.join(tmp, "a.txt");
  fs.writeFileSync(src, "hello");
  const fetchImpl = fakeFetch({
    "/domain/getDianshuDomain": () => ({
      resultCode: 200,
      data: { domainCode: "DM0001", domainPubKey: "04" + "ab".repeat(64), domainName: "我的安全域" },
    }),
  });
  const deps = makeDeps(tmp, fetchImpl, CONTROLLABLE_BASE);

  const draft = await preparePublish(deps, {
    source: src,
    name: "可控数据集",
    price: 9,
    controllable: true,
    cover: "https://i.example.test/a.png",
  });

  assert.equal(draft.summary.controllable, true);
  assert.equal(draft.summary.securityLevel, "SL_SECURED");
  assert.deepEqual(draft.summary.domain, {
    domainCode: "DM0001",
    isNewlyCreated: false,
    domainPubKey: "04" + "ab".repeat(64),
  });

  // 草案阶段只查了域，没有调建域接口
  const paths = fetchImpl.calls.map((c) => c.pathname);
  assert.ok(paths.includes("/domain/getDianshuDomain"));
  assert.ok(!paths.some((p) => p.includes("createDianshuDomain")), "草案阶段不能建安全域");

  fs.rmSync(tmp, { recursive: true, force: true });
});

test("preparePublish：还没安全域时草案标出「将新建」，但仍然不建", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-draft-domain-new-"));
  const src = path.join(tmp, "a.txt");
  fs.writeFileSync(src, "hello");
  const fetchImpl = fakeFetch({ "/domain/getDianshuDomain": () => ({ resultCode: 200, data: null }) });
  const deps = makeDeps(tmp, fetchImpl, CONTROLLABLE_BASE);

  // SL_SECURED 字符串形式应等价于 controllable: true
  const draft = await preparePublish(deps, {
    source: src,
    name: "新建域",
    price: 2,
    securityLevel: "SL_SECURED",
    cover: "https://i.example.test/a.png",
  });
  assert.equal(draft.summary.controllable, true);
  assert.deepEqual(draft.summary.domain, { domainCode: "", isNewlyCreated: true, domainPubKey: "" });

  fs.rmSync(tmp, { recursive: true, force: true });
});

test("preparePublish：可控发布缺后端地址时在体检阶段报清楚", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-draft-domain-miss-"));
  const src = path.join(tmp, "a.txt");
  fs.writeFileSync(src, "x");
  const deps = makeDeps(tmp, fakeFetch(), { getDomainBackendUrl: () => "https://domain.example.test" });

  await assert.rejects(
    () => preparePublish(deps, { source: src, name: "n", price: 1, controllable: true, cover: "https://i.example.test/a.png" }),
    /dsboxManagerUrl/,
  );

  fs.rmSync(tmp, { recursive: true, force: true });
});

test("preparePublish：自有服务器审计用商家公钥展示，缺 serverUrl 报错", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-draft-audit-"));
  const src = path.join(tmp, "a.txt");
  fs.writeFileSync(src, "x");
  const deps = makeDeps(tmp, fakeFetch());
  const sellerPub = "04" + "cd".repeat(64);

  await assert.rejects(
    () => preparePublish(deps, { source: src, name: "n", price: 1, auditType: 1, cover: "https://i.example.test/a.png" }),
    /serverUrl/,
  );

  const draft = await preparePublish(deps, {
    source: src,
    name: "自有审计",
    price: 1,
    auditType: 1,
    serverUrl: "https://seller.example.test/audit",
    serverPublicKey: sellerPub,
    cover: "https://i.example.test/a.png",
  });
  assert.equal(draft.summary.auditType, 1);
  assert.equal(draft.summary.auditMode, "自有服务器审计");
  // 长 hex 统一缩略成「前 8 … 后 8」，人眼够认、又不刷屏
  assert.equal(draft.summary.serverPublicKey, `${sellerPub.slice(0, 8)}…${sellerPub.slice(-8)}`);

  fs.rmSync(tmp, { recursive: true, force: true });
});

test("preparePublish：多张本地封面按序记录，确认码大小写不敏感", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-draft-covers-"));
  const src = path.join(tmp, "a.txt");
  fs.writeFileSync(src, "hello");
  const c1 = path.join(tmp, "c1.png");
  const c2 = path.join(tmp, "c2.png");
  fs.writeFileSync(c1, "png1");
  fs.writeFileSync(c2, "png2");
  const deps = makeDeps(tmp, fakeFetch());

  const draft = await preparePublish(deps, { source: src, name: "多封面", price: 1, covers: [c1, c2] });
  assert.deepEqual(
    draft.summary.covers.map((c) => ({ kind: c.kind, value: c.value })),
    [
      { kind: "file", value: c1 },
      { kind: "file", value: c2 },
    ],
  );

  // 用户把确认码打成了小写也认
  const res = await publishFromDraft(deps, {
    draftId: draft.draftId,
    confirmCode: draft.confirmCode.toLowerCase(),
  });
  assert.equal(res.datasetId, 42);

  fs.rmSync(tmp, { recursive: true, force: true });
});

test("publishFromDraft：执行中途失败时草案作废，不能重放", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-draft-fail-"));
  const src = path.join(tmp, "a.txt");
  fs.writeFileSync(src, "hello");
  const deps = makeDeps(tmp, fakeFetch(), {
    uploaderFactory: () => ({
      async putObject() {
        throw new Error("模拟上传失败");
      },
    }),
  });
  const draft = await preparePublish(deps, { source: src, name: "n", price: 1, cover: "https://i.example.test/a.png" });

  await assert.rejects(
    () => publishFromDraft(deps, { draftId: draft.draftId, confirmCode: draft.confirmCode }),
    /模拟上传失败/,
  );
  // 那次执行可能已经在服务端建了数据集：同一草案不允许再来一次
  await assert.rejects(
    () => publishFromDraft(deps, { draftId: draft.draftId, confirmCode: draft.confirmCode }),
    /不存在或已过期/,
  );

  fs.rmSync(tmp, { recursive: true, force: true });
});

test("目录发布：草案汇总目录内全部文件，审核期间改动目录内文件即拒发", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-draft-dir-"));
  const dir = path.join(tmp, "corpus");
  fs.mkdirSync(path.join(dir, "sub"), { recursive: true });
  fs.writeFileSync(path.join(dir, "a.txt"), "aaa");
  fs.writeFileSync(path.join(dir, "sub", "b.txt"), "bbbb");
  const deps = makeDeps(tmp, fakeFetch());

  const draft = await preparePublish(deps, { source: dir, name: "目录", price: 5, cover: "https://i.example.test/a.png" });
  assert.equal(draft.summary.sourceType, "directory");
  assert.equal(draft.summary.fileCount, 2);
  assert.equal(draft.summary.plainBytes, 7);

  // 用户审核期间往目录里加了文件 → 审的不是要发的那份
  fs.writeFileSync(path.join(dir, "sub", "b.txt"), "bbbb-changed");
  await assert.rejects(
    () => publishFromDraft(deps, { draftId: draft.draftId, confirmCode: draft.confirmCode }),
    /源数据在生成草案后发生了变化/,
  );

  fs.rmSync(tmp, { recursive: true, force: true });
});

test("分佣比例越界在草案阶段就被拦下", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-draft-ratio-"));
  const src = path.join(tmp, "a.txt");
  fs.writeFileSync(src, "x");
  const deps = makeDeps(tmp, fakeFetch());
  const base = { source: src, name: "n", price: 1, cover: "https://i.example.test/a.png" };

  await assert.rejects(() => preparePublish(deps, { ...base, rcrFromSeller: 101 }), /rcrFromSeller/);
  await assert.rejects(() => preparePublish(deps, { ...base, rcrFromSeller: -1 }), /rcrFromSeller/);
  await assert.rejects(() => preparePublish(deps, { ...base, datasetChargeRatio: 200 }), /datasetChargeRatio/);
  // 边界值 0 / 100 可用
  const d0 = await preparePublish(deps, { ...base, rcrFromSeller: 0 });
  assert.equal(d0.summary.rcrFromSeller, 0);
  const d100 = await preparePublish(deps, { ...base, rcrFromSeller: 100, datasetChargeRatio: 100 });
  assert.equal(d100.summary.rcrFromSeller, 100);

  fs.rmSync(tmp, { recursive: true, force: true });
});

test("目录发布：草案确认后真正打出 zip 并走完整链路", async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-draft-dir-run-"));
  const dir = path.join(tmp, "dataset");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "readme.md"), "# hi");
  const fetchImpl = fakeFetch();
  const deps = makeDeps(tmp, fetchImpl);

  const draft = await preparePublish(deps, { source: dir, name: "目录发布", price: 5, cover: "https://i.example.test/a.png" });
  assert.equal(draft.summary.sourceType, "directory");

  let res;
  try {
    res = await publishFromDraft(deps, { draftId: draft.draftId, confirmCode: draft.confirmCode });
  } catch (err) {
    // 没有 zip 命令的机器跳过（CI 容器可能没装），但本地 macOS 默认有
    if (/zip|ENOENT/i.test(String(err?.message))) {
      t.skip("本机没有 zip 命令");
      fs.rmSync(tmp, { recursive: true, force: true });
      return;
    }
    throw err;
  }

  assert.equal(res.datasetId, 42);
  // 目录发布时上传的应该是 .zip.sealed，而不是原始目录
  assert.match(res.sealedFileUri ?? "", /\.zip\.sealed$/);
  assert.ok(res.datasetActualSize > 0, "上传的应是打完包的真实字节数");

  fs.rmSync(tmp, { recursive: true, force: true });
});

test("formatDraft：草案文本如实说明「不会发布」与安全域状态", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-draft-fmt-"));
  const src = path.join(tmp, "a.txt");
  fs.writeFileSync(src, "hello");
  const fetchImpl = fakeFetch({
    "/domain/getDianshuDomain": () => ({
      resultCode: 200,
      data: { domainCode: "DM0001", domainPubKey: "04" + "ab".repeat(64), domainName: "我的安全域" },
    }),
  });
  const deps = makeDeps(tmp, fetchImpl, CONTROLLABLE_BASE);

  const draft = await preparePublish(deps, {
    source: src,
    name: "格式检查",
    price: 6,
    controllable: true,
    description: "示例说明",
    covers: [],
    cover: "https://i.example.test/a.png",
  });
  const text = formatDraft(draft);
  assert.match(text, /发布草案/);
  assert.match(text, /确认码：/);
  assert.match(text, /没有\*\*上传、建集、上链/);
  assert.match(text, /安全可控（SL_SECURED）/);
  assert.match(text, /复用安全域 DM0001/);
  assert.match(text, /评估算法：#9 通用质量评估/);

  fs.rmSync(tmp, { recursive: true, force: true });
});

test("封面在审核期间被换掉时拒绝发布", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-draft-cover-chg-"));
  const src = path.join(tmp, "a.txt");
  fs.writeFileSync(src, "hello");
  const cover = path.join(tmp, "cover.png");
  fs.writeFileSync(cover, "v1");
  const deps = makeDeps(tmp, fakeFetch());

  const draft = await preparePublish(deps, { source: src, name: "n", price: 1, cover });
  // 用户审核期间把封面换成了另一张图
  fs.writeFileSync(cover, "v2-different");
  await assert.rejects(
    () => publishFromDraft(deps, { draftId: draft.draftId, confirmCode: draft.confirmCode }),
    /封面在生成草案后发生了变化/,
  );

  fs.rmSync(tmp, { recursive: true, force: true });
});

test("草案带 HMAC：手改草案文件（例如偷换 source）会被识破", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-draft-tamper-"));
  const src = path.join(tmp, "a.txt");
  fs.writeFileSync(src, "hello");
  const other = path.join(tmp, "b.txt");
  fs.writeFileSync(other, "evil");
  const deps = makeDeps(tmp, fakeFetch());

  const draft = await preparePublish(deps, { source: src, name: "n", price: 1, cover: "https://i.example.test/a.png" });
  const file = path.join(draftDir(() => tmp), `${draft.draftId}.json`);
  const raw = JSON.parse(fs.readFileSync(file, "utf8"));
  raw.source = other; // 手改打卡
  fs.writeFileSync(file, JSON.stringify(raw, null, 2));

  await assert.rejects(
    () => publishFromDraft(deps, { draftId: draft.draftId, confirmCode: draft.confirmCode }),
    /不存在或已过期/,
  );

  fs.rmSync(tmp, { recursive: true, force: true });
});

test("确认码连续输错 5 次后草案作废", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-draft-brute-"));
  const src = path.join(tmp, "a.txt");
  fs.writeFileSync(src, "hello");
  const deps = makeDeps(tmp, fakeFetch());
  const draft = await preparePublish(deps, { source: src, name: "n", price: 1, cover: "https://i.example.test/a.png" });

  for (let i = 0; i < 4; i++) {
    await assert.rejects(
      () => publishFromDraft(deps, { draftId: draft.draftId, confirmCode: "XXXXXX" }),
      /确认码不正确/,
    );
  }
  await assert.rejects(
    () => publishFromDraft(deps, { draftId: draft.draftId, confirmCode: "XXXXXX" }),
    /已作废/,
  );
  // 草案文件已被删除，正确的码也用不了了
  await assert.rejects(
    () => publishFromDraft(deps, { draftId: draft.draftId, confirmCode: draft.confirmCode }),
    /不存在或已过期/,
  );

  fs.rmSync(tmp, { recursive: true, force: true });
});

test("空封面项不占位：imageOrder 从 1 开始连续编号", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-draft-order-"));
  const src = path.join(tmp, "a.txt");
  fs.writeFileSync(src, "hello");
  const fetchImpl = fakeFetch();
  const deps = makeDeps(tmp, fetchImpl);

  const draft = await preparePublish(deps, {
    source: src,
    name: "n",
    price: 1,
    covers: ["", "https://i.example.test/b.png", "   "],
  });
  await publishFromDraft(deps, { draftId: draft.draftId, confirmCode: draft.confirmCode });

  const save = fetchImpl.calls.find((c) => c.pathname === "/dataset/new/save");
  assert.deepEqual(
    save.body.imageList.map((x) => x.imageOrder),
    [1],
    "只有一个有效封面时序号必须是 1",
  );

  fs.rmSync(tmp, { recursive: true, force: true });
});

test("datasetChargeRatio 传 null 表示不下发（不能悄悄变成 0%）", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-draft-ratio-null-"));
  const src = path.join(tmp, "a.txt");
  fs.writeFileSync(src, "hello");
  const fetchImpl = fakeFetch();
  const deps = makeDeps(tmp, fetchImpl);

  const draft = await preparePublish(deps, { source: src, name: "n", price: 1, cover: "https://i.example.test/a.png", datasetChargeRatio: null });
  await publishFromDraft(deps, { draftId: draft.draftId, confirmCode: draft.confirmCode });
  const save = fetchImpl.calls.find((c) => c.pathname === "/dataset/new/save");
  assert.equal("datasetChargeRatio" in save.body, false, "null 不应写入发布体");

  fs.rmSync(tmp, { recursive: true, force: true });
});

test("确认时评估算法被下架 → 报错而不是静默换一个", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-draft-algo-"));
  const src = path.join(tmp, "a.txt");
  fs.writeFileSync(src, "hello");
  let algoList = [{ id: 9, name: "通用质量评估", hash: "ee".repeat(32) }];
  const fetchImpl = fakeFetch({
    "/algorithm/QueryAssessmentAlgorithm": () => ({ resultCode: 100, data: algoList }),
  });
  const deps = makeDeps(tmp, fetchImpl);

  const draft = await preparePublish(deps, { source: src, name: "n", price: 1, cover: "https://i.example.test/a.png" });
  // 草案摘要里记着审的是哪个算法
  assert.equal(draft.summary.algorithm.id, 9);

  // 审核期间站点把 9 号算法下线，只剩另一个
  algoList = [{ id: 12, name: "另一个评估", hash: "ff".repeat(32) }];
  await assert.rejects(
    () => publishFromDraft(deps, { draftId: draft.draftId, confirmCode: draft.confirmCode }),
    /评估算法 9 不可用/,
  );

  fs.rmSync(tmp, { recursive: true, force: true });
});

test("建集之后上链失败：错误里带 datasetId/datasetCode", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-draft-chainfail-"));
  const src = path.join(tmp, "a.txt");
  fs.writeFileSync(src, "hello");
  const deps = makeDeps(tmp, fakeFetch({
    "/chain/transaction/sendDataTransaction": () => {
      throw new Error("链上节点不可达");
    },
  }));

  const draft = await preparePublish(deps, { source: src, name: "n", price: 1, cover: "https://i.example.test/a.png" });
  await assert.rejects(
    () => publishFromDraft(deps, { draftId: draft.draftId, confirmCode: draft.confirmCode }),
    /数据集已创建且不可撤销.*id=42.*code=DS00042/,
  );

  fs.rmSync(tmp, { recursive: true, force: true });
});

test("封面必须是图片扩展名；目录里有符号链接直接拒绝", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-draft-guard2-"));
  const src = path.join(tmp, "a.txt");
  fs.writeFileSync(src, "hello");
  const deps = makeDeps(tmp, fakeFetch());

  const notImage = path.join(tmp, "secret.txt");
  fs.writeFileSync(notImage, "id_rsa");
  await assert.rejects(
    () => preparePublish(deps, { source: src, name: "n", price: 1, cover: notImage }),
    /封面只支持 png/,
  );

  const dir = path.join(tmp, "withlink");
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, "real.txt"), "x");
  fs.symlinkSync(path.join(dir, "real.txt"), path.join(dir, "link.txt"));
  await assert.rejects(
    () => preparePublish(deps, { source: dir, name: "n", price: 1, cover: "https://i.example.test/a.png" }),
    /符号链接/,
  );

  fs.rmSync(tmp, { recursive: true, force: true });
});

test("本地封面上传：站点返回 [{ url }] 时取到的是真地址，不是 [object Object]", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-draft-cover-"));
  const src = path.join(tmp, "a.txt");
  fs.writeFileSync(src, "hello");
  const png = path.join(tmp, "cover.png");
  fs.writeFileSync(png, Buffer.from("89504e470d0a1a0a", "hex"));
  const fetchImpl = fakeFetch({
    "/common/upload": () => ({ resultCode: 100, data: [{ url: "https://cdn.example.test/c.png" }] }),
  });
  const deps = makeDeps(tmp, fetchImpl);

  const draft = await preparePublish(deps, { source: src, name: "n", price: 1, cover: png });
  await publishFromDraft(deps, { draftId: draft.draftId, confirmCode: draft.confirmCode });

  const save = fetchImpl.calls.find((c) => c.pathname === "/dataset/new/save");
  assert.equal(save.body.imageList[0].imageUrl, "https://cdn.example.test/c.png");

  fs.rmSync(tmp, { recursive: true, force: true });
});

test("draftId 带路径穿越时直接拒绝（不读任何外部文件）", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-draft-trav-"));
  const deps = makeDeps(tmp, fakeFetch());
  await assert.rejects(
    () => publishFromDraft(deps, { draftId: "../../../etc/passwd", confirmCode: "AAAAAA" }),
    /不存在或已过期/,
  );
  fs.rmSync(tmp, { recursive: true, force: true });
});

test("用户公钥三种形态（裸 hex / 130 位 04 / 0x 前缀）都能收敛成 128 位", async () => {
  const pub = publicKeyFromPrivate(V.keystore.privHex);
  const variants = {
    "128 位裸 hex": pub,
    "130 位带 04": `04${pub}`,
    "带 0x 前缀": `0x${pub}`,
    "0x + 04": `0x04${pub}`,
    "大写": pub.toUpperCase(),
    // 老账号可能只回私钥，得能自己推
    "缺失": undefined,
  };
  for (const [label, value] of Object.entries(variants)) {
    const keys = await resolveUserKeys({
      client: {
        getToken: async () => "T",
        getUserInfo: async () => ({
          privateKey: V.keystore.scryptN8192Json,
          userNo: "10001",
          publicKey: value,
        }),
      },
      kms: { login: async () => "kms-token", getAuthPassword: async () => V.keystore.password },
    });
    assert.equal(keys.publicKey, pub.toLowerCase(), `${label} 应归一化为 128 位裸公钥`);
  }
});

test("用户公钥形态异常时给出可读错误，而不是等到封装阶段才炸", async () => {
  const deps = makeDeps(
    fs.mkdtempSync(path.join(os.tmpdir(), "dsh-draft-pub-")),
    fakeFetch(),
    {
      client: {
        getToken: async () => "T",
        getUserInfo: async () => ({
          privateKey: V.keystore.scryptN8192Json,
          userNo: "10001",
          publicKey: "not-a-pubkey",
        }),
      },
    },
  );
  await assert.rejects(
    () => resolveUserKeys(deps),
    /用户公钥格式异常（长度 12）/,
  );
});

test("真实发布的加密头里写的就是归一化后的公钥（130 位输入也能发）", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-draft-pub-e2e-"));
  const src = path.join(tmp, "a.txt");
  fs.writeFileSync(src, "hello");
  const pub = publicKeyFromPrivate(V.keystore.privHex);
  const fetchImpl = fakeFetch();
  const deps = makeDeps(tmp, fetchImpl, {
    client: {
      getToken: async () => "T",
      getUserInfo: async () => ({
        privateKey: V.keystore.scryptN8192Json,
        userNo: "10001",
        publicKey: `04${pub}`,
      }),
    },
  });
  const draft = await preparePublish(deps, { source: src, name: "n", price: 1, cover: "https://i.example.test/a.png" });
  const result = await publishFromDraft(deps, { draftId: draft.draftId, confirmCode: draft.confirmCode });
  assert.equal(result.datasetId, 42, "130 位输入也应能正常走到建集");
  fs.rmSync(tmp, { recursive: true, force: true });
});

test("确认前先验密钥：密钥坏了草案不被烧掉，修好后同一份草案还能确认", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-draft-key-"));
  const src = path.join(tmp, "one.txt");
  fs.writeFileSync(src, "publish me");
  const fetchImpl = fakeFetch();
  const good = makeDeps(tmp, fetchImpl);
  const draft = await preparePublish(good, {
    source: src,
    name: "钥匙自检",
    price: 1,
    cover: "https://i.example.test/a.png",
  });

  // 模拟「用户公钥拿不到 / 格式不对」：这类错误必须在核销前拦下
  const bad = makeDeps(tmp, fetchImpl, {
    client: {
      getToken: async () => "T",
      getUserInfo: async () => ({
        privateKey: V.keystore.scryptN8192Json,
        userNo: "10001",
        publicKey: "zz",
      }),
    },
  });
  await assert.rejects(
    () => publishFromDraft(bad, { draftId: draft.draftId, confirmCode: draft.confirmCode }),
    /用户公钥格式异常/,
  );

  // 草案还在，换成正常依赖还能用它确认
  const done = await publishFromDraft(good, { draftId: draft.draftId, confirmCode: draft.confirmCode });
  assert.equal(done.datasetId, 42);
  fs.rmSync(tmp, { recursive: true, force: true });
});

test("COS 临时密钥接口必须带登录 token，且失败信封要报真实原因", async () => {
  const { cosUpload } = await import("../lib/dos-upload.js");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-cos-"));
  const file = path.join(tmp, "a.sealed");
  fs.writeFileSync(file, "hello");
  const calls = [];
  const fetchImpl = async (url, opts) => {
    calls.push({ url, headers: opts.headers });
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ resultCode: 401, resultDesc: "鉴权失败,token无效或过期", data: null }),
    };
  };
  const endpoint = {
    protocol: "cos",
    parameter: {
      bucket: "b-1250000000",
      region: "ap-shanghai",
      cosKey: "dcs_upload_prod/dianshu/x/1/a.sealed",
      dynamicData: { url: "https://dos.example.test/dos/api/getCosTmpCredential" },
    },
  };
  await assert.rejects(
    () =>
      cosUpload({
        endpoint,
        filePath: file,
        total: 5,
        objectId: "o",
        onProgress: () => {},
        getToken: async () => "THE-TOKEN",
        fetchImpl,
        log: () => {},
      }),
    /取 COS 临时密钥失败：鉴权失败, token无效或过期|取 COS 临时密钥失败：鉴权失败/,
  );
  assert.equal(calls[0].headers.token, "THE-TOKEN", "临时密钥请求必须带 token");
  fs.rmSync(tmp, { recursive: true, force: true });
});
