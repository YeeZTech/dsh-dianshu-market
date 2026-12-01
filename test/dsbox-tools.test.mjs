/**
 * lib/dsbox-tools.js 单测：6 个 dsbox_* 工具的编排语义。
 * Unit tests for the safe-box tool specs (stubs only, no network/ssh).
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildDsboxToolSpecs } from "../lib/dsbox-tools.js";

function makeStubs() {
  const client = {
    // stub 形状 = 2026-12-01 真机冒烟抓包（accountBalance/isArrears/authUserName/phone）。
    balance: async () => ({ accountBalance: 88.5 }),
    arrearsOverview: async () => ({ isArrears: false, balance: 88.5, creditLimit: 500, isDangerous: true, inGrace: true, graceEndTime: "2026-12-31 00:00:00", isPaused: false, latestBill: null, owedInstances: ["i-1", "i-2"] }),
    userInfo: async () => ({ userName: "Y-Y-D", authUserName: "zhyyao-4622", phone: "192****00", email: null }),
    accountRecords: async ({ pageNo, pageSize }) => ({
      data: [{ payCode: "P1", amount: "10.00", status: 1, createTime: "2026-11-30 10:00:00", recordType: "PAY" }],
      page: { pageNo, pageSize, count: 1, totalPage: 1 },
    }),
    payDetail: async (code) => ({ payCode: code, amount: "10.00", status: 1 }),
    orderQuery: async (code) => ({ orderCode: code, status: 1 }),
    applyFiles: async () => [{ fileName: "exp.csv", status: 2 }],
    billDownload: async () => ({ pdf: new Uint8Array([1, 2, 3]) }),
  };
  const tokens = { read: async () => "MAIN-JWT", set: async () => {}, clear: async () => {} };
  const sshTokens = { read: async () => "", set: async () => {}, clear: async () => {} };
  const ssh = {
    calls: [],
    isConfigured: () => true,
    exec: async (cmd, opts) => { ssh.calls.push(cmd); return { stdout: "OK-OUT", stderr: "", code: 0, truncated: false }; },
    execOk: async (cmd, opts) => { ssh.calls.push(cmd); return { stdout: "OK-OUT", stderr: "" }; },
    runSudo: async (cmd) => { ssh.calls.push("SUDO:" + cmd); return { stdout: "installed", stderr: "" }; },
    loginStart: async () => ({ sessionId: "S1", url: "https://sso.example/login", output: "open url" }),
    loginSubmit: async () => ({ output: "login done" }),
  };
  return { client, tokens, ssh, sshTokens };
}

function build(extra = {}) {
  const stubs = makeStubs();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dsbox-test-"));
  const specs = buildDsboxToolSpecs({
    ...stubs,
    getSshInfo: () => ({ host: "ubuntu@10.10.10.52" }),
    getOutputDir: () => tmp,
    ...extra,
  });
  const byName = Object.fromEntries(specs.map((s) => [s.name, s]));
  return { specs, byName, stubs, tmp };
}

test("6 个工具名契约", () => {
  const { specs } = build();
  assert.deepEqual(specs.map((s) => s.name).sort(), [
    "dsbox_account", "dsbox_bill", "dsbox_config", "dsbox_dv", "dsbox_order", "dsbox_records",
  ]);
});

test("未登录主站 token：dsbox_account 抛「未登录典枢」", async () => {
  const { byName } = build({ tokens: { read: async () => "" } });
  await assert.rejects(() => byName.dsbox_account.execute({}, {}), /未登录典枢/);
});

test("dsbox_account：三段拼装 + 单段失败降级不整体崩", async () => {
  const { byName } = build({
    client: { ...makeStubs().client, arrearsOverview: async () => { throw new Error("602 欠费停服"); } },
  });
  const out = await byName.dsbox_account.execute({}, {});
  assert.match(out, /可用余额: 88\.50 元/);
  assert.match(out, /获取失败: 602 欠费停服/);
  assert.match(out, /典枢号: zhyyao-4622/);
  assert.match(out, /手机号: 192\*\*\*\*00/);
});

test("dsbox_account：真机字段形状全渲染（欠费总览各分支）", async () => {
  const { byName } = build();
  const out = await byName.dsbox_account.execute({}, {});
  assert.match(out, /可用余额: 88\.50 元/);
  assert.match(out, /欠费状态: 正常/);
  assert.match(out, /信用额度: 500\.00 元/);
  assert.match(out, /风险提示/);
  assert.match(out, /宽限期: 至 2026-12-31/);
  assert.match(out, /欠费实例: 2 个/);
});

test("dsbox_records：列表页 + payCode 详情分支", async () => {
  const { byName } = build();
  const list = await byName.dsbox_records.execute({ pageNo: 1, pageSize: 10 }, {});
  assert.match(list, /共 1 条/);
  assert.match(list, /P1/);
  const detail = await byName.dsbox_records.execute({ payCode: "PX" }, {});
  assert.match(detail, /支付详情 PX/);
});

test("dsbox_order：两码都缺 → 抛错；applyCode 列文件", async () => {
  const { byName } = build();
  await assert.rejects(() => byName.dsbox_order.execute({}, {}), /orderCode 或 applyCode/);
  const out = await byName.dsbox_order.execute({ applyCode: "A1" }, {});
  assert.match(out, /exp\.csv/);
});

test("dsbox_bill：非法月份拒绝；合法落盘 PDF", async () => {
  const { byName, tmp } = build();
  await assert.rejects(() => byName.dsbox_bill.execute({ billingMonth: "202611" }, {}), /YYYY-MM/);
  const out = await byName.dsbox_bill.execute({ billingMonth: "2026-11" }, {});
  assert.match(out, /已保存/);
  const file = path.join(tmp, "dsbox-bills", "dsbox-bill-2026-11.pdf");
  assert.equal(fs.readFileSync(file).length, 3);
});

test("dsbox_dv(run)：只读直跑；写操作需 confirm；非 dv 命令拒绝", async () => {
  const { byName, stubs } = build();
  const out = await byName.dsbox_dv.execute({ action: "run", command: "dv domain list --format json" }, {});
  assert.match(out, /退出码 0/);
  assert.deepEqual(stubs.ssh.calls, ["dv domain list --format json"]);
  await assert.rejects(
    () => byName.dsbox_dv.execute({ action: "run", command: "dv domain create -n x" }, {}),
    /写操作.*confirm/s,
  );
  await assert.rejects(() => byName.dsbox_dv.execute({ action: "run", command: "ls -la" }, {}), /只接受 dv 命令/);
});

test("dsbox_dv(run)：退出码 3/7 附处置提示", async () => {
  const ssh3 = { ...makeStubs().ssh, exec: async () => ({ stdout: "", stderr: "", code: 3, truncated: false }) };
  const { byName } = build({ ssh: ssh3 });
  assert.match(await byName.dsbox_dv.execute({ action: "run", command: "dv domain list" }, {}), /dv 未登录/);
  const ssh7 = { ...makeStubs().ssh, exec: async () => ({ stdout: "", stderr: "", code: 7, truncated: false }) };
  const t7 = build({ ssh: ssh7 });
  assert.match(await t7.byName.dsbox_dv.execute({ action: "run", command: "dv instance import 1 -f x", confirm: true }, {}), /实例未启动/);
});

test("dsbox_dv(login_start/submit/install/status)", async () => {
  const { byName, stubs } = build();
  const start = await byName.dsbox_dv.execute({ action: "login_start" }, {});
  assert.match(start, /https:\/\/sso\.example\/login/);
  assert.match(start, /sessionId=S1/);
  await assert.rejects(() => byName.dsbox_dv.execute({ action: "login_submit", sessionId: "" }, {}), /sessionId/);
  await byName.dsbox_dv.execute({ action: "login_submit", sessionId: "S1", code: "abc" }, {});
  await byName.dsbox_dv.execute({ action: "install" }, {});
  assert.ok(stubs.ssh.calls.some((c) => c.startsWith("SUDO:") && c.includes("datasafebox-cmd-cli")));
  const st = await byName.dsbox_dv.execute({ action: "status" }, {});
  assert.match(st, /退出码 0/);
});

test("dsbox_dv：ssh 未接线 → 明确配置指引", async () => {
  const { byName } = build({ ssh: null });
  await assert.rejects(() => byName.dsbox_dv.execute({ action: "run", command: "dv domain list" }, {}), /未配置/);
});

test("dsbox_config：status 汇总 + set_ssh_password 落库且绝不回显", async () => {
  const setCalls = [];
  const { byName } = build({
    sshTokens: { read: async () => "pw", set: async (v) => setCalls.push(v), clear: async () => {} },
  });
  const st = await byName.dsbox_config.execute({ action: "status" }, {});
  assert.match(st, /SSH 密码：已保存/);
  assert.match(st, /ubuntu@10\.10\.10\.52/);
  assert.ok(!st.includes("pw"), "状态输出绝不回显密码");
  await byName.dsbox_config.execute({ action: "set_ssh_password", sshPassword: "NEWPW" }, {});
  assert.deepEqual(setCalls, ["NEWPW"]);
  await assert.rejects(() => byName.dsbox_config.execute({ action: "set_ssh_password", sshPassword: " " }, {}), /不能为空/);
});
