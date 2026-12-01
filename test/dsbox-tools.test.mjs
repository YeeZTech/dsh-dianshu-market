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
  // v0.9.9：SSH 密码按主机存（host→pw），不再依赖单主机配置。
  const pwBook = new Map();
  const sshPasswords = {
    read: (host) => Promise.resolve(pwBook.get(host) ?? ""),
    set: (host, pw) => { pwBook.set(host, pw); return Promise.resolve(); },
    clear: (host) => { pwBook.delete(host); return Promise.resolve(); },
    hosts: () => Promise.resolve([...pwBook.keys()]),
    hasLegacy: () => Promise.resolve(false),
    pwBook,
  };
  const ssh = {
    calls: [],
    opts: [],
    exec: async (cmd, o = {}) => {
      ssh.calls.push(cmd);
      ssh.opts.push(o);
      // dv 登录态探针默认健康（守卫放行；专项测试单独覆盖坏状态）。
      if (cmd.includes("dv auth whoami")) return { stdout: "认证用户名: zhyyao-4622\n登录状态: 正常", stderr: "", code: 0, truncated: false };
      return { stdout: "OK-OUT", stderr: "", code: 0, truncated: false };
    },
    execOk: async (cmd, o = {}) => {
      const out = await ssh.exec(cmd, o);
      if (out.code !== 0) throw new Error(`命令退出码 ${out.code}`);
      return out;
    },
    loginStart: async (cmd, o = {}) => { ssh.calls.push(cmd); return { sessionId: "S1", url: "https://sso.example/login", output: "open url", host: o.host }; },
    loginSubmit: async (sid, code) => ({ output: `login done ${sid}/${code}` }),
  };
  return { client, tokens, ssh, sshPasswords };
}

function build(extra = {}) {
  const stubs = makeStubs();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dsbox-test-"));
  const specs = buildDsboxToolSpecs({
    ...stubs,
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

const DV_HOST = "203.0.113.10";

test("dsbox_dv(run)：root 直跑（无 sudo）；写操作需 confirm；非 dv 命令拒绝；host 必填且透传", async () => {
  const { byName, stubs } = build();
  await assert.rejects(
    () => byName.dsbox_dv.execute({ action: "run", command: "dv domain list" }, {}),
    /缺少 host/,
  );
  const out = await byName.dsbox_dv.execute({ action: "run", command: "dv domain list --format json", host: DV_HOST }, {});
  assert.match(out, /退出码 0/);
  assert.ok(stubs.ssh.calls.includes("dv domain list --format json"));
  assert.ok(!stubs.ssh.calls.some((c) => /\bsudo\b/.test(c)), "root 直跑，不出现 sudo");
  assert.ok(stubs.ssh.opts.every((o) => !o || o.host === undefined || o.host === DV_HOST));
  await assert.rejects(
    () => byName.dsbox_dv.execute({ action: "run", command: "dv domain create -n x", host: DV_HOST }, {}),
    /写操作.*confirm/s,
  );
  await assert.rejects(() => byName.dsbox_dv.execute({ action: "run", command: "ls -la", host: DV_HOST }, {}), /只接受 dv 命令/);
});

test("dsbox_dv(run)：退出码 3/7 附处置提示", async () => {
  const mk = (code) => {
    const ssh = { ...makeStubs().ssh, exec: async (cmd, o) => (cmd.includes("dv auth whoami")
      ? { stdout: "认证用户名: zhyyao-4622\n登录状态: 正常", stderr: "", code: 0, truncated: false }
      : { stdout: "", stderr: "", code, truncated: false }) };
    return build({ ssh });
  };
  assert.match(await mk(3).byName.dsbox_dv.execute({ action: "run", command: "dv domain list", host: DV_HOST }, {}), /dv 未登录/);
  assert.match(await mk(7).byName.dsbox_dv.execute({ action: "run", command: "dv instance start d1", confirm: true, host: DV_HOST }, {}), /实例未启动/);
});

test("dsbox_dv(run)：写命令前守卫探登录态，过期自动拉起重登", async () => {
  const ssh = {
    ...makeStubs().ssh,
    exec: async (cmd, o) => {
      ssh.calls.push(cmd);
      if (cmd.includes("dv auth whoami")) return { stdout: "认证用户名: someone-else\n登录状态: 正常", stderr: "", code: 0, truncated: false };
      return { stdout: "OK-OUT", stderr: "", code: 0, truncated: false };
    },
  };
  const { byName } = build({ ssh, getAccount: async () => ({ dsUserNo: "zhyyao-4622" }) });
  const out = await byName.dsbox_dv.execute({ action: "run", command: "dv domain create -n x", confirm: true, host: DV_HOST }, {});
  assert.match(out, /与当前典枢账户不一致/);
  assert.match(out, /已自动发起重新登录/);
  assert.ok(ssh.calls.includes("dv auth login"), "守卫自动拉起 dv auth login");
  assert.ok(!ssh.calls.includes("dv domain create -n x"), "坏状态不带病执行");
});

test("dsbox_dv(login_start/submit/install/status)", async () => {
  const { byName, stubs } = build();
  const start = await byName.dsbox_dv.execute({ action: "login_start", host: DV_HOST }, {});
  assert.match(start, /https:\/\/sso\.example\/login/);
  assert.match(start, /sessionId=S1/);
  assert.ok(stubs.ssh.calls.includes("dv auth login"), "root 直跑登录命令");
  await assert.rejects(() => byName.dsbox_dv.execute({ action: "login_submit", sessionId: "", host: DV_HOST }, {}), /sessionId/);
  const done = await byName.dsbox_dv.execute({ action: "login_submit", sessionId: "S1", code: "abc", host: DV_HOST }, {});
  assert.match(done, /login done S1\/abc/);
  await byName.dsbox_dv.execute({ action: "install", host: DV_HOST }, {});
  assert.ok(stubs.ssh.calls.some((c) => c.includes("apt-get install -y -qq datasafebox-cmd-cli") && !c.includes("sudo")));
  const st = await byName.dsbox_dv.execute({ action: "status", host: DV_HOST }, {});
  assert.match(st, /dv 通道状态（203\.0\.113\.10）/);
});

test("dsbox_dv：ssh 未接线 → 明确配置指引", async () => {
  const { byName } = build({ ssh: null });
  await assert.rejects(() => byName.dsbox_dv.execute({ action: "run", command: "dv domain list", host: DV_HOST }, {}), /SSH 执行能力/);
});

test("dsbox_config：status 汇总 + set_ssh_password 按主机落库且绝不回显", async () => {
  const { byName, stubs } = build();
  const st0 = await byName.dsbox_config.execute({ action: "status" }, {});
  assert.match(st0, /已保存 SSH 密码的服务器：（无）/);
  await assert.rejects(() => byName.dsbox_config.execute({ action: "set_ssh_password", sshPassword: "x" }, {}), /缺少 host/);
  const msg = await byName.dsbox_config.execute({ action: "set_ssh_password", host: DV_HOST, sshPassword: "NEWPW" }, {});
  assert.match(msg, /SSH 密码已保存（主机 203\.0\.113\.10/);
  assert.equal(stubs.sshPasswords.pwBook.get(DV_HOST), "NEWPW");
  const st = await byName.dsbox_config.execute({ action: "status" }, {});
  assert.match(st, /203\.0\.113\.10/);
  assert.ok(!st.includes("NEWPW"), "状态输出绝不回显密码");
  await assert.rejects(() => byName.dsbox_config.execute({ action: "set_ssh_password", host: DV_HOST, sshPassword: " " }, {}), /不能为空/);
});

test("0.9.10：dsbox_dv 的 user 参数并入 host 串（ubuntu@IP）", async () => {
  const { byName, stubs } = build();
  await byName.dsbox_dv.execute({ action: "run", host: DV_HOST, user: "ubuntu", command: "dv domain list" }, {});
  const last = stubs.ssh.opts.at(-1);
  assert.equal(last.host, `ubuntu@${DV_HOST}`, "user 合并进 spec 串");
});
