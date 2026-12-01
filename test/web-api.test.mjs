/**
 * lib/web-api.js 单测：假 req/res 完整跑三条桥路由。
 * Unit tests for the settings-page bridge: four routes against
 * fake req/res objects, no host, no network.
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import { makeBridgeRoutes, makeLibBridgeRoutes, LIB_BRIDGE_PREFIX, BRIDGE_PREFIX, isBridgeRequestAllowed } from "../lib/web-api.js";

/**
 * 假请求：headers/method/socket + 可异步迭代的体。
 * Fake request: headers/method/socket + async-iterable body.
 * @param {{method?:string,headers?:object,body?:string,remote?:string}} [o]
 */
function makeReq(o = {}) {
  const body = o.body ?? "{}";
  return {
    method: o.method ?? "POST",
    headers: {
      host: "127.0.0.1:8484",
      origin: "http://127.0.0.1:8484",
      ...o.headers,
    },
    socket: { remoteAddress: o.remote ?? "127.0.0.1" },
    async *[Symbol.asyncIterator]() {
      yield Buffer.from(body);
    },
  };
}

/** 假响应 / fake response capturing writeHead+end. */
function makeRes() {
  return {
    code: 0,
    headers: undefined,
    body: "",
    writeHead(code, headers) {
      this.code = code;
      this.headers = headers;
    },
    end(s) {
      this.body = s;
    },
    /** @returns {any} 解析后的 JSON 响应体 / parsed JSON body. */
    json() {
      return JSON.parse(this.body);
    },
  };
}

/**
 * 组装被测路由表 + 桩依赖。
 * Build routes with stubbed tokens/client; returns call spies.
 * @param {object} [o]
 * @param {boolean} [o.configured] token 是否已存在 / token present
 * @param {(signal?:any)=>Promise<any>} [o.getUserInfo] 覆盖用户信息桩 / override
 * @param {Error} [o.setErr] set 抛错注入 / inject set failure
 * @param {Function} [o.browserLoginImpl] 全自动登录替身 / automated login stub
 */
function harness(o = {}) {
  const calls = { set: [], clear: 0 };
  const tokens = {
    status: async () => ({ configured: !!o.configured }),
    read: async () => (o.configured ? "eyJhbGciOiJIUzI1NiJ9.abc" : undefined),
    set: async (t) => {
      if (o.setErr) throw o.setErr;
      calls.set.push(t);
    },
    clear: async () => {
      calls.clear += 1;
    },
    mask: (t) => (t ? `${t.slice(0, 4)}…${t.slice(-4)}` : "-"),
  };
  const client = {
    getUserInfo:
      o.getUserInfo ??
      (async () => {
        if (!o.configured && calls.set.length === 0) throw new Error("未登录");
        return { userName: "张三", dsUserNo: "DS10086" };
      }),
  };
  const routes = makeBridgeRoutes({ tokens, client, log: () => {}, browserLoginImpl: o.browserLoginImpl ?? null });
  /** @param {string} name @param {any} req @param {any} res */
  const run = async (name, req, res) => {
    const route = routes.find((r) => r.path === `${BRIDGE_PREFIX}/${name}`);
    assert.ok(route, `路由 ${name} 存在`);
    await route.handler(req, res);
    return res.json();
  };
  return { routes, run, calls, tokens, client };
}

test("status：未配置 token → configured:false", async () => {
  const { run } = harness({ configured: false });
  const out = await run("status", makeReq(), makeRes());
  assert.deepEqual(out, { ok: true, value: { configured: false } });
});

test("status：已配置且校验通过 → 昵称+掩码", async () => {
  const { run } = harness({ configured: true });
  const out = await run("status", makeReq(), makeRes());
  assert.equal(out.ok, true);
  assert.equal(out.value.configured, true);
  assert.equal(out.value.stale, false);
  assert.equal(out.value.nickname, "张三");
  assert.match(out.value.tokenMask, /…/, "token 必须掩码回显");
});

test("status：已配置但校验失败 → stale:true 且不清除 token", async () => {
  const { run, calls } = harness({
    configured: true,
    getUserInfo: async () => {
      throw new Error("HTTP 401");
    },
  });
  const out = await run("status", makeReq(), makeRes());
  assert.equal(out.value.stale, true);
  assert.equal(calls.clear, 0, "status 不得清除 token（可能只是断网）");
});

test("bind：成功路径 set→verify→返回昵称", async () => {
  const { run, calls } = harness({ configured: false });
  const out = await run("bind", makeReq({ body: JSON.stringify({ token: "  tok-abc  " }) }), makeRes());
  assert.equal(out.ok, true);
  assert.equal(out.value.nickname, "张三");
  assert.deepEqual(calls.set, ["tok-abc"], "token 需 trim 后落库");
});

test("bind：校验失败 → 回滚 clear + verify-failed", async () => {
  const { run, calls } = harness({
    configured: false,
    getUserInfo: async () => {
      throw new Error("HTTP 401");
    },
  });
  const out = await run("bind", makeReq({ body: JSON.stringify({ token: "bad" }) }), makeRes());
  assert.equal(out.ok, false);
  assert.equal(out.code, "verify-failed");
  assert.equal(calls.clear, 1, "坏 token 必须回滚");
});

test("bind：空 token → token-required", async () => {
  const { run, calls } = harness({ configured: false });
  const out = await run("bind", makeReq({ body: JSON.stringify({ token: "   " }) }), makeRes());
  assert.equal(out.code, "token-required");
  assert.equal(calls.set.length, 0);
});

test("bind：存储失败（凭据缝坏了）→ store-failed", async () => {
  const { run } = harness({ configured: false, setErr: new Error("credentials unavailable") });
  const out = await run("bind", makeReq({ body: JSON.stringify({ token: "t" }) }), makeRes());
  assert.equal(out.code, "store-failed");
});

test("bind：非法 JSON 体 → 400 bad-request", async () => {
  const { run } = harness({ configured: false });
  const res = makeRes();
  await run("bind", makeReq({ body: "{not json" }), res);
  // run() 已解析；状态码检查用原始 res
  assert.equal(res.code, 400);
  assert.equal(res.json().code, "bad-request");
});

test("logout：清除并应答 cleared", async () => {
  const { run, calls } = harness({ configured: true });
  const out = await run("logout", makeReq(), makeRes());
  assert.equal(out.ok, true);
  assert.equal(calls.clear, 1);
});

test("守卫：GET → 405", async () => {
  const { run } = harness({ configured: true });
  const res = makeRes();
  await run("status", makeReq({ method: "GET" }), res);
  assert.equal(res.code, 405);
});

test("守卫：跨站 → 403", async () => {
  const { run } = harness({ configured: true });
  const res = makeRes();
  await run("status", makeReq({ headers: { "sec-fetch-site": "cross-site" } }), res);
  assert.equal(res.code, 403);
});

test("守卫：Origin 与 Host 不一致 → 403", async () => {
  const { run } = harness({ configured: true });
  const res = makeRes();
  await run("status", makeReq({ headers: { origin: "http://evil.example" } }), res);
  assert.equal(res.code, 403);
});

test("守卫：回环 Host 但非回环来源 → 403", async () => {
  const { run } = harness({ configured: true });
  const res = makeRes();
  await run("status", makeReq({ remote: "10.0.0.9" }), res);
  assert.equal(res.code, 403);
});

test("isBridgeRequestAllowed：局域网直连（Host=LAN IP，Origin 一致）放行", () => {
  assert.equal(
    isBridgeRequestAllowed({
      headers: { host: "192.168.1.5:8484", origin: "http://192.168.1.5:8484" },
      socket: { remoteAddress: "192.168.1.9" },
    }),
    true,
  );
});

// ── browser-login 路由：全自动登录后台流程单例 ────────────────────
// The browser-login route: singleton background flow for automated sign-in.

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 便捷构造带 JSON 体的请求 / JSON-body request shorthand. */
const jreq = (obj) => makeReq({ body: JSON.stringify(obj) });

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

test("browser-login：未接线 impl → unsupported", async () => {
  const { run } = harness({});
  const out = await run("browser-login", jreq({ action: "start" }), makeRes());
  assert.equal(out.ok, false);
  assert.equal(out.code, "unsupported");
});

test("browser-login：start→done 自动绑定并回昵称", async () => {
  const d = deferred();
  const { run, calls } = harness({
    browserLoginImpl: () => d.promise,
  });
  const started = await run("browser-login", jreq({ action: "start" }), makeRes());
  assert.equal(started.state, "running");
  // 运行中重复 start：幂等，不再起第二个流程。
  // Re-start while running stays idempotent.
  const again = await run("browser-login", jreq({ action: "start" }), makeRes());
  assert.equal(again.state, "running");
  d.resolve("auto-token");
  await sleep(20);
  const st = await run("browser-login", jreq({ action: "status" }), makeRes());
  assert.equal(st.state, "done");
  assert.equal(st.message, "张三", "done 携带昵称");
  assert.deepEqual(calls.set, ["auto-token"], "token 走 bind 校验路径入库");
});

test("browser-login：impl 失败 → failed + 错误码透传", async () => {
  const d = deferred();
  const { run, calls } = harness({ browserLoginImpl: () => d.promise });
  await run("browser-login", jreq({ action: "start" }), makeRes());
  const err = Object.assign(new Error("本机没有可用的 Chrome/Edge"), { code: "no-browser" });
  d.reject(err);
  await sleep(20);
  const st = await run("browser-login", jreq({ action: "status" }), makeRes());
  assert.equal(st.state, "failed");
  assert.equal(st.code, "no-browser");
  assert.match(st.message, /Chrome/);
  assert.equal(calls.set.length, 0, "失败不得写 token");
});

test("browser-login：校验失败 → failed（bind 回滚后不留坏 token）", async () => {
  const d = deferred();
  const { run, calls } = harness({
    browserLoginImpl: () => d.promise,
    getUserInfo: async () => {
      throw new Error("HTTP 401");
    },
  });
  await run("browser-login", jreq({ action: "start" }), makeRes());
  d.resolve("bad-token");
  await sleep(20);
  const st = await run("browser-login", jreq({ action: "status" }), makeRes());
  assert.equal(st.state, "failed");
  assert.equal(st.code, "verify-failed");
  assert.equal(calls.clear, 1, "verify 失败必须回滚 clear");
});

test("browser-login：cancel 触发 signal 并回到 idle", async () => {
  let seenSignal = null;
  const d = deferred();
  const { run } = harness({
    browserLoginImpl: ({ signal }) => {
      seenSignal = signal;
      return d.promise;
    },
  });
  await run("browser-login", jreq({ action: "start" }), makeRes());
  const cancelled = await run("browser-login", jreq({ action: "cancel" }), makeRes());
  assert.equal(cancelled.state, "idle");
  assert.equal(seenSignal.aborted, true, "cancel 必须 abort 后台流程");
  d.resolve("late-token"); // 迟到结果不得再写入（flow 已置 idle）
  await sleep(20);
  const st = await run("browser-login", jreq({ action: "status" }), makeRes());
  assert.equal(st.state, "idle", "cancel 后状态回 idle");
});

test("browser-login：bad-action → ok:false", async () => {
  const { run } = harness({ browserLoginImpl: async () => "x" });
  const out = await run("browser-login", jreq({ action: "explode" }), makeRes());
  assert.equal(out.ok, false);
  assert.equal(out.code, "bad-action");
});

test("lib 桥：status/bind/logout 走 session 校验（知识库凭据独立）", async () => {
  const calls = { set: [], clear: 0 };
  let sessionOk = true;
  const tokens = {
    status: async () => ({ configured: true, source: "record" }),
    read: async () => "LIBT",
    set: async (t) => { calls.set.push(t); },
    clear: async () => { calls.clear += 1; },
    mask: (t) => (t ? `${t.slice(0, 4)}…` : "-"),
  };
  const client = {
    session: async () => {
      if (!sessionOk) throw Object.assign(new Error("HTTP 401"), { status: 401 });
      return { nickname: "知小识" };
    },
  };
  const routes = makeLibBridgeRoutes({ tokens, client, log: () => {} });
  assert.deepEqual(routes.map((r) => r.path).sort(), [
    "/api/dianshu-lib-bridge/bind", "/api/dianshu-lib-bridge/browser-login",
    "/api/dianshu-lib-bridge/logout", "/api/dianshu-lib-bridge/status",
  ]);
  const run = async (name, req, res) => {
    const route = routes.find((r) => r.path === `${LIB_BRIDGE_PREFIX}/${name}`);
    assert.ok(route, `路由 ${name} 存在`);
    await route.handler(req, res);
    return res.json();
  };
  let out = await run("status", makeReq(), makeRes());
  assert.equal(out.value.nickname, "知小识");
  assert.equal(out.value.configured, true);
  sessionOk = false;
  out = await run("status", makeReq(), makeRes());
  assert.equal(out.value.stale, true, "session 挂了要标 stale 而非报未登录");
  sessionOk = false;
  out = await run("bind", makeReq({ body: JSON.stringify({ token: "NEW" }) }), makeRes());
  assert.equal(out.ok, false);
  assert.equal(calls.clear, 1, "校验失败必须回滚");
  sessionOk = true;
  out = await run("bind", makeReq({ body: JSON.stringify({ token: " NEW2 " }) }), makeRes());
  assert.equal(out.ok, true);
  assert.deepEqual(calls.set, ["NEW", "NEW2"], "bind trim 后落 set");
  out = await run("logout", makeReq(), makeRes());
  assert.equal(out.ok, true);
  assert.equal(calls.clear, 2);
});

test("lib 桥：browser-login 未接线 → unsupported", async () => {
  const tokens = {
    status: async () => ({ configured: false }),
    read: async () => "",
    set: async () => {},
    clear: async () => {},
    mask: () => "-",
  };
  const routes = makeLibBridgeRoutes({ tokens, client: { session: async () => ({}) }, log: () => {} });
  const res = makeRes();
  const rl = routes.find((r) => r.path.endsWith("/browser-login"));
  await rl.handler(makeReq({ body: JSON.stringify({ action: "start" }) }), res);
  const out = res.json();
  assert.equal(out.ok, false);
  assert.match(out.message, /not wired|未/i);
});

// ── 配置桥路由（v0.9.2 起随市场行挂载）/ config bridge route ──────
function fakeCfgSchema() {
  return { dict: { apiUrl: { type: "string", meta: { default: "https://api.dianshudata.com" } } } };
}

test("configRows 接线：路由表出现 /config 且 get/set 全链路可用", async () => {
  const edits = [];
  const editor = {
    configuration: () => [{
      entry: { options: { id: "dianshu-data", config: {} }, fiber: { state: "ACTIVE" } },
      inherited: { apiUrl: "https://inherited" },
      override: {},
    }],
    edit: async (entry, change) => { edits.push(change({}, {})); },
  };
  const routes = makeBridgeRoutes({
    tokens: { status: async () => ({ configured: false }), read: async () => undefined, set: async () => {}, clear: async () => {}, mask: (t) => String(t ?? "") },
    client: { getUserInfo: async () => ({}) },
    log: () => {},
    configRows: [{ rowId: "dianshu-data", schema: fakeCfgSchema() }],
    getConfigEditor: () => editor,
  });
  assert.equal(routes.length, 5, "四桥 + 配置桥");
  const cfg = routes.find((r) => r.path === `${BRIDGE_PREFIX}/config`);
  assert.ok(cfg, "配置桥存在");
  const resGet = makeRes();
  await cfg.handler(makeReq({ body: JSON.stringify({ action: "get" }) }), resGet);
  const got = resGet.json();
  assert.equal(got.ok, true);
  assert.equal(got.rows[0].fields[0].current, "https://inherited");
  const resSet = makeRes();
  await cfg.handler(makeReq({ body: JSON.stringify({ action: "set", rowId: "dianshu-data", key: "apiUrl", value: "https://new" }) }), resSet);
  assert.equal(resSet.json().ok, true);
  assert.deepEqual(edits[0], { apiUrl: "https://new" });
});

test("configRows 未接线：/config 路由不存在（老宿主/独立桥不受影响）", () => {
  const routes = makeBridgeRoutes({
    tokens: { status: async () => ({ configured: false }), read: async () => undefined, set: async () => {}, clear: async () => {}, mask: () => "" },
    client: { getUserInfo: async () => ({}) },
    log: () => {},
  });
  assert.equal(routes.length, 4);
  assert.ok(!routes.some((r) => r.path.includes("config")));
});

test("config 路由同样过守卫：GET 方法 405", async () => {
  const routes = makeBridgeRoutes({
    tokens: { status: async () => ({ configured: false }), read: async () => undefined, set: async () => {}, clear: async () => {}, mask: () => "" },
    client: { getUserInfo: async () => ({}) },
    log: () => {},
    configRows: [{ rowId: "dianshu-data", schema: fakeCfgSchema() }],
    getConfigEditor: () => ({ configuration: () => [], edit: async () => {} }),
  });
  const cfg = routes.find((r) => r.path === `${BRIDGE_PREFIX}/config`);
  const res = makeRes();
  await cfg.handler(makeReq({ method: "GET" }), res);
  assert.equal(res.code, 405);
});
