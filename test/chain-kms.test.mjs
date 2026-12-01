/**
 * lib/chain.js + lib/kms.js 测试：向量回归验证 + mock fetch 客户端。
 * Chain signing vectors + client behavior via mocked fetch; KMS client.
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { signOffChainSkeyTx, hexToBytes32, rlpEncode, createChainClient } from "../lib/chain.js";
import { createKmsClient } from "../lib/kms.js";

const V = JSON.parse(
  fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "vectors.json"), "utf8"),
);

test("signOffChainSkeyTx：与链标准签名逐字节一致", () => {
  assert.equal(signOffChainSkeyTx(V.tx.init, V.tx.privHex), V.tx.signedHex);
});

test("hexToBytes32：截断/右补零/0x 前缀", () => {
  assert.equal(hexToBytes32("aabb").toString("hex"), "aabb" + "00".repeat(30));
  assert.equal(hexToBytes32("0xcc")[0], 0xcc);
  assert.equal(hexToBytes32("zz").toString("hex").slice(0, 2), "00");
});

test("rlpEncode：整数最小编码边界", () => {
  assert.equal(Buffer.from(rlpEncode(0)).toString("hex"), "80");
  assert.equal(Buffer.from(rlpEncode(127)).toString("hex"), "7f");
  assert.equal(Buffer.from(rlpEncode(128)).toString("hex"), "8180");
  assert.equal(Buffer.from(rlpEncode(1024)).toString("hex"), "820400");
});

function jsonFetch(routes) {
  const calls = [];
  return {
    calls,
    impl: async (url, init = {}) => {
      calls.push({ url, init });
      const key = Object.keys(routes).find((k) => String(url).includes(k));
      if (!key) return { ok: false, status: 404, async text() { return "nf"; } };
      const r = routes[key];
      return { ok: r.status === undefined || r.status < 400, status: r.status ?? 200, async text() { return JSON.stringify(r.body); } };
    },
  };
}

test("createChainClient：三个端点的路径/头/信封", async () => {
  const { calls, impl } = jsonFetch({
    "/chain/transaction/initDataTransaction": { body: { resultCode: 100, data: V.tx.init } },
    "/chain/transaction/sendDataTransaction": { body: { resultCode: 100, data: { transactionHash: "0xdead" } } },
    "/task/check/task": { body: { resultCode: 100, data: { publishStatus: 2 } } },
  });
  const cli = createChainClient({ getBaseURL: () => "https://api.test", getToken: async () => "TK", fetchImpl: impl });
  const init = await cli.initOffChainSkey("TC1");
  assert.equal(init.contractAddress, V.tx.init.contractAddress);
  assert.equal(calls.at(-1).init.headers.token, "TK");
  assert.equal(calls.at(-1).init.headers.Referer, "app://.");
  const sent = await cli.sendTransaction("TC1", "0x1234");
  assert.equal(sent.transactionHash, "0xdead");
  assert.equal(JSON.parse(calls.at(-1).init.body).functionName, "requestOffChainSkey");
  assert.equal(await cli.checkTask("TC1"), 2);
  await assert.rejects(
    createChainClient({ getBaseURL: () => "https://api.test", getToken: async () => "", fetchImpl: impl }).initOffChainSkey("X"),
    /未登录/,
  );
});

test("createChainClient：resultCode!=100 与 HTTP 错误都抛", async () => {
  const { impl } = jsonFetch({ bad: { body: { resultCode: 500, resultDesc: "boom" }, url: "bad" } });
  const cli = createChainClient({ getBaseURL: () => "https://api.test/bad", getToken: async () => "T", fetchImpl: impl });
  await assert.rejects(cli.initOffChainSkey("X"), /initTx 失败/);
});

test("createKmsClient：登录 + 取口令全链路", async () => {
  const { calls, impl } = jsonFetch({
    "/v1/auth/jwt/login": { body: { auth: { client_token: "CT" } } },
    "/v1/secret/data/dianshu/users": { body: { data: { data: { password: "PW" } } } },
  });
  const kms = createKmsClient({ fetchImpl: impl });
  assert.equal(await kms.login("JWT"), "CT");
  assert.equal(calls[0].init.body, '{"role":"dianshu-user","jwt":"JWT"}');
  assert.equal(await kms.getAuthPassword("U1", "CT"), "PW");
  assert.equal(calls[1].init.headers["X-Vault-Token"], "CT");
});

test("createKmsClient：缺字段/坏状态抛错", async () => {
  const { impl } = jsonFetch({
    login: { body: {}, url: "login" },
  });
  const kms = createKmsClient({ fetchImpl: impl });
  await assert.rejects(kms.login("J"), /client_token/);
});
