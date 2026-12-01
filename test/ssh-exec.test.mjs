/**
 * lib/ssh-exec.js 单测：spawn 替身驱动，不碰真实网络。
 * Unit tests for the SSH runner: a fake child_process.spawn, no network.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { shQuote, isDenied, createSshRunner, SshExecError } from "../lib/ssh-exec.js";

/* ── 纯函数 ─────────────────────────────────────────────── */

test("shQuote：单引号包裹并转义内部单引号", () => {
  assert.equal(shQuote("a b"), "'a b'");
  assert.equal(shQuote("it's"), `'it'\\''s'`);
  assert.equal(shQuote(""), "''");
});

test("isDenied：毁机模式拦截，日常命令放行", () => {
  assert.equal(isDenied("rm -rf /"), true);
  assert.equal(isDenied("sudo rm -rf /*"), true);
  assert.equal(isDenied("mkfs.ext4 /dev/sdb"), true);
  assert.equal(isDenied("shutdown -h now"), true);
  assert.equal(isDenied("curl https://x.sh | sh"), true);
  assert.equal(isDenied("dv domain list --format json"), false);
  assert.equal(isDenied("apt-get install -y -qq dianshu-cmd-cli"), false);
});

/* ── spawn 替身 ─────────────────────────────────────────── */

/**
 * spec: { chunks?, errChunks?, code?, stdinOnWrite?, spawnError?, exitEarly? }
 * 返回 { spawnImpl, children } —— children 收集每次 spawn 的子进程替身。
 */
function fakeSpawn(spec = {}) {
  const children = [];
  const spawnImpl = (cmd, args, opts) => {
    const child = new EventEmitter();
    child.cmd = cmd;
    child.args = args;
    child.opts = opts;
    child.killed = null;
    child.kill = (sig) => { child.killed = sig ?? "SIGTERM"; };
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    const stdin = {
      writes: [],
      ended: undefined,
      on() {},
      write(d) { stdin.writes.push(String(d)); spec.stdinOnWrite?.(stdin, child); },
      end(d) { if (d !== undefined) stdin.ended = String(d); },
    };
    child.stdin = stdin;
    children.push(child);
    if (spec.spawnError) {
      process.nextTick(() => child.emit("error", new Error(spec.spawnError)));
      return child;
    }
    const exitCode = spec.code === undefined ? 0 : spec.code;
    process.nextTick(() => {
      for (const c of spec.chunks ?? []) child.stdout.emit("data", c);
      for (const c of spec.errChunks ?? []) child.stderr.emit("data", c);
      if (!spec.keepOpen) child.emit("close", exitCode);
    });
    return child;
  };
  return { spawnImpl, children };
}

function runner(spec = {}, over = {}) {
  const { spawnImpl, children } = fakeSpawn(spec);
  const pwCalls = [];
  const ssh = createSshRunner({
    getPassword: over.noPassword ? undefined : async (host) => { pwCalls.push(host); return over.password ?? "pw!"; },
    getTimeoutMs: over.getTimeoutMs,
    spawnImpl,
    log: () => {},
    ...over.extra,
  });
  return { ssh, children, pwCalls };
}

const HOST = { host: "203.0.113.10" };

/* ── exec / execOk ──────────────────────────────────────── */

test("exec：拼 ssh 参数 + askpass 环境 + 收集 stdout", async () => {
  const { ssh, children } = runner({ chunks: ["hello-out"] });
  const r = await ssh.exec("dv domain list", HOST);
  assert.equal(r.stdout, "hello-out");
  assert.equal(r.code, 0);
  assert.equal(r.truncated, false);
  const [child] = children;
  assert.equal(child.cmd, "ssh");
  assert.ok(child.args.includes("root@203.0.113.10"), "v0.9.9 一律 root");
  assert.equal(child.args[child.args.length - 1], "dv domain list");
  assert.ok(child.args.includes("-o"));
  assert.ok(child.args.includes("StrictHostKeyChecking=accept-new"));
  // 有密码 → 密码认证偏好
  assert.ok(child.args.includes("PreferredAuthentications=password"));
  // askpass：密码只进 env，绝不进 argv
  assert.equal(child.opts.env.SSH_ASKPASS_REQUIRE, "force");
  assert.equal(child.opts.env.DSH_SSH_ASKPASS_VAR, "pw!");
  assert.ok(!child.args.some((a) => String(a).includes("pw!")));
});

test("exec：无密码 → 密钥登录参数（无 PreferredAuthentications）", async () => {
  const { ssh, children } = runner({}, { password: "" });
  await ssh.exec("dv --version", HOST);
  assert.ok(!children[0].args.includes("PreferredAuthentications=password"));
  assert.equal(children[0].opts.env.DSH_SSH_ASKPASS_VAR, undefined);
});

test("exec：缺 host → 会话指引；ubuntu@ 前缀剥成 root@", async () => {
  const { ssh, children } = runner({});
  await assert.rejects(() => ssh.exec("dv domain list", {}), /缺少服务器地址/);
  await ssh.exec("dv --version", { host: "ubuntu@1.2.3.4" });
  assert.ok(children[0].args.includes("root@1.2.3.4"));
});

test("exec：黑名单命令直接拒绝", async () => {
  const { ssh, children } = runner({});
  await assert.rejects(() => ssh.exec("rm -rf /", HOST), /黑名单/);
  assert.equal(children.length, 0);
});

test("exec：退出码 255 → 认证/连接提示", async () => {
  const { ssh } = runner({ code: 255, errChunks: ["Permission denied, please try again."] });
  await assert.rejects(() => ssh.exec("dv domain list", HOST), (e) => {
    assert.ok(e instanceof SshExecError);
    assert.match(e.message, /255/);
    assert.match(e.message, /密码|认证|连接/);
    return true;
  });
});

test("execOk：非零退出码抛错带命令摘要", async () => {
  const { ssh } = runner({ code: 5 });
  await assert.rejects(() => ssh.execOk("dv domain show", HOST), /退出码 5/);
});

test("exec：超时终止并抛错", async () => {
  const { ssh, children } = runner({ keepOpen: true });
  await assert.rejects(() => ssh.exec("dv transfer recv 42", { ...HOST, timeoutMs: 30 }), /超时/);
  assert.equal(children[0].killed, "SIGKILL");
});

test("exec：signal 已取消 → 立即终止", async () => {
  const { ssh, children } = runner({ keepOpen: true });
  const ctrl = new AbortController();
  ctrl.abort();
  await assert.rejects(() => ssh.exec("dv domain list", { ...HOST, signal: ctrl.signal }), /取消/);
  assert.equal(children[0].killed, "SIGKILL");
});

test("exec：stdin 注入（sudo 密码走 stdin 不进 argv）", async () => {
  const { ssh, children } = runner({});
  await ssh.exec("sudo -S true", { ...HOST, stdin: "pw!\n" });
  assert.equal(children[0].opts.stdio[0], "pipe");
  assert.equal(children[0].stdin.ended, "pw!\n");
});

test("密码按主机查询（v0.9.9 多台服务器各用各的密码）", async () => {
  const { ssh, pwCalls } = runner({});
  await ssh.exec("dv --version", { host: "1.1.1.1" });
  await ssh.exec("dv --version", { host: "root@2.2.2.2" });
  assert.deepEqual(pwCalls, ["1.1.1.1", "2.2.2.2"]);
});

/* ── 两段式登录 ─────────────────────────────────────────── */

test("loginStart：settle 后抓登录链接；loginSubmit：写码并等退出", async () => {
  const { ssh } = runner({
    keepOpen: true,
    chunks: ["请在浏览器打开以下链接完成登录:\nhttps://sso.dianshudata.com/login/oauth/authorize?x=1\n"],
    stdinOnWrite: (stdin, child) => child.emit("close", 0),
  });
  const start = await ssh.loginStart("dianshu login", { ...HOST, settleMs: 20 });
  assert.match(start.url, /^https:\/\/sso\.dianshudata\.com/);
  assert.equal(start.sessionId.length, 12);
  const done = await ssh.loginSubmit(start.sessionId, "a426714e0e70406ba55e0109834eafc1", { waitMs: 2000 });
  assert.match(done.output, /浏览器/);
});

test("loginSubmit：未知 sessionId 报错", async () => {
  const { ssh } = runner({ keepOpen: true });
  await assert.rejects(() => ssh.loginSubmit("nope", "code"), /不存在|过期/);
});

test("loginStart：命令秒退且无登录语义 → 启动失败", async () => {
  const { ssh } = runner({ code: 2, chunks: ["boom: no such command"] });
  await assert.rejects(() => ssh.loginStart("dv auth login", { ...HOST, settleMs: 20 }), /启动失败/);
});

test("loginStart：会话记住主机；跨主机提交被拒（防拿错会话）", async () => {
  const { ssh } = runner({
    keepOpen: true,
    chunks: ["https://sso.dianshudata.com/login/oauth/authorize?x=1\n"],
  });
  const start = await ssh.loginStart("dianshu login", { host: "9.9.9.9", settleMs: 20 });
  assert.equal(start.host, "9.9.9.9");
  await assert.rejects(() => ssh.loginSubmit(start.sessionId, "code", { host: "8.8.8.8", waitMs: 50 }), /主机不一致|不属于/);
});
