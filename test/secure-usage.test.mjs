/**
 * lib/secure-usage.js 单测：ssh 替身驱动的编排语义。
 * Unit tests for secure-usage orchestration (ssh runner stubbed).
 */
import test from "node:test";
import assert from "node:assert/strict";
import {
  APT_LIST_PATH, APT_REPO_LINE, DIANSHU_PKG, DV_PKG,
  createSecureUsage, buildSecureUsageSpecs,
} from "../lib/secure-usage.js";
import { isDenied, SshExecError } from "../lib/ssh-exec.js";

/**
 * ssh 替身：replies = 命令子串 → {stdout,code} 或函数；记录 exec/runSudo 调用。
 */
function makeSsh(replies = {}, over = {}) {
  const calls = [];
  const sudoCalls = [];
  const find = (cmd) => {
    for (const [key, val] of Object.entries(replies)) if (cmd.includes(key)) return val;
    return null;
  };
  const ssh = {
    calls, sudoCalls,
    isConfigured: () => over.configured ?? true,
    exec: async (cmd) => {
      calls.push(cmd);
      if (isDenied(cmd)) throw new SshExecError(`命令命中安全黑名单，已拒绝执行：${cmd.slice(0, 120)}`);
      const r = find(cmd);
      if (typeof r === "function") return r(cmd);
      return { stdout: r?.stdout ?? "OK-OUT", stderr: r?.stderr ?? "", code: r?.code ?? 0, truncated: false };
    },
    execOk: async (cmd) => {
      const out = await ssh.exec(cmd);
      if (out.code !== 0) throw new SshExecError(`命令退出码 ${out.code}`, { code: out.code });
      return out;
    },
    runSudo: async (cmd) => { sudoCalls.push(cmd); return { stdout: "sudo-ok", stderr: "", code: 0 }; },
    loginStart: async () => ({ sessionId: "SID1", url: "https://sso.dianshudata.com/login?x=1", output: "打开链接" }),
    loginSubmit: async () => ({ output: "登录成功" }),
  };
  return ssh;
}

function specs(replies, over = {}) {
  const ssh = makeSsh(replies, over);
  const list = buildSecureUsageSpecs({ ssh, getSshInfo: () => ({ host: "ubuntu@10.10.10.52" }) });
  return { ssh, byName: Object.fromEntries(list.map((s) => [s.name, s])) };
}

test("模块常量：apt 源与包名", () => {
  assert.equal(APT_LIST_PATH, "/etc/apt/sources.list.d/yeez-tech.list");
  assert.match(APT_REPO_LINE, /^deb \[trusted=yes\] https:\/\/repo\.yeez\.tech stable main$/);
  assert.equal(DIANSHU_PKG, "dianshu-cmd-cli");
  assert.equal(DV_PKG, "datasafebox-cmd-cli");
});

test("status：四段体检输出（✅/⚠️ 按退出码）", async () => {
  const { byName } = specs({
    "dianshu --version": { stdout: "dianshu/1.0.0" },
    "dv --version": { stdout: "dv 1.1.5" },
    "dv auth whoami": { stdout: '{"userNo":"u1"}' },
    "dianshu whoami": { code: 3, stdout: "not logged in" },
  });
  const out = await byName.dianshu_secure_usage.execute({ action: "status" }, {});
  assert.match(out, /✅ dianshu CLI: dianshu\/1\.0\.0/);
  assert.match(out, /✅ dv CLI: dv 1\.1\.5/);
  assert.match(out, /✅ dv 登录态/);
  assert.match(out, /⚠️ dianshu 登录态: 未就绪（退出码 3）/);
});

test("install：源缺失才写入 + apt update + 只装 dianshu（市场组件）", async () => {
  const { ssh, byName } = specs({
    ["test -f"]: { stdout: "NO" },
    "command -v dianshu": { stdout: "NO" },
  });
  const out = await byName.dianshu_secure_usage.execute({ action: "install" }, {});
  assert.match(out, /已写入软件源/);
  assert.ok(ssh.sudoCalls.some((c) => c.includes(APT_REPO_LINE) && c.includes(APT_LIST_PATH)));
  assert.ok(ssh.sudoCalls.some((c) => c === "apt-get update -qq"));
  assert.ok(ssh.sudoCalls.some((c) => c.includes(`apt-get install -y -qq ${DIANSHU_PKG}`)));
  assert.ok(!ssh.sudoCalls.some((c) => c.includes(DV_PKG)), "市场组件 install 不带 dv 包");
});

test("install：源已存在 + CLI 已装 → 全跳过", async () => {
  const { ssh, byName } = specs({
    ["test -f"]: { stdout: "YES" },
    "command -v dianshu": { stdout: "YES" },
  });
  const out = await byName.dianshu_secure_usage.execute({ action: "install" }, {});
  assert.match(out, /软件源已存在/);
  assert.match(out, /已安装，跳过/);
  assert.equal(ssh.sudoCalls.filter((c) => c.includes("install")).length, 0);
});

test("orders：JSON 列表 + 安全级别标注 + 分页切片", async () => {
  const orders = [
    { datasetName: "A", dataSecurityLevel: "SL_SECURED", payStatus: 1, orderCode: "O1" },
    { datasetName: "B", dataSecurityLevel: "SL_PERMISSIVE", payStatus: 1, orderCode: "O2" },
    { datasetName: "C", payStatus: 1, orderCode: "O3" },
  ];
  const { byName } = specs({ "dianshu my-orders": { stdout: JSON.stringify(orders) } });
  const out = await byName.dianshu_secure_usage.execute({ action: "orders", pageSize: 2 }, {});
  assert.match(out, /共 3 条，第 1 页/);
  assert.match(out, /A \[SL_SECURED\].*O1/);
  assert.match(out, /C/);
  const p2 = await byName.dianshu_secure_usage.execute({ action: "orders", pageNo: 2, pageSize: 2 }, {});
  assert.match(p2, /第 2 页/);
  assert.ok(!p2.includes("A ["), "第二页不应重复第一条");
});

test("orders：非 JSON 输出 → 原文截断回显", async () => {
  const { byName } = specs({ "dianshu my-orders": { stdout: "plain table text" } });
  const out = await byName.dianshu_secure_usage.execute({ action: "orders" }, {});
  assert.match(out, /plain table text/);
});

test("download：dataset 必填；--out 转义；.sealed 提示走安全柜导入", async () => {
  const { ssh, byName } = specs({ "dianshu download": { stdout: "已下载 x.sealed 到 /data/out" } });
  await assert.rejects(() => byName.dianshu_secure_usage.execute({ action: "download", dataset: " " }, {}), /dataset 不能为空/);
  const out = await byName.dianshu_secure_usage.execute({ action: "download", dataset: "it's data", outDir: "/tmp/o dir" }, {});
  assert.ok(ssh.calls.some((c) => c.includes(`'it'\\''s data'`) && c.includes(`--out '/tmp/o dir'`)));
  assert.match(out, /数据安全柜.*dv instance import/s);
});

test("download：.enc 密文交付 → 网页解密指引", async () => {
  const { byName } = specs({ "dianshu download": { stdout: "saved file.csv.enc" } });
  const out = await byName.dianshu_secure_usage.execute({ action: "download", dataset: "D" }, {});
  assert.match(out, /\.enc 密文交付/);
});

test("run：dv/dianshu 白名单 + 退出码 3/7 处置提示", async () => {
  const { byName } = specs({ "dv domain list": { stdout: "[]" } });
  await assert.rejects(() => byName.dianshu_secure_usage.execute({ action: "run", command: "ls -la" }, {}), /只接受 dv \/ dianshu/);
  const t3 = specs({ "dv auth whoami": { code: 3, stdout: "please login" } });
  assert.match(await t3.byName.dianshu_secure_usage.execute({ action: "run", command: "dv auth whoami" }, {}), /CLI 未登录/);
  const t7 = specs({ "dv instance import": { code: 7, stdout: "" } });
  assert.match(await t7.byName.dianshu_secure_usage.execute({ action: "run", command: "dv instance import 1 -f x" }, {}), /实例未启动/);
});

test("run：黑名单命令经 ssh 层拒绝", async () => {
  const { byName } = specs({});
  await assert.rejects(() => byName.dianshu_secure_usage.execute({ action: "run", command: "dv domain list; rm -rf /" }, {}), /黑名单/);
});

test("login_start / login_submit 编排", async () => {
  const { byName } = specs({});
  const start = await byName.dianshu_secure_usage.execute({ action: "login_start" }, {});
  assert.match(start, /https:\/\/sso\.dianshudata\.com/);
  assert.match(start, /sessionId=SID1/);
  await assert.rejects(() => byName.dianshu_secure_usage.execute({ action: "login_submit", sessionId: "SID1" }, {}), /sessionId 与 code/);
  const done = await byName.dianshu_secure_usage.execute({ action: "login_submit", sessionId: "SID1", code: "abc" }, {});
  assert.match(done, /登录完成/);
});

test("未配置服务器：所有 action 统一报配置指引", async () => {
  const { byName } = specs({}, { configured: false });
  await assert.rejects(() => byName.dianshu_secure_usage.execute({ action: "status" }, {}), /dsboxCmdHost.*ubuntu@10\.10\.10\.52/s);
});

test("未知 action → 枚举提示", async () => {
  const { byName } = specs({});
  await assert.rejects(() => byName.dianshu_secure_usage.execute({ action: "wat" }, {}), /status\|install\|login_start/);
});
