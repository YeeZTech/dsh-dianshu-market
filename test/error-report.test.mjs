/**
 * Sentry 零依赖上报测试。
 * Dependency-free Sentry reporter tests.
 *
 * 全离线：HTTP 走假 fetch，不联网、不发真实事件。
 * Author: zhyyao
 */
import test from "node:test";
import assert from "node:assert/strict";

import { buildEvent, parseDsn, reportError, scrubPayload } from "../lib/error-report.js";
import { registerTools } from "../lib/row-common.js";

const DSN = "https://9039e9c1072b6f7652b4c464d5fbcf50@trace.dianshudata.com/29";

test("parseDsn: 解析自建 Sentry 的 DSN", () => {
  assert.deepEqual(parseDsn(DSN), {
    url: "https://trace.dianshudata.com/api/29/store/",
    publicKey: "9039e9c1072b6f7652b4c464d5fbcf50",
    projectId: "29",
  });
});

test("parseDsn: 空值/乱码/缺 project 都返回 null", () => {
  for (const bad of ["", null, undefined, "not-a-dsn", "https://example.com/29", "https://a@b/c"]) {
    assert.equal(parseDsn(bad), null, String(bad));
  }
});

test("scrubPayload: 敏感键整体替换，普通键保留", () => {
  const out = scrubPayload({
    token: "abc123",
    cookie: "c=1",
    pkey: "ff00",
    apiKey: "k",
    datasetId: 16491,
    nested: { authorization: "Bearer x", name: "电子书" },
  });
  assert.equal(out.token, "[redacted]");
  assert.equal(out.cookie, "[redacted]");
  assert.equal(out.pkey, "[redacted]");
  assert.equal(out.apiKey, "[redacted]");
  assert.equal(out.datasetId, 16491);
  assert.equal(out.nested.authorization, "[redacted]");
  assert.equal(out.nested.name, "电子书");
});

test("scrubPayload: 超长字符串截断并标注长度", () => {
  const out = scrubPayload({ text: "x".repeat(600) });
  assert.ok(out.text.includes("[truncated 600 chars]"));
  assert.ok(out.text.length < 600);
});

test("scrubPayload: 超深嵌套被截断而不是递归爆栈", () => {
  let node = { leaf: "v" };
  for (let i = 0; i < 10; i += 1) node = { child: node };
  const out = scrubPayload(node);
  assert.ok(JSON.stringify(out).includes("[truncated]"));
});

test("buildEvent: event_id 是 32 位十六进制，release 解析出 sdk.version", () => {
  const err = new TypeError("boom");
  const event = buildEvent({
    error: err,
    release: "dsh-dianshu-market@0.11.1",
    environment: "test",
    tags: { tool: "dianshu_download" },
    extra: { arguments: { id: 1 } },
  });
  assert.match(event.event_id, /^[0-9a-f]{32}$/);
  assert.equal(event.platform, "node");
  assert.equal(event.level, "error");
  assert.equal(event.sdk.version, "0.11.1");
  assert.equal(event.environment, "test");
  assert.equal(event.exception.values[0].type, "TypeError");
  assert.equal(event.exception.values[0].value, "boom");
  assert.equal(event.tags.tool, "dianshu_download");
  assert.match(event.message, /tool dianshu_download failed: TypeError: boom/);
});

test("reportError: POST 到 /api/<id>/store/ 并带 X-Sentry-Auth", async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    return { ok: true, json: async () => ({ id: "x" }) };
  };
  const id = await reportError({
    dsn: DSN,
    error: new Error("network down"),
    release: "dsh-dianshu-market@0.11.1",
    environment: "production",
    tags: { tool: "dianshu_search" },
    extra: { arguments: { keyword: "数据集", token: "leak" } },
    fetchImpl,
  });
  assert.match(id, /^[0-9a-f]{32}$/);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "https://trace.dianshudata.com/api/29/store/");
  assert.equal(calls[0].init.method, "POST");
  assert.match(calls[0].init.headers["x-sentry-auth"], /sentry_key=9039e9c1072b6f7652b4c464d5fbcf50/);
  const body = JSON.parse(calls[0].init.body);
  assert.equal(body.extra.arguments.token, "[redacted]");
  assert.equal(body.extra.arguments.keyword, "数据集");
});

test("reportError: 服务端 4xx/5xx 返回 null，不抛", async () => {
  const id = await reportError({
    dsn: DSN,
    error: new Error("x"),
    fetchImpl: async () => ({ ok: false, status: 500 }),
  });
  assert.equal(id, null);
});

test("reportError: fetch 抛错（断网/超时）返回 null，不抛", async () => {
  const id = await reportError({
    dsn: DSN,
    error: new Error("x"),
    fetchImpl: async () => {
      throw new Error("ECONNRESET");
    },
  });
  assert.equal(id, null);
});

test("reportError: DSN 为空时根本不发请求", async () => {
  let called = false;
  const id = await reportError({
    dsn: "",
    error: new Error("x"),
    fetchImpl: async () => {
      called = true;
      return { ok: true };
    },
  });
  assert.equal(id, null);
  assert.equal(called, false);
});

test("registerTools: 包装后抛错先上报、再原样抛出", async () => {
  const seen = [];
  const specs = [
    {
      name: "dianshu_probe",
      async execute() {
        throw new Error("probe failed");
      },
    },
  ];
  const registered = [];
  const ctx = { tools: { register: (t) => registered.push(t) } };
  registerTools(ctx, specs, () => {}, (s) => s, (spec, err, args) => {
    seen.push({ name: spec.name, message: err.message, args });
  });
  assert.equal(registered.length, 1);
  await assert.rejects(() => registered[0].execute({ a: 1 }), /probe failed/);
  assert.deepEqual(seen, [{ name: "dianshu_probe", message: "probe failed", args: { a: 1 } }]);
});

test("registerTools: 没有上报钩子时行为不变", async () => {
  const specs = [
    {
      name: "dianshu_ok",
      async execute() {
        return "ok";
      },
    },
  ];
  const registered = [];
  registerTools({ tools: { register: (t) => registered.push(t) } }, specs, () => {}, (s) => s);
  assert.equal(await registered[0].execute({}), "ok");
});

/* ------------------------------------------------------------------ */
/* 全局日志上报（Cordis logger exporter）                              */
/* ------------------------------------------------------------------ */

test("formatLogMessage: Error 取栈、对象脱敏、多参数拼接", async () => {
  const { formatLogMessage } = await import("../lib/error-report.js");
  const err = new Error("boom");
  assert.match(formatLogMessage([err]), /boom/);
  assert.equal(formatLogMessage(["hello", "world"]), "hello world");
  const out = formatLogMessage(["ctx", { token: "secret", id: 7 }]);
  assert.match(out, /\[redacted\]/);
  assert.doesNotMatch(out, /secret/);
  assert.equal(formatLogMessage([]), "");
  assert.equal(formatLogMessage(["a".repeat(3000)]).length, 2000);
});

test("createLogHandler: 只报 error 与 warn，info/debug 丢弃", async () => {
  const { createLogHandler } = await import("../lib/error-report.js");
  const calls = [];
  const handler = createLogHandler({
    dsn: DSN,
    release: "dsh-dianshu-market@0.11.1",
    environment: "test",
    fetchImpl: async (url, init) => {
      calls.push({ url, body: JSON.parse(init.body) });
      return { ok: true };
    },
  });
  handler({ name: "a", type: "error", args: ["E1"] });
  handler({ name: "b", type: "info", args: ["I1"] });
  handler({ name: "c", type: "debug", args: ["D1"] });
  handler({ name: "d", type: "warn", args: ["W1"] });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(calls.length, 2);
  assert.deepEqual(
    calls.map((c) => c.body.tags.log_type),
    ["error", "warn"],
  );
  assert.equal(calls[0].body.tags.source, "logger");
  assert.equal(calls[0].body.tags.logger, "a");
  assert.match(calls[0].body.message, /LoggerError|E1/);
});

test("createLogHandler: includeWarnings=false 时 warn 不上报", async () => {
  const { createLogHandler } = await import("../lib/error-report.js");
  let count = 0;
  const handler = createLogHandler({
    dsn: DSN,
    includeWarnings: false,
    fetchImpl: async () => {
      count += 1;
      return { ok: true };
    },
  });
  handler({ name: "x", type: "warn", args: ["W"] });
  handler({ name: "x", type: "error", args: ["E"] });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(count, 1);
});

test("createLogHandler: DSN 为空时一条都不发", async () => {
  const { createLogHandler } = await import("../lib/error-report.js");
  let count = 0;
  const handler = createLogHandler({
    dsn: "",
    fetchImpl: async () => {
      count += 1;
      return { ok: true };
    },
  });
  handler({ name: "x", type: "error", args: ["E"] });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(count, 0);
});

test("createLogHandler: 相同指纹 1 分钟内去重，不同文本不互相影响", async () => {
  const { createLogHandler } = await import("../lib/error-report.js");
  const texts = [];
  let clock = 1_000;
  const handler = createLogHandler({
    dsn: DSN,
    now: () => clock,
    fetchImpl: async (_url, init) => {
      texts.push(JSON.parse(init.body).message);
      return { ok: true };
    },
  });
  handler({ name: "same", type: "error", args: ["dup"] });
  clock += 1_000;
  handler({ name: "same", type: "error", args: ["dup"] });
  handler({ name: "same", type: "error", args: ["other"] });
  clock += 61_000;
  handler({ name: "same", type: "error", args: ["dup"] });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(texts.length, 3);
});

test("createLogHandler: 每分钟上限 20 条，超出直接丢弃", async () => {
  const { createLogHandler } = await import("../lib/error-report.js");
  let count = 0;
  const handler = createLogHandler({
    dsn: DSN,
    now: () => 10_000,
    fetchImpl: async () => {
      count += 1;
      return { ok: true };
    },
  });
  for (let i = 0; i < 25; i += 1) handler({ name: `n${i}`, type: "error", args: ["boom"] });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(count, 20);
});

test("installLoggerReporter: 注册 exporter，按 includeWarnings 设级别，且同 ctx 只装一次", async () => {
  const { installLoggerReporter, LOG_LEVEL } = await import("../lib/error-report.js");
  const exporters = [];
  const ctx = {
    logger: {
      exporter(exporter) {
        exporters.push(exporter);
        return () => {};
      },
    },
  };
  const dispose = installLoggerReporter(ctx, () => {}, { includeWarnings: true });
  assert.equal(typeof dispose, "function");
  assert.equal(exporters.length, 1);
  assert.equal(exporters[0].levels.default, LOG_LEVEL.WARN);
  // 第二次安装（例如 safebox 行也激活）应被去重。
  assert.equal(installLoggerReporter(ctx, () => {}, { includeWarnings: true }), null);
  assert.equal(exporters.length, 1);

  const exporters2 = [];
  const ctx2 = {
    logger: {
      exporter(exporter) {
        exporters2.push(exporter);
        return () => {};
      },
    },
  };
  installLoggerReporter(ctx2, () => {}, { includeWarnings: false });
  assert.equal(exporters2[0].levels.default, LOG_LEVEL.ERROR);
});

test("installLoggerReporter: 宿主没有 logger exporter 时安全返回 null", async () => {
  const { installLoggerReporter } = await import("../lib/error-report.js");
  assert.equal(installLoggerReporter({}, () => {}), null);
  assert.equal(installLoggerReporter(null, () => {}), null);
  assert.equal(installLoggerReporter({ logger: {} }, () => {}), null);
});

test("serializeLogArguments: Error 转成 {name,message}，普通值原样", async () => {
  const { serializeLogArguments } = await import("../lib/error-report.js");
  const out = serializeLogArguments([new TypeError("bad"), "text", { id: 1 }]);
  assert.deepEqual(out, [{ name: "TypeError", message: "bad" }, "text", { id: 1 }]);
  assert.deepEqual(serializeLogArguments(null), []);
});

test("createLogHandler: Error 参数在 extra 里保留 message（不是空对象）", async () => {
  const { createLogHandler } = await import("../lib/error-report.js");
  const bodies = [];
  const handler = createLogHandler({
    dsn: DSN,
    fetchImpl: async (_url, init) => {
      bodies.push(JSON.parse(init.body));
      return { ok: true };
    },
  });
  handler({ name: "n", type: "error", args: [new Error("keep me")] });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(bodies[0].extra.arguments[0].message, "keep me");
});
