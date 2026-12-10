/**
 * 发布链路单元测试：ABI 编码 / 交易签名 / objectId / 端到端编排。
 * Publish-chain unit tests: ABI encoding, tx signing, object ids, pipeline.
 *
 * 不联网、不上链：所有 HTTP 都是本地假 fetch，上传器是替身。
 * Author: zhyyao
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { readFileSync } from "node:fs";

import {
  CREATE_STATIC_DATA_SIG,
  abiEncodeCreateStaticData,
  encodeCreateStaticData,
  buildCreateStaticDataDryRun,
  signCreateStaticDataTx,
} from "../lib/chain.js";
import {
  buildObjectId,
  sanitizeObjectIdSegment,
  cosAuthorization,
  createDosUploader,
} from "../lib/dos-upload.js";
import { createDomainServices, prepareDianshuDomain } from "../lib/domain.js";
import { publicKeyFromPrivate } from "../lib/crypto.js";
import { keccak256 } from "../lib/keccak.js";
import { publishData, normalizeControllable } from "../lib/publish.js";

const V = JSON.parse(readFileSync(new URL("./fixtures/vectors.json", import.meta.url), "utf8"));

/** 五元组：一份固定的 createStaticData 参数 */
const FIELDS = {
  hash: "aa".repeat(32),
  metaJson: JSON.stringify({ data_hash: "aa".repeat(32), hash_sig: "bb".repeat(65), shu_public_key: "cc".repeat(64) }),
  price: 12.5,
  publicKey: "cc".repeat(64),
  hashSig: "bb".repeat(65),
};

test("ABI：createStaticData 编码 = 选择器 + 5 个静态槽 + 3 段动态数据", () => {
  const body = abiEncodeCreateStaticData(FIELDS);
  // 三个动态值（metaJson / publicKey / hashSig）都按 32 字节对齐补齐
  const pad = (n) => (32 - (n % 32)) % 32;
  const metaLen = Buffer.byteLength(FIELDS.metaJson);   // string 长度按字节算
  const pubLen = FIELDS.publicKey.length / 2;           // 64 字节
  const sigLen = FIELDS.hashSig.length / 2;             // 65 字节
  const expectLen =
    32 * 5 +
    32 + metaLen + pad(metaLen) +
    32 + pubLen + pad(pubLen) +
    32 + sigLen + pad(sigLen);
  assert.equal(body.length, expectLen, "参数体长度");
  // 第一槽就是 bytes32 dataHash
  assert.equal(body.subarray(0, 32).toString("hex"), FIELDS.hash);
  // 第二槽是 metaJson 的相对偏移：起点 = 160 字节
  assert.equal(body.readUInt32BE(32 + 28), 160);

  const encoded = encodeCreateStaticData(FIELDS);
  assert.equal(encoded.length, body.length + 4, "选择器占 4 字节");
  assert.equal(
    encoded.subarray(0, 4).toString("hex"),
    keccak256(Buffer.from(CREATE_STATIC_DATA_SIG, "utf8")).subarray(0, 4).toString("hex"),
    `选择器 = keccak256(${CREATE_STATIC_DATA_SIG})[0..4]`,
  );
});

test("ABI：非法 bytes32 / 空 metaJson 的边界", () => {
  assert.throws(() => abiEncodeCreateStaticData({ ...FIELDS, hash: "0x1234" }), /bytes32/);
  // 空字符串也是合法输入：长度字 = 0，不占数据段
  const body = abiEncodeCreateStaticData({ ...FIELDS, metaJson: "" });
  assert.equal(body.readUInt32BE(32 + 28), 160);
  assert.equal(body.readUInt32BE(160 + 28), 0, "第一个动态段长度为 0");
});

test("dry-run 载荷：字段名与字符串化取值符合服务端契约", () => {
  const init = { contractAddress: "0x" + "11".repeat(20), nonce: 7, gasPrice: 2_000_000_000, gasLimit: 300_000, chainId: 1314 };
  const payload = buildCreateStaticDataDryRun(init, FIELDS);
  assert.equal(payload.functionName, "createStaticData");
  assert.equal(payload.contractAddress, init.contractAddress);
  assert.equal(payload.nonce, "7");
  assert.equal(payload.gasPrice, "2000000000");
  assert.equal(payload.gasLimit, "300000");
  const selector = keccak256(Buffer.from(CREATE_STATIC_DATA_SIG, "utf8")).subarray(0, 4).toString("hex");
  assert.ok(payload.functionEncoder.startsWith("0x" + selector), "编码器带选择器");
});

test("交易签名：EIP-155 输出 0x 前缀 RLP，且 nonce 递增会改变签名", () => {
  const priv = V.keystore.privHex;
  const init = { contractAddress: "0x" + "11".repeat(20), nonce: 1, gasPrice: 2_000_000_000, gasLimit: 300_000, chainId: 1314 };
  const tx1 = signCreateStaticDataTx(init, FIELDS, priv);
  const tx2 = signCreateStaticDataTx({ ...init, nonce: 2 }, FIELDS, priv);
  assert.match(tx1, /^0x[0-9a-f]+$/);
  assert.notEqual(tx1, tx2, "nonce 变了交易必须不同");
  // legacy 交易 RLP 列表头：f8/f9 起头
  assert.match(tx1.slice(2, 4), /^f[89]/);
});

test("交易签名：无 chainId 或非法地址直接拒绝", () => {
  const priv = V.keystore.privHex;
  const base = { contractAddress: "0x" + "11".repeat(20), nonce: 0, gasPrice: 1, gasLimit: 21000, chainId: 1314 };
  assert.throws(() => signCreateStaticDataTx({ ...base, chainId: undefined }, FIELDS, priv), /BigInt/);
  assert.throws(
    () => signCreateStaticDataTx({ ...base, contractAddress: "0x1234" }, FIELDS, priv),
    /contractAddress/,
  );
});

test("objectId：业务段固定 dianshu，非法字符被清理", () => {
  assert.equal(
    buildObjectId({ userNo: "10001", filePathOrName: "/tmp/a b.zip.sealed", timestampMs: 1733558400000 }),
    "dianshu/10001/1733558400000/a b.zip.sealed",
  );
  assert.equal(sanitizeObjectIdSegment("a/b\\c\u0001"), "a_b_c");
  assert.equal(sanitizeObjectIdSegment("   "), "unknown");
  // meta 与 sealed 共用时间戳 → 同一目录
  const sealed = buildObjectId({ userNo: "1", filePathOrName: "x.zip.sealed", timestampMs: 5 });
  const meta = buildObjectId({ userNo: "1", filePathOrName: "x.zip.meta.json", timestampMs: 5 });
  assert.equal(path.posix.dirname(sealed), path.posix.dirname(meta));
});

/**
 * 造一个假 fetch：按 URL 尾部派发，记录调用顺序。
 * @param {object} overrides 覆盖某条路径的应答体
 */
function fakeFetch(overrides = {}) {
  const calls = [];
  const routes = {
    "/data/trusteeship/list": () => ({ resultCode: 100, data: [{ id: 1, publicKey: "dd".repeat(64) }] }),
    // 真实接口一定带 algorithmName；algorithmName 为空的条目是平台内部占位（如 id=305），不能当评估算法
    "/algorithm/QueryAssessmentAlgorithm": () => ({
      resultCode: 100,
      data: [{ id: 9, algorithmName: "通用质量评估", hash: "ee".repeat(32) }],
    }),
    "/dataset/new/save": () => ({ resultCode: 100, data: { datasetId: 42, datasetCode: "DS00042" } }),
    "/chain/transaction/initDataTransaction": () => ({
      resultCode: 100,
      data: { contractAddress: "0x" + "11".repeat(20), nonce: 3, gasPrice: 2_000_000_000, gasLimit: 300_000, chainId: 1314 },
    }),
    "/chain/transaction/dryRunDataTransaction": () => ({ resultCode: 100, data: true }),
    "/chain/transaction/sendDataTransaction": () => ({ resultCode: 100, data: { transactionHash: "0xdead" } }),
    "/dataset/check/dataset": () => ({ resultCode: 100, data: { publishStatus: 2 } }),
  };
  const fn = async (url, init) => {
    const pathname = new URL(String(url)).pathname;
    calls.push({ pathname, body: init?.body ? JSON.parse(init.body) : null, method: init?.method });
    const handler = routes[pathname];
    const payload = overrides[pathname] ?? (handler ? handler() : null);
    if (!payload) throw new Error(`未预期的请求 ${pathname}`);
    return {
      status: 200,
      async text() { return JSON.stringify(payload); },
    };
  };
  fn.calls = calls;
  return fn;
}

test("publishData 端到端：封装→上传→建集→上链→完成（全替身）", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-publish-test-"));
  const src = path.join(tmp, "data.txt");
  fs.writeFileSync(src, "hello dianshu\n".repeat(100));

  const privHex = V.keystore.privHex;
  const password = V.keystore.password;
  const keystoreJson = V.keystore.scryptN8192Json;
  const pubHex = publicKeyFromPrivate(privHex);

  const fetchImpl = fakeFetch();
  const uploaded = [];
  const client = {
    getToken: async () => "T",
    getUserInfo: async () => ({ privateKey: keystoreJson, userNo: "10001", publicKey: pubHex, userName: "tester" }),
  };
  const kms = {
    login: async () => "kms-token",
    getAuthPassword: async () => password,
  };

  const res = await publishData(
    {
      client,
      kms,
      fetchImpl,
      getApiBase: () => "https://api.example.test",
      getDosBase: () => "https://dos.example.test",
      uploaderFactory: () => ({
        async putObject({ objectId, filePath }) {
          uploaded.push({ objectId, size: fs.statSync(filePath).size });
          return { objectUrl: `dos://${objectId}`, size: 1, protocol: "tus" };
        },
      }),
      log: () => {},
    },
    { source: src, name: "测试数据集", price: 12.5, cover: "https://img.example.test/a.png" },
  );

  assert.equal(res.datasetId, 42);
  assert.equal(res.datasetCode, "DS00042");
  // 站点详情页是 camelCase 的 dataDetail，不是 dataset/detail（后者 404）
  assert.equal(res.url, "https://dianshudata.com/dataDetail/42");
  assert.equal(res.transaction.publishStatus, 2);
  assert.match(res.dataHash, /^[0-9a-f]{64}$/, "dataHash 是裸 hex");
  assert.equal(uploaded.length, 2, "sealed + meta 各上传一次");
  assert.ok(uploaded[0].objectId.endsWith(".sealed"));
  assert.ok(uploaded[1].objectId.endsWith(".meta.json"));
  assert.equal(res.datasetActualSize, fs.statSync(src).size);

  // 请求顺序契约
  const seq = fetchImpl.calls.map((c) => c.pathname.replace(/^.*\/api/, ""));
  assert.deepEqual(seq.slice(0, 2), ["/data/trusteeship/list", "/algorithm/QueryAssessmentAlgorithm"]);
  assert.equal(seq.filter((p) => p === "/chain/transaction/initDataTransaction").length, 2, "dry-run 前后各取一次 nonce");
  assert.equal(seq[seq.length - 1], "/dataset/check/dataset");

  // 发布体的关键字段
  const save = fetchImpl.calls.find((c) => c.pathname.endsWith("/dataset/new/save"));
  assert.equal(save.body.datasetName, "测试数据集");
  assert.equal(save.body.price, 12.5);
  assert.equal(save.body.datasetSize, uploaded[0].size, "datasetSize = .sealed 字节数");
  assert.equal(save.body.sealedFileUri, `dos://${uploaded[0].objectId}`);
  assert.equal(save.body.securityLevel, "SL_PERMISSIVE");
  assert.deepEqual(save.body.imageList, [{ imageUrl: "https://img.example.test/a.png", imageOrder: 1 }]);
  assert.match(save.body.sealedFileHash, /^[0-9a-f]{32}$/, "MD5 32 位");
  assert.equal(save.body.estimateAlgorithmList[0].algorithmId, 9);

  // 中间产物清理干净
  const leftovers = fs.readdirSync(tmp).filter((f) => f !== "data.txt");
  assert.deepEqual(leftovers, [], "sealed / meta 已清理");
  fs.rmSync(tmp, { recursive: true, force: true });
});

test("publishData 参数守卫：缺 source/name/price 立刻报错", async () => {
  const deps = {
    client: { getToken: async () => "T" },
    kms: {},
    fetchImpl: fakeFetch(),
    getApiBase: () => "https://api.example.test",
    getDosBase: () => "https://dos.example.test",
    log: () => {},
  };
  await assert.rejects(() => publishData(deps, {}), /缺少 source/);
  await assert.rejects(() => publishData(deps, { source: "/nope" }), /源路径不存在/);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-pub-guard-"));
  const f = path.join(tmp, "a.bin");
  fs.writeFileSync(f, "x");
  await assert.rejects(() => publishData(deps, { source: f }), /缺少 name/);
  await assert.rejects(() => publishData(deps, { source: f, name: "n", price: 0 }), /price/);
  // 安全可控发布缺三条后端地址：动手前就要报清楚缺哪几个
  await assert.rejects(
    () => publishData(deps, { source: f, name: "n", price: 1, controllable: true }),
    /domainBackendUrl/,
  );
  fs.rmSync(tmp, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// 安全可控交付：域服务 / KMS Transit / 绑定
// ---------------------------------------------------------------------------

/**
 * 按 host+path 分派的假 fetch，替代多个后端。
 *
 * @param {Record<string, (ctx:object)=>any>} handlers key = `${host}${pathname}`
 * @returns {Function} 带 calls 记录
 */
function makeRouter(handlers) {
  const calls = [];
  const fn = async (url, init = {}) => {
    const u = new URL(String(url));
    const key = `${u.hostname}${u.pathname}`;
    const body =
      init.body && typeof init.body === "string"
        ? (() => {
            try {
              return JSON.parse(init.body);
            } catch {
              return init.body;
            }
          })()
        : init.body;
    calls.push({ key, method: init.method ?? "GET", body, headers: init.headers ?? {} });
    const handler = handlers[key];
    if (!handler) throw new Error(`未预期请求 ${key}`);
    const res = await handler({ url: u, init, body });
    const status = res?.status ?? 200;
    const headers = new Headers(res?.headers ?? {});
    return {
      status,
      ok: status >= 200 && status < 300,
      headers,
      async text() {
        return typeof res?.body === "string" ? res.body : JSON.stringify(res?.body ?? {});
      },
    };
  };
  fn.calls = calls;
  return fn;
}

/** 域服务的固定应答 / canned domain + KMS responses */
function domainHandlers({ existing = null } = {}) {
  return {
    "dsbox.example.test/domain/getDianshuDomain": () => ({ body: { resultCode: 200, data: existing } }),
    "dsbox.example.test/domain/create": () => ({ body: { resultCode: 200, data: { domainCode: "DM0001" } } }),
    "kms.example.test/v1/auth/jwt/login": () => ({
      body: { auth: { client_token: "vault-token", entity_id: "ent-1", lease_duration: 3600 } },
    }),
    "kms.example.test/v1/transit/keys/user-ent-1": ({ init }) =>
      init.method === "GET" ? { status: 404, body: {} } : { body: {} },
    "kms.example.test/v1/transit/encrypt/user-ent-1": () => ({
      body: { data: { ciphertext: "vault:v1:abc" } },
    }),
    "manager.example.test/dsbox-manager/domain/bind": () => ({ body: { resultCode: 200, data: true } }),
  };
}

test("安全域服务：查询/建域/KMS 加密/绑定 的请求形状与缓存", async () => {
  const routed = domainHandlers({ existing: null });
  const fetchImpl = makeRouter(routed);
  const services = createDomainServices({
    getDomainBackendUrl: () => "https://dsbox.example.test",
    getDsboxManagerUrl: () => "https://manager.example.test",
    getKmsUrl: () => "https://kms.example.test",
    getToken: async () => "JWT",
    fetchImpl,
  });

  // 1) 查域：没有就是 null
  assert.equal(await services.getDianshuDomain(), null);
  const q = fetchImpl.calls.find((c) => c.key.endsWith("/domain/getDianshuDomain"));
  assert.equal(q.headers.token, "JWT");
  assert.equal(q.headers.Referer, "app://.");

  // 2) 建域：带 domainPriKey（KMS 密文）
  const created = await services.createDomain({ domainPubKey: "04" + "ab".repeat(64), domainPriKey: "vault:v1:abc" });
  assert.equal(created.domainCode, "DM0001");
  const create = fetchImpl.calls.find((c) => c.key.endsWith("/domain/create"));
  assert.equal(create.body.domainType, 2);
  assert.equal(create.body.payType, 0);
  assert.equal(create.body.domainPriKey, "vault:v1:abc");
  assert.equal(create.body.domainName, "典枢安全域");

  // 3) KMS：login → 404 建 key → encrypt，明文是私钥 hex 的 base64
  const cipher = await services.encryptDomainPrivateKey("ff".repeat(32));
  assert.equal(cipher, "vault:v1:abc");
  const login = fetchImpl.calls.find((c) => c.key.endsWith("/v1/auth/jwt/login"));
  assert.deepEqual(login.body, { role: "casdoor-cli", jwt: "JWT" });
  const encrypt = fetchImpl.calls.find((c) => c.key.includes("/v1/transit/encrypt/"));
  assert.equal(encrypt.headers["X-Vault-Token"], "vault-token");
  assert.equal(encrypt.body.plaintext, Buffer.from("ff".repeat(32), "utf8").toString("base64"));

  // 4) 再加密一次：不应重复登录（缓存命中）
  const before = fetchImpl.calls.filter((c) => c.key.endsWith("/v1/auth/jwt/login")).length;
  await services.encryptDomainPrivateKey("aa".repeat(32));
  const after = fetchImpl.calls.filter((c) => c.key.endsWith("/v1/auth/jwt/login")).length;
  assert.equal(after, before, "KMS token 有缓存");

  // 5) 绑定：manager 侧不带 token
  await services.bindDomainToDataset({ datasetCode: "DS1", domainCode: "DM0001", domainPubKey: "04ab", domainPriKey: "vault:v1:abc" });
  const bind = fetchImpl.calls.find((c) => c.key.endsWith("/dsbox-manager/domain/bind"));
  assert.equal(bind.headers.token, undefined);
  assert.deepEqual(bind.body, { datasetCode: "DS1", domainCode: "DM0001", domainPubKey: "04ab", domainPriKey: "vault:v1:abc" });
});

test("prepareDianshuDomain：已有域复用，不调 KMS/建域", async () => {
  const fetchImpl = makeRouter(
    domainHandlers({ existing: { domainCode: "DM9", domainPubKey: "04" + "cd".repeat(64), domainName: "旧域" } }),
  );
  const services = createDomainServices({
    getDomainBackendUrl: () => "https://dsbox.example.test",
    getDsboxManagerUrl: () => "https://manager.example.test",
    getKmsUrl: () => "https://kms.example.test",
    getToken: async () => "JWT",
    fetchImpl,
  });
  const info = await prepareDianshuDomain({ services });
  assert.equal(info.domainCode, "DM9");
  assert.equal(info.isNewlyCreated, false);
  assert.equal(info.domainPriKeyCipher, null);
  assert.ok(!fetchImpl.calls.some((c) => c.key.endsWith("/domain/create")));
});

test("publishData 安全可控端到端：SL_SECURED + 建域 + 绑定 + 上链", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-pub-secured-"));
  const src = path.join(tmp, "secure.txt");
  fs.writeFileSync(src, "secured payload\n".repeat(64));

  const privHex = V.keystore.privHex;
  const pubHex = publicKeyFromPrivate(privHex);
  const base = fakeFetch();
  const fetchImpl = (url, init) => {
    const host = new URL(String(url)).hostname;
    if (host === "api.example.test") return base(url, init);
    if (host === "dos.example.test") throw new Error("上传器是替身，不该请求 DOS");
    return routedFetchDomain(url, init);
  };
  const domainCalls = [];
  const routedImpl = makeRouter(domainHandlers({ existing: null }));
  function routedFetchDomain(url, init) {
    const p = routedImpl(url, init);
    return p;
  }
  // 把域名路由里的调用同步记到 domainCalls，便于断言
  const orig = routedImpl;
  const fetchImpl2 = (url, init) => {
    const host = new URL(String(url)).hostname;
    if (host === "api.example.test") return base(url, init);
    if (host === "dos.example.test") throw new Error("上传器是替身，不该请求 DOS");
    domainCalls.push(`${host}${new URL(String(url)).pathname}`);
    return orig(url, init);
  };
  void fetchImpl;
  void routedFetchDomain;

  const uploaded = [];
  const res = await publishData(
    {
      client: {
        getToken: async () => "T",
        getUserInfo: async () => ({ privateKey: V.keystore.scryptN8192Json, userNo: "10001", publicKey: pubHex }),
      },
      kms: { login: async () => "kms-token", getAuthPassword: async () => V.keystore.password },
      fetchImpl: fetchImpl2,
      getApiBase: () => "https://api.example.test",
      getDosBase: () => "https://dos.example.test",
      getDomainBackendUrl: () => "https://dsbox.example.test",
      getDsboxManagerUrl: () => "https://manager.example.test",
      getKmsUrl: () => "https://kms.example.test",
      uploaderFactory: () => ({
        async putObject({ objectId, filePath }) {
          uploaded.push({ objectId, size: fs.statSync(filePath).size });
          return { objectUrl: `dos://${objectId}`, size: 1, protocol: "cos" };
        },
      }),
      log: () => {},
    },
    { source: src, name: "可控数据集", price: 8, controllable: true },
  );

  assert.equal(res.securityLevel, "SL_SECURED");
  assert.equal(res.domain?.domainCode, "DM0001");
  assert.equal(res.domain?.isNewlyCreated, true);

  const save = base.calls.find((c) => c.pathname.endsWith("/dataset/new/save"));
  assert.equal(save.body.securityLevel, "SL_SECURED");
  assert.equal(save.body.serverType, 0);
  assert.equal(save.body.auditType, 0);

  // 建域 → 加密私钥 → 建域接口 → 绑定（带密文私钥）
  assert.ok(domainCalls.some((k) => k.endsWith("/domain/getDianshuDomain")));
  assert.ok(domainCalls.some((k) => k.endsWith("/v1/transit/encrypt/user-ent-1")));
  assert.ok(domainCalls.some((k) => k.endsWith("/domain/create")));
  assert.ok(domainCalls.some((k) => k.endsWith("/dsbox-manager/domain/bind")));

  const bind = orig.calls.find((c) => c.key.endsWith("/dsbox-manager/domain/bind"));
  assert.deepEqual(bind.body.datasetCode, "DS00042", "绑定发生在数据集创建之后");
  assert.equal(bind.body.domainCode, "DM0001");
  assert.equal(bind.body.domainPriKey, "vault:v1:abc", "新建域要附带 KMS 密文");

  fs.rmSync(tmp, { recursive: true, force: true });
});

test("publishData 自有服务器审计：PKEY 用商家公钥，serverType=1", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-pub-audit-"));
  const src = path.join(tmp, "a.txt");
  fs.writeFileSync(src, "x".repeat(200));
  const privHex = V.keystore.privHex;
  const base = fakeFetch();
  const serverPublicKey = "04" + "3a".repeat(64);

  const res = await publishData(
    {
      client: {
        getToken: async () => "T",
        getUserInfo: async () => ({ privateKey: V.keystore.scryptN8192Json, userNo: "10001", publicKey: publicKeyFromPrivate(privHex) }),
      },
      kms: { login: async () => "k", getAuthPassword: async () => V.keystore.password },
      fetchImpl: base,
      getApiBase: () => "https://api.example.test",
      getDosBase: () => "https://dos.example.test",
      uploaderFactory: () => ({
        async putObject({ objectId }) {
          return { objectUrl: `dos://${objectId}`, size: 1, protocol: "cos" };
        },
      }),
      log: () => {},
    },
    {
      source: src,
      name: "审计数据集",
      price: 3,
      auditType: 1,
      serverUrl: "https://seller.example.test/audit",
      serverPublicKey,
    },
  );
  const save = base.calls.find((c) => c.pathname.endsWith("/dataset/new/save"));
  assert.equal(save.body.serverType, 1);
  assert.equal(save.body.serverUrl, "https://seller.example.test/audit");
  assert.equal(save.body.serverPublicKey, serverPublicKey);
  assert.equal(save.body.auditType, 1);
  // 自有服务器时不查托管算法列表，审计参数用商家公钥
  assert.ok(!base.calls.some((c) => c.pathname.endsWith("/data/trusteeship/list")));
  const audit = JSON.parse(save.body.auditParam);
  assert.equal(audit.dataShopPublicKey ?? audit.dataShuPublicKey, audit.dataShuPublicKey);
  assert.match(audit.shuKeyForwardSignature, /^[0-9a-f]{130}$/);
  assert.equal(res.datasetId, 42);
  fs.rmSync(tmp, { recursive: true, force: true });
});

test("publishData：多张封面按顺序下发，datasetChargeRatio 原样透传", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-pub-covers-"));
  const src = path.join(tmp, "c.txt");
  fs.writeFileSync(src, "x".repeat(120));
  const base = fakeFetch();
  await publishData(
    {
      client: {
        getToken: async () => "T",
        getUserInfo: async () => ({
          privateKey: V.keystore.scryptN8192Json,
          userNo: "10001",
          publicKey: publicKeyFromPrivate(V.keystore.privHex),
        }),
      },
      kms: { login: async () => "k", getAuthPassword: async () => V.keystore.password },
      fetchImpl: base,
      getApiBase: () => "https://api.example.test",
      getDosBase: () => "https://dos.example.test",
      uploaderFactory: () => ({
        async putObject({ objectId }) {
          return { objectUrl: `dos://${objectId}`, size: 1, protocol: "cos" };
        },
      }),
      log: () => {},
    },
    {
      source: src,
      name: "多图数据集",
      price: 5,
      covers: ["https://img.example.test/1.png", "https://img.example.test/2.png"],
      datasetChargeRatio: 12,
    },
  );
  const save = base.calls.find((c) => c.pathname.endsWith("/dataset/new/save"));
  assert.deepEqual(save.body.imageList, [
    { imageUrl: "https://img.example.test/1.png", imageOrder: 1 },
    { imageUrl: "https://img.example.test/2.png", imageOrder: 2 },
  ]);
  assert.equal(save.body.datasetChargeRatio, 12);
  fs.rmSync(tmp, { recursive: true, force: true });
});

test("normalizeControllable：布尔与站点枚举都能认", () => {
  assert.equal(normalizeControllable({ controllable: true }), true);
  assert.equal(normalizeControllable({ controllable: "1" }), true);
  assert.equal(normalizeControllable({ securityLevel: "SL_SECURED" }), true);
  assert.equal(normalizeControllable({ securityLevel: "SL_ADJUSTING" }), true);
  assert.equal(normalizeControllable({ securityLevel: "SL_PERMISSIVE" }), false);
  assert.equal(normalizeControllable({}), false);
});

// ---------------------------------------------------------------------------
// COS 直传
// ---------------------------------------------------------------------------

test("COS 签名与官方 SDK 完全一致（含 token 与 query）", async () => {
  let COS;
  try {
    COS = (await import("node:module")).createRequire(import.meta.url)(
      "/Users/zhyyao/nodejs/dianshu/dos-sdk/node_modules/cos-nodejs-sdk-v5",
    );
  } catch {
    return; // 换台机器没有这个 SDK 就跳过，不当失败
  }
  const keyTime = "1733558400;1733559300";
  const cases = [
    { method: "put", key: "dianshu/1/x.sealed", query: {}, sessionToken: undefined },
    { method: "PUT", key: "a/b.sealed", query: {}, sessionToken: "TOK" },
    { method: "PUT", key: "a/b.sealed", query: { partNumber: "2", uploadId: "uId==+" }, sessionToken: undefined },
    { method: "POST", key: "a/b.sealed", query: { uploads: "" }, sessionToken: undefined },
  ];
  for (const c of cases) {
    const ours = cosAuthorization({
      secretId: "AKID",
      secretKey: "sk",
      sessionToken: c.sessionToken,
      method: c.method,
      key: c.key,
      bucket: "b-125",
      region: "ap-guangzhou",
      query: c.query,
      keyTime,
    });
    const theirs = COS.getAuthorization({
      SecretId: "AKID",
      SecretKey: "sk",
      Method: c.method,
      Key: c.key,
      Bucket: "b-125",
      Region: "ap-guangzhou",
      KeyTime: keyTime,
      Query: c.query,
      Headers: c.sessionToken ? { "x-cos-security-token": c.sessionToken } : undefined,
    });
    assert.equal(ours, theirs, `${c.method} ${JSON.stringify(c.query)} 签名要一致`);
  }
});

test("createDosUploader：COS 单文件上传 + finish 报真实长度与 MD5", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-cos-"));
  const file = path.join(tmp, "small.sealed");
  fs.writeFileSync(file, Buffer.alloc(1024, 7));

  const fetchImpl = makeRouter({
    "dos.example.test/dos/api/getUploadEndpoint": () => ({
      body: {
        resultCode: 200,
        data: {
          protocol: "cos",
          version: 1,
          objectUrl: "dos://x",
          parameter: {
            bucket: "b-125",
            region: "ap-shanghai",
            cosKey: "dianshu/1/a.sealed",
            dynamicData: { url: "https://dos.example.test/dos/api/getCosTmpCredential" },
          },
        },
      },
    }),
    "dos.example.test/dos/api/startUploadObject": () => ({ body: { resultCode: 200, data: true } }),
    "dos.example.test/dos/api/getCosTmpCredential": () => ({
      body: { resultCode: 200, data: { secretId: "AKID", secretKey: "sk", bucket: "b-125", region: "ap-shanghai", cosKey: "dianshu/1/a.sealed" } },
    }),
    "b-125.cos.ap-shanghai.myqcloud.com/dianshu/1/a.sealed": () => ({ headers: { etag: '"abc"' } }),
    "dos.example.test/dos/api/finishUploadObject": () => ({
      body: { resultCode: 200, data: { objectUrl: "dos://b-125/dianshu/1/a.sealed" } },
    }),
  });

  const uploader = createDosUploader({ getBaseUrl: () => "https://dos.example.test", getToken: () => "T", fetchImpl });
  const res = await uploader.putObject({ objectId: "dianshu/1/a.sealed", filePath: file });

  assert.equal(res.protocol, "cos");
  assert.equal(res.objectUrl, "dos://b-125/dianshu/1/a.sealed");
  const put = fetchImpl.calls.find((c) => c.key.startsWith("b-125.cos."));
  assert.match(put.headers.Authorization, /^q-sign-algorithm=sha1&q-ak=AKID/);
  const finish = fetchImpl.calls.find((c) => c.key.endsWith("/finishUploadObject"));
  assert.equal(finish.body.contentLength, 1024);
  assert.match(finish.body.contentHash, /^[0-9a-f]{32}$/, "contentHash 是文件 MD5");
  fs.rmSync(tmp, { recursive: true, force: true });
});

test("createDosUploader：COS 分块上传（init → part → complete）", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-cos-mp-"));
  const file = path.join(tmp, "big.sealed");
  // 6 MiB → 两片（5 MiB + 1 MiB）
  fs.writeFileSync(file, Buffer.alloc(6 * 1024 * 1024, 3));

  let partCount = 0;
  const fetchImpl = makeRouter({
    "dos.example.test/dos/api/getUploadEndpoint": () => ({
      body: {
        resultCode: 200,
        data: {
          protocol: "cos",
          parameter: {
            bucket: "b-125",
            region: "ap-shanghai",
            cosKey: "big.sealed",
            dynamicData: { url: "https://dos.example.test/dos/api/getCosTmpCredential" },
          },
        },
      },
    }),
    "dos.example.test/dos/api/startUploadObject": () => ({ body: { resultCode: 200, data: true } }),
    "dos.example.test/dos/api/getCosTmpCredential": () => ({
      body: { resultCode: 200, data: { secretId: "AKID", secretKey: "sk", bucket: "b-125", region: "ap-shanghai", cosKey: "big.sealed" } },
    }),
    "b-125.cos.ap-shanghai.myqcloud.com/big.sealed": ({ url }) => {
      if (url.searchParams.get("uploads") !== null) {
        return { body: "<InitiateMultipartUploadResult><UploadId>UID1</UploadId></InitiateMultipartUploadResult>" };
      }
      if (url.searchParams.get("partNumber")) {
        partCount += 1;
        return { headers: { etag: `"p${partCount}"` } };
      }
      return { body: "<CompleteMultipartUploadResult><ETag>\"final\"</ETag></CompleteMultipartUploadResult>" };
    },
    "dos.example.test/dos/api/finishUploadObject": () => ({
      body: { resultCode: 200, data: { objectUrl: "dos://b-125/big.sealed" } },
    }),
  });

  const uploader = createDosUploader({ getBaseUrl: () => "https://dos.example.test", getToken: () => "T", fetchImpl });
  const res = await uploader.putObject({ objectId: "dianshu/1/big.sealed", filePath: file });
  assert.equal(res.objectUrl, "dos://b-125/big.sealed");
  assert.equal(partCount, 2, "6 MiB 按 5 MiB 切片 → 2 片");
  const init = fetchImpl.calls.find((c) => c.key.startsWith("b-125.cos.") && c.method === "POST");
  assert.ok(init, "有 init 请求");
  fs.rmSync(tmp, { recursive: true, force: true });
});
