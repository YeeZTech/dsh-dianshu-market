/**
 * lib/secure-usage.js 单测：ssh 替身驱动的编排语义（v3：host 按次传入、
 * root-only、业务动作前登录态守卫）。
 * Unit tests for secure-usage orchestration (ssh runner stubbed; v3 model:
 * per-call host, root-only, CLI login guard before real work).
 */
import test from "node:test";
import assert from "node:assert/strict";
import {
  APT_LIST_PATH, APT_REPO_LINE, DIANSHU_PKG, DV_PKG,
  createSecureUsage, buildSecureUsageSpecs,
} from "../lib/secure-usage.js";
import { isDenied, SshExecError } from "../lib/ssh-exec.js";

const HOST = "203.0.113.10";

/**
 * ssh 替身：replies = 命令子串 → {stdout,code} 或函数；记录调用与 opts。
 * Stub runner; records commands and per-call opts (host must arrive).
 */
function makeSsh(replies = {}, over = {}) {
  const calls = [];
  const opts = [];
  const find = (cmd) => {
    for (const [key, val] of Object.entries(replies)) if (cmd.includes(key)) return val;
    return null;
  };
  const ssh = {
    calls, opts,
    exec: async (cmd, o = {}) => {
      calls.push(cmd);
      opts.push(o);
      if (isDenied(cmd)) throw new SshExecError(`命令命中安全黑名单，已拒绝执行：${cmd.slice(0, 120)}`);
      if (over.deniedCmd && cmd.includes(over.deniedCmd)) throw new SshExecError(over.deniedCmd);
      const r = find(cmd);
      if (typeof r === "function") return r(cmd);
      return { stdout: r?.stdout ?? "OK-OUT", stderr: r?.stderr ?? "", code: r?.code ?? 0, truncated: false };
    },
    execOk: async (cmd, o = {}) => {
      const out = await ssh.exec(cmd, o);
      if (out.code !== 0) throw new SshExecError(`命令退出码 ${out.code}`, { code: out.code });
      return out;
    },
    loginStart: async (cmd, o = {}) => {
      calls.push(cmd); // 登录命令也算远端动作，便于断言守卫自动拉起重登
      return { sessionId: "SID1", url: "https://sso.dianshudata.com/login?x=1", output: "打开链接", host: o.host, cmd };
    },
    loginSubmit: async (sessionId, code) => ({ output: `提交 ${code} 到 ${sessionId}`, sessionId, code }),
  };
  return ssh;
}

/** 组装工具规格 + 替身（v3 签名：{ssh, getAccount, log}）。 */
function specs(replies, over = {}) {
  const ssh = makeSsh(replies, over);
  const list = buildSecureUsageSpecs({ ssh, getAccount: over.getAccount ?? null });
  return { ssh, byName: Object.fromEntries(list.map((s) => [s.name, s])) };
}
const run = (byName, args) => byName.dianshu_secure_usage.execute({ host: HOST, ...args }, {});

test("模块常量：apt 源与包名", () => {
  assert.equal(APT_LIST_PATH, "/etc/apt/sources.list.d/yeez-tech.list");
  assert.match(APT_REPO_LINE, /^deb \[trusted=yes\] https:\/\/repo\.yeez\.tech stable main$/);
  assert.equal(DIANSHU_PKG, "dianshu-cmd-cli");
  assert.equal(DV_PKG, "datasafebox-cmd-cli");
});

test("缺少 host：统一会话引导语", async () => {
  const { byName } = specs({});
  await assert.rejects(
    () => byName.dianshu_secure_usage.execute({ action: "status" }, {}),
    /缺少 host.*set_ssh_password/s,
  );
});

test("status：四段体检输出（✅/⚠️ 按退出码），host 透传到每次 exec", async () => {
  const { ssh, byName } = specs({
    "dianshu --version": { stdout: "dianshu/1.0.0" },
    "dv --version": { stdout: "dv 1.1.5" },
    "dv auth whoami": { stdout: '{"userNo":"u1"}' },
    "dianshu whoami": { code: 3, stdout: "not logged in" },
  });
  const out = await run(byName, { action: "status" });
  assert.match(out, /✅ dianshu CLI: dianshu\/1\.0\.0/);
  assert.match(out, /✅ dv CLI: dv 1\.1\.5/);
  assert.match(out, /✅ dv 登录态/);
  assert.match(out, /⚠️ dianshu 登录态: 未就绪（退出码 3）/);
  assert.ok(ssh.opts.every((o) => o.host === HOST), "每次远端调用都带 host");
});

test("install：root 直跑 apt（无 sudo），源缺失才写入，只装 dianshu", async () => {
  const { ssh, byName } = specs({
    ["test -f"]: { stdout: "NO" },
    "command -v dianshu": { stdout: "NO" },
  });
  const out = await run(byName, { action: "install" });
  assert.match(out, /dianshu CLI 安装流程/);
  assert.match(out, /已写入软件源/);
  assert.ok(ssh.calls.some((c) => c.includes(APT_REPO_LINE) && c.includes(APT_LIST_PATH)));
  assert.ok(ssh.calls.some((c) => c === "apt-get update -qq"));
  assert.ok(ssh.calls.some((c) => c.includes(`apt-get install -y -qq ${DIANSHU_PKG}`)));
  assert.ok(!ssh.calls.some((c) => c.includes(DV_PKG)), "市场组件 install 不带 dv 包");
  assert.ok(!ssh.calls.some((c) => /\bsudo\b/.test(c)), "root 直跑，不出现 sudo");
});

test("install：源已存在 + CLI 已装 → 全跳过", async () => {
  const { ssh, byName } = specs({
    ["test -f"]: { stdout: "YES" },
    "command -v dianshu": { stdout: "YES" },
  });
  const out = await run(byName, { action: "install" });
  assert.match(out, /软件源已存在/);
  assert.match(out, /已安装，跳过/);
  assert.equal(ssh.calls.filter((c) => c.includes("apt-get install")).length, 0);
});

test("orders：JSON 列表 + 安全级别标注 + 分页切片", async () => {
  const orders = [
    { datasetName: "A", dataSecurityLevel: "SL_SECURED", payStatus: 1, orderCode: "O1" },
    { datasetName: "B", dataSecurityLevel: "SL_PERMISSIVE", payStatus: 1, orderCode: "O2" },
    { datasetName: "C", payStatus: 1, orderCode: "O3" },
  ];
  const { byName } = specs({ "dianshu my-orders": { stdout: JSON.stringify(orders) } });
  const out = await run(byName, { action: "orders", pageSize: 2 });
  assert.match(out, /共 3 条，第 1 页/);
  assert.match(out, /A \[SL_SECURED\].*O1/);
  assert.match(out, /C/);
  const p2 = await run(byName, { action: "orders", pageNo: 2, pageSize: 2 });
  assert.match(p2, /第 2 页/);
  assert.ok(!p2.includes("A ["), "第二页不应重复第一条");
});

test("orders：非 JSON 输出 → 原文截断回显", async () => {
  const { byName } = specs({ "dianshu my-orders": { stdout: "plain table text" } });
  const out = await run(byName, { action: "orders" });
  assert.match(out, /plain table text/);
});

test("download：dataset 必填；--out 转义；.sealed 提示走安全柜导入", async () => {
  const { ssh, byName } = specs({ "dianshu download": { stdout: "已下载 x.sealed 到 /data/out" } });
  await assert.rejects(() => run(byName, { action: "download", dataset: " " }), /dataset 不能为空/);
  const out = await run(byName, { action: "download", dataset: "it's data", outDir: "/tmp/o dir" });
  assert.ok(ssh.calls.some((c) => c.includes(`'it'\\''s data'`) && c.includes(`--out '/tmp/o dir'`)));
  assert.match(out, /数据安全柜.*dv instance import/s);
});

test("download：.enc 密文交付 → 网页解密指引", async () => {
  const { byName } = specs({ "dianshu download": { stdout: "saved file.csv.enc" } });
  const out = await run(byName, { action: "download", dataset: "D" });
  assert.match(out, /\.enc 密文交付/);
});

test("run：dv/dianshu 白名单 + 退出码 3/7 处置提示", async () => {
  const { byName } = specs({ "dv domain list": { stdout: "[]" } });
  await assert.rejects(() => run(byName, { action: "run", command: "ls -la" }), /只接受 dv \/ dianshu/);
  const t3 = specs({ "dv auth whoami": { code: 3, stdout: "please login" } });
  assert.match(await run(t3.byName, { action: "run", command: "dv auth whoami" }), /CLI 未登录/);
  const t7 = specs({ "dv instance import": { code: 7, stdout: "" } });
  assert.match(await run(t7.byName, { action: "run", command: "dv instance import 1 -f x" }), /实例未启动/);
});

test("run：黑名单命令经 ssh 层拒绝", async () => {
  const { byName } = specs({});
  await assert.rejects(() => run(byName, { action: "run", command: "dv domain list; rm -rf /" }), /黑名单/);
});

test("login_start / login_submit 编排（host 透传）", async () => {
  const { ssh, byName } = specs({});
  const start = await run(byName, { action: "login_start" });
  assert.match(start, /https:\/\/sso\.dianshudata\.com/);
  assert.match(start, /sessionId=SID1/);
  assert.equal(ssh.calls[ssh.calls.length - 1], "dianshu login", "start 走 dianshu login");
  await assert.rejects(() => run(byName, { action: "login_submit", sessionId: "SID1" }), /sessionId 与 code/);
  const done = await run(byName, { action: "login_submit", sessionId: "SID1", code: "abc" });
  assert.match(done, /登录完成/);
});

// ── v3 新增：业务动作前的 CLI 登录态守卫 ──────────────────────────
test("守卫：dianshu 登录过期 → 自动发起重登并回指引（不跑业务命令）", async () => {
  const { ssh, byName } = specs({
    "dianshu whoami": { stdout: "✗ 失败,用户未登录或登录失效" },
    "dianshu my-orders": { stdout: "SHOULD-NOT-RUN" },
  });
  const out = await run(byName, { action: "orders" });
  assert.match(out, /已自动发起重新登录/);
  assert.match(out, /未登录或登录已过期/);
  assert.match(out, /sessionId=SID1/);
  assert.ok(!ssh.calls.some((c) => c.includes("my-orders")), "坏状态不带病执行");
  assert.ok(ssh.calls.includes("dianshu login"), "守卫自动拉起两段式登录");
});

test("守卫：dv 登录状态已过期（run dv 命令走 dv 探针）", async () => {
  const { ssh, byName } = specs({
    "dv auth whoami": { stdout: "认证用户名: demo-user\n登录状态: 已过期\n错误: 登录已过期，请使用 'dv auth login' 重新登录。" },
    "dv domain list": { stdout: "SHOULD-NOT-RUN" },
  });
  const out = await run(byName, { action: "run", command: "dv domain list" });
  assert.match(out, /dv CLI 未登录或登录已过期/);
  assert.ok(ssh.calls.includes("dv auth login"), "dv 过期拉 dv auth login");
  assert.ok(!ssh.calls.some((c) => c.includes("domain list")), "过期不跑业务命令");
});

test("守卫：CLI 登录账户与主站不一致 → 指引重登并报名字", async () => {
  const { byName } = specs(
    { "dianshu whoami": { stdout: "用户名: someone-else" } },
    { getAccount: async () => ({ dsUserNo: "zhyyao-4622" }) },
  );
  const out = await run(byName, { action: "orders" });
  assert.match(out, /登录的是「someone-else」，与当前典枢账户不一致/);
});

test("守卫：账户一致（宽松匹配）→ 放行执行 orders", async () => {
  const { byName } = specs(
    {
      "dianshu whoami": { stdout: "用户名: ZHYYAO-4622" },
      "dianshu my-orders": { stdout: JSON.stringify([{ datasetName: "A", orderCode: "O1", payStatus: 1 }]) },
    },
    { getAccount: async () => ({ dsUserNo: "zhyyao-4622" }) },
  );
  const out = await run(byName, { action: "orders" });
  assert.match(out, /A .*O1/);
});

test("守卫：status/install/login_* 不受守卫拦截（坏状态也能体检）", async () => {
  const { byName } = specs({ "dianshu whoami": { stdout: "✗ 失败,用户未登录或登录失效", code: 3 } });
  const out = await run(byName, { action: "status" });
  assert.match(out, /⚠️ dianshu 登录态: 未就绪（退出码 3）/);
});

test("未知 action → 枚举提示", async () => {
  const { byName } = specs({});
  await assert.rejects(() => run(byName, { action: "wat" }), /status\|install\|login_start/);
});

// ── createSecureUsage 直测：解析器 ────────────────────────────────
test("parseJsonLoose：裸 JSON / 尾段 JSON / 非 JSON", () => {
  const usage = createSecureUsage({ ssh: makeSsh({}) });
  assert.deepEqual(usage.parseJsonLoose('{"a":1}'), { a: 1 });
  assert.deepEqual(usage.parseJsonLoose('日志行\n[1,2]'), [1, 2]);
  assert.equal(usage.parseJsonLoose("no json here"), null);
});

test("0.9.10：user 参数并入 host 串传给 ssh；已有前缀不重复拼", async () => {
  const { ssh, byName } = specs({ "dianshu my-orders": { stdout: '{"data":[]}' } });
  await run(byName, { action: "orders", user: "ubuntu" });
  assert.equal(ssh.opts.at(-1).host, `ubuntu@${HOST}`, "user 合并进 spec 串");
  await run(byName, { action: "orders", host: "ops@1.2.3.4" });
  assert.equal(ssh.opts.at(-1).host, "ops@1.2.3.4", "显式前缀原样透传");
  await run(byName, { action: "orders", host: "1.2.3.4", user: "admin" });
  assert.equal(ssh.opts.at(-1).host, "admin@1.2.3.4");
  await run(byName, { action: "orders" });
  assert.equal(ssh.opts.at(-1).host, HOST, "缺省不带用户前缀（runner 默认 root）");
});
