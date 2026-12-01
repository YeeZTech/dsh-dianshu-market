/**
 * lib/ssh-exec.js 单测：spawn 替身驱动，不碰真实网络。
 * Unit tests for the SSH runner: a fake child_process.spawn, no network.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { shQuote, isDenied, createSshRunner, SshExecError, parseTarget } from "../lib/ssh-exec.js";

test("parseTarget：0.9.10 保留 user@ 前缀；显式 user 优先；缺省 root", () => {
  assert.deepEqual(parseTarget("203.0.113.10"), { host: "203.0.113.10", user: "root" });
  assert.deepEqual(parseTarget("ubuntu@203.0.113.10"), { host: "203.0.113.10", user: "ubuntu" });
  assert.deepEqual(parseTarget("ssh://admin@host.example"), { host: "host.example", user: "admin" });
  assert.deepEqual(parseTarget("ubuntu@203.0.113.10", "ops"), { host: "203.0.113.10", user: "ops" });
  assert.deepEqual(parseTarget("root@203.0.113.10"), { host: "203.0.113.10", user: "root" });
  assert.throws(() => parseTarget("bad:port"), /不合法/);
  assert.throws(() => parseTarget(""), /缺少服务器地址/);
});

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
    // spec.codes：按 spawn 次序给退出码（sudo 探测=第 1 次，主命令=第 2 次），
    // 越界沿用最后一个；缺省用 spec.code。
    // spec.codes: per-spawn exit codes (probe first, then the main command).
    child.spawnIndex = children.length;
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
    const codeSeq = spec.codes;
    const exitCode = codeSeq
      ? codeSeq[Math.min(child.spawnIndex, codeSeq.length - 1)]
      : (spec.code === undefined ? 0 : spec.code);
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
  assert.equal(child.args[child.args.length - 1], "bash -lc 'dv domain list'");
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

test("exec：缺 host → 会话指引；ubuntu@ 前缀保留并自动 sudo（0.9.10）", async () => {
  const { ssh, children } = runner({});
  await assert.rejects(() => ssh.exec("dv domain list", {}), /缺少服务器地址/);
  await ssh.exec("dv --version", { host: "ubuntu@1.2.3.4" });
  // 第 1 次 spawn = sudo 探测；第 2 次 = 主命令（NOPASSWD 包装）。
  // Spawn #1 is the sudo probe; #2 is the wrapped business command.
  assert.ok(children[0].args.includes("ubuntu@1.2.3.4"), "登录用户不再剥成 root");
  assert.equal(children[0].args.at(-1), "sudo -n true");
  assert.equal(children[1].args.at(-1), `sudo -n bash -lc 'dv --version'`);
});

test("exec：user 参数优先于缺省 root；sudo 探测按主机缓存", async () => {
  const { ssh, children } = runner({});
  await ssh.exec("dv --version", { host: "1.2.3.4", user: "ubuntu" });
  await ssh.exec("dv domain list", { host: "1.2.3.4", user: "ubuntu" });
  // 探测只做一次：1 probe + 2 主命令 = 3 次 spawn。
  assert.equal(children.length, 3);
  assert.equal(children[1].args.at(-1), `sudo -n bash -lc 'dv --version'`);
  assert.equal(children[2].args.at(-1), `sudo -n bash -lc 'dv domain list'`);
});

test("exec：sudo 要密码 → sudo -S + 密码走 stdin 第一行", async () => {
  // codes [1, 0]：探测失败（需要密码），主命令成功。
  const { ssh, children } = runner({ codes: [1, 0] });
  const r = await ssh.exec("dianshu download x", { host: "ubuntu@1.2.3.4", stdin: "CODE123\n" });
  assert.equal(r.code, 0);
  const main = children[1];
  assert.match(main.args.at(-1), /^sudo -S -p '' bash -lc /);
  // stdin 首行 = 存储密码，第二行 = 业务 stdin；密码绝不进 argv。
  assert.equal(main.stdin.ended, "pw!\nCODE123\n");
  assert.ok(!main.args.some((a) => String(a).includes("pw!")));
});

test("exec：sudo 要密码但密码未保存 → 明确引导，不跑主命令", async () => {
  const { ssh, children } = runner({ codes: [1] }, { password: "" });
  await assert.rejects(
    () => ssh.exec("dv --version", { host: "ubuntu@1.2.3.4" }),
    /需要 sudo 密码.*未保存|NOPASSWD/s,
  );
  assert.equal(children.length, 1, "只有探测，没有主命令");
});

test("execOk：sudo 密码错误 → 提示更新密码或 NOPASSWD", async () => {
  const { ssh } = runner({ codes: [1, 1], errChunks: ["sudo: 1 incorrect password attempt"] });
  await assert.rejects(
    () => ssh.execOk("dv --version", { host: "ubuntu@1.2.3.4" }),
    /sudo 密码不对|NOPASSWD/,
  );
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
