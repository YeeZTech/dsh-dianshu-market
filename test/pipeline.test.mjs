/**
 * lib/pipeline.js 端到端测试：mock 客户端/链/KMS/CDN，真实解密落盘。
 * Pipeline e2e with mocked services, real crypto & filesystem.
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { downloadTask } from "../lib/pipeline.js";
import { generateForwardSecretKey, publicKeyFromPrivate } from "../lib/crypto.js";

const V = JSON.parse(
  fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "vectors.json"), "utf8"),
);

const SEALED_BYTES = Buffer.from(V.sealed.sealedHex, "hex");

/** 造依赖：用户私钥用 keystore 向量；任务密钥=转发封装后的 sealedKeyPriv */
function makeDeps(t, opts = {}) {
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-pipe-"));
  t.after(() => fs.rmSync(outDir, { recursive: true, force: true }));
  const userPriv = V.keystore.privHex;
  const userPub = publicKeyFromPrivate(userPriv);
  const { encryptedSkey } = generateForwardSecretKey(userPub, V.sealed.sealedKeyPriv);
  const fwdHex = Buffer.from(encryptedSkey).toString("hex");

  let pollCount = 0;
  const task = {
    id: 9, datasetName: "测试数据集", pattern: "csv",
    fileUrl: "data/9.csv", ...(opts.task ?? {}),
  };
  if (opts.task === null) delete task.fileUrl; // 专测无文件分支
  const withKey = opts.encryptedKey === undefined ? fwdHex : opts.encryptedKey;
  if (withKey) task.privateKey = withKey;

  const client = {
    getToken: async () => "e3A.eyJ1c2VyIjoidTEifQ.sig",
    getUserInfo: async () => ({ userNo: "U1", appCode: "AC", privateKey: V.keystore.web3StdJson }),
    // 替身必须与真 client 同形状：listTasks 返回【数组】（真实现已 unwrap）。
    // The double shape must match the real client: listTasks returns an array.
    listTasks: async () => (opts.noTask ? [] : [task]),
    getTaskPrivateKey: async () => {
      pollCount++;
      if (opts.pollUntil !== undefined && pollCount < opts.pollUntil) return { privateKey: "" };
      return opts.pollFail3 ? { publishStatus: 3 } : { privateKey: fwdHex, publishStatus: 2 };
    },
  };
  const chain = {
    calls: [],
    checkTask: async () => (opts.chainStatus ?? 0),
    initOffChainSkey: async () => { chain.calls.push("init"); return V.tx.init; },
    sendTransaction: async () => { chain.calls.push("send"); return { transactionHash: "0x1" }; },
  };
  const kms = {
    lastJwt: null,
    login: async (jwt) => { kms.lastJwt = jwt; return "CT"; },
    getAuthPassword: async () => V.keystore.password,
  };
  const fetchedUrls = [];
  const fetchImpl = async (url) => {
    fetchedUrls.push(String(url));
    if (opts.badStatus) return { ok: false, status: 403 };
    const ab = SEALED_BYTES.buffer.slice(SEALED_BYTES.byteOffset, SEALED_BYTES.byteOffset + SEALED_BYTES.length);
    return { ok: true, status: 200, arrayBuffer: async () => ab };
  };
  const kmsRef = kms;
  return { client, kms: kmsRef, fetchedUrls, deps: { client, chain, kms, fetchImpl, outputDir: outDir, sleep: async () => {}, now: Date.now, log: () => {} }, chain, outDir, task };
}

test("downloadTask：任务自带 privateKey 直通路径", async (t) => {
  const { deps, outDir, task } = makeDeps(t);
  const r = await downloadTask(deps, "TC1");
  assert.equal(r.blocks, 3);
  assert.equal(r.size, 57);
  assert.equal(r.keystore, "ok");
  assert.ok(r.outPath.endsWith("测试数据集.csv"));
  assert.equal(fs.readFileSync(r.outPath).length, 57);
  assert.ok(!fs.existsSync(path.join(outDir, "_sealed_1")), "临时件已清理");
});

test("downloadTask：缺 privateKey → 上链 → 轮询拿到", async (t) => {
  const { deps, chain, task } = makeDeps(t, { encryptedKey: "", pollUntil: 2 });
  const r = await downloadTask(deps, "TC2");
  assert.equal(r.size, 57);
  assert.deepEqual(chain.calls, ["init", "send"]);
});

test("downloadTask：链上已发布(2)则不重复发交易", async (t) => {
  const { deps, chain } = makeDeps(t, { encryptedKey: "", chainStatus: 2 });
  await downloadTask(deps, "TC3");
  assert.deepEqual(chain.calls, []);
});

test("downloadTask：publishStatus=3 报错", async (t) => {
  const { deps } = makeDeps(t, { encryptedKey: "", pollFail3: true });
  await assert.rejects(downloadTask(deps, "TC4"), /链上交易失败/);
});

test("downloadTask：轮询超时", async (t) => {
  const { deps } = makeDeps(t, { encryptedKey: "", pollUntil: 1e9 });
  // 注入快进时钟：每次调用跳 11 分钟，第二轮必然越过 10 分钟 deadline
  let ticks = 0;
  deps.now = () => (ticks += 660000);
  await assert.rejects(downloadTask(deps, "TC5"), /超时/);
});

test("downloadTask：abort 信号中断轮询", async (t) => {
  const { deps } = makeDeps(t, { encryptedKey: "", pollUntil: 1e9 });
  const ac = new AbortController();
  ac.abort("停");
  await assert.rejects(downloadTask({ ...deps, signal: ac.signal }, "TC6"), /停|Error/);
});

test("downloadTask：任务不存在 / 无文件 / CDN 403", async (t) => {
  await assert.rejects(downloadTask(makeDeps(t, { noTask: true }).deps, "X"), /未找到任务/);
  await assert.rejects(downloadTask(makeDeps(t, { task: { fileUrl: "" } }).deps, "X"), /无可下载文件/);
  await assert.rejects(downloadTask(makeDeps(t, { badStatus: true }).deps, "X"), /下载密封文件: 返回异常状态 403/);
});

// v0.6.0 行为回归：
// ① 封装私钥查询无条件发起（哪怕任务已自带 privateKey）；
// ② publishStatus=1（链上处理中）不再重复发交易、直接走下载；
// ③ 非 JWT 形态 token 在 KMS 之前就被拦下。
test("downloadTask：无条件查封装私钥 + 链上status=1不发交易 + JWT 预检", async (t) => {
  const { deps, client } = makeDeps(t);
  let pkCalls = 0;
  const origPk = client.getTaskPrivateKey;
  client.getTaskPrivateKey = async (...a) => { pkCalls++; return origPk.apply(client, a); };
  await downloadTask(deps, "TC1");
  assert.equal(pkCalls, 1, "任务自带 privateKey 也要查一次封装私钥");

  // 任务无私钥 + 链上处理中(1)：只查询、不发交易，轮询拿密钥后直接下载。
  const d2 = makeDeps(t, { encryptedKey: "", chainStatus: 1 });
  await downloadTask(d2.deps, "TC1");
  assert.deepEqual(d2.chain.calls, [], "publishStatus=1 不应再发链上交易");

  const d3 = makeDeps(t);
  d3.client.getToken = async () => "not-a-jwt";
  await assert.rejects(downloadTask(d3.deps, "TC1"), /凭据非标准 JWT/);
});

// 服务端下发的 downloadList 才是真实下载地址：fileUrl 只是对象名，
// CDN 域名随环境不同（生产 cdn1 / 测试 cdn-test），写死会把测试环境拼成生产域名。
test("downloadTask：优先使用 downloadList 下发的下载地址", async (t) => {
  const { deps, fetchedUrls } = makeDeps(t, {
    task: { downloadList: { "0": [{ url: "https://cdn1.example.test/9.csv.sealed" }] } },
  });
  await downloadTask(deps, "TC1");
  assert.equal(fetchedUrls[0], "https://cdn1.example.test/9.csv.sealed");
});

// 平台重封装交付时头部 data_hash 写全 0（没有自证哈希），此时不校验、不报警告。
test("sealed：头部哈希全 0（平台重封装）不按损坏处理", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-zero-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const src = path.join(dir, "a.csv");
  fs.writeFileSync(src, "a,b\n1,2\n");
  const sealed = path.join(dir, "a.sealed");
  const { sealFile } = await import("../lib/seal.js");
  const { unsealToFile } = await import("../lib/sealed.js");
  const priv = V.keystore.privHex;
  const pub = String(publicKeyFromPrivate(priv)).replace(/^04/, "");
  await sealFile({ inPath: src, outPath: sealed, publicKey: pub, privateKey: priv });
  // 把 header 的 data_hash 段（末尾 64B 的 [32,64)）清零，模拟平台交付形态
  const buf = fs.readFileSync(sealed);
  buf.fill(0, buf.length - 32, buf.length);
  fs.writeFileSync(sealed, buf);
  const out = path.join(dir, "out.csv");
  const got = await unsealToFile(sealed, out, priv);
  assert.equal(got.verified, true);
  assert.equal(fs.readFileSync(out, "utf8"), "a,b\n1,2\n");
});

test("downloadTask：keystore 解密失败即终止", async (t) => {
  const { deps } = makeDeps(t);
  deps.kms.login = async () => { throw new Error("KMS 登录返回 500"); };
  await assert.rejects(downloadTask(deps, "TC7"), /解密 keystore/);
});

// 回归（下载 KMS 400）：真实 token-store 的 read() 是 async，管线必须 await
// 后再交给 kms.login——未 await 时 body 里塞的是 "[object Promise]"，
// Vault 报 compact JWS must have three parts。替身也已改 async 防再犯。
// Regression: pipeline must await the async token before KMS login.
test("downloadTask：交给 KMS 登录的是字符串 token 而非 Promise", async (t) => {
  const { deps, kms } = makeDeps(t);
  await downloadTask(deps, "TC1");
  assert.equal(typeof kms.lastJwt, "string");
  assert.equal(kms.lastJwt, "e3A.eyJ1c2VyIjoidTEifQ.sig");
});
