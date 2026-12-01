/**
 * lib/browser.js（浏览器 bundle）结构冒烟测试。
 * Structural smoke test for the browser bundle — it is NOT a DOM test:
 * 用替身 window/document/react 验证加载协议、apply 挂座、组件可调用。
 * We stub the module loader, react and the bridge fetch, then assert the
 * bundle registers both plugin-page seats and its components render
 * (as plain objects) without throwing.
 */
import { test } from "node:test";
import assert from "node:assert/strict";

/** 组件渲染出的 jsx 节点形状 / rendered jsx node shape. */
function isNode(n) {
  return n && typeof n === "object" && "type" in n && "props" in n;
}

/**
 * 装载 bundle：注入 window/__ModuleLoader__ 替身后 import。
 * Load the bundle with a stubbed window.__ModuleLoader__, then run its
 * factory with stub react/jsx/document/fetch. Returns the captured def.
 * 语言：Node 自带 navigator.language="en-US" → 组件走英文文案，可断言。
 * Language: Node's own navigator reports en-US, so the components
 * render the English strings — asserted below.
 */
async function loadBundle(opts = {}) {
  const captured = {};
  const fetchCalls = [];
  globalThis.window = {
    __ModuleLoader__: {
      load: (def) => {
        (captured.ids ??= []).push(def.id);
        Object.assign(captured, def);
      },
    },
  };
  // document/fetch：bundle 内函数引用全局，测试同样打全局桩。
  // The bundle reads these globals; stub them for the smoke run.
  globalThis.document = {
    baseURI: "http://127.0.0.1:8484/",
    head: { appendChild: () => {} },
    createElement: () => ({ set textContent(v) {}, get textContent() { return ""; } }),
  };
  globalThis.fetch = async (url, init) => {
    fetchCalls.push({ url, init });
    if (opts.failFetch) throw new Error("network down");
    return {
      ok: true,
      status: 200,
      json: async () => {
        if (String(url).includes("/config")) {
          return {
            ok: true,
            rows: [
              { rowId: "dianshu-data", entryFound: true, fields: [
                { key: "apiUrl", type: "string", label: "API 地址", description: "API base", default: "https://api.dianshudata.com", current: "https://api.dianshudata.com", rowActive: true },
                { key: "apiDataKeep", type: "boolean", label: "留档", description: "", default: true, current: false, rowActive: true },
              ] },
              { rowId: "dianshu-lib", entryFound: true, fields: [
                { key: "libBaseUrl", type: "string", label: "KB base", description: "", default: "https://test-lib.dianshudata.com", current: "https://test-lib.dianshudata.com", rowActive: true },
              ] },
              { rowId: "dianshu-safebox", entryFound: true, fields: [
                { key: "dsboxCmdHost", type: "string", label: "Host", description: "", default: "", current: "", rowActive: true },
              ] },
            ],
          };
        }
        return { ok: true, value: { configured: true, stale: false, nickname: "张三", userNo: "DS1" } };
      },
    };
  };
  // 替身【不还原】：组件渲染发生在 loadBundle 之后，桩必须活到断言结束；
  // node --test 每个文件独占进程，本文件内后一次 loadBundle 会覆盖前一次桩。
  // Stubs are intentionally NOT restored: rendering happens after import,
  // and node --test gives this file its own process; each loadBundle call
  // replaces the previous stubs.
  loadBundle.counter = (loadBundle.counter ?? 0) + 1;
  await import(`../lib/browser.js?v=${loadBundle.counter}`);
  return { captured, fetchCalls };
}

/** react 替身：hooks 全同步、setter 空转即可（冒烟不交互）。
 *  React stub: synchronous hooks; we never simulate user events. */
function stubRequire() {
  const react = {
    useState: (v) => [v, () => {}],
    useEffect: (fn) => {
      try {
        fn();
      } catch {}
    },
    useRef: (v) => ({ current: v }),
    useCallback: (f) => f,
    useMemo: (f) => f(),
  };
  const jsxRuntime = { jsx: (type, props) => ({ type, props }), jsxs: (type, props) => ({ type, props }) };
  return (name) => {
    if (name === "react") return react;
    if (name === "react/jsx-runtime") return jsxRuntime;
    throw new Error(`unexpected require: ${name}`);
  };
}

test("bundle 以包根单 id 注册（v0.9.6 单行：宿主只认裸包名）", async () => {
  const { captured } = await loadBundle();
  assert.deepEqual(captured.ids, ["dsh-dianshu-market"]);
  assert.equal(typeof captured.factory, "function");
});

test("apply 全局幂等：第二个实例的 apply 不重复挂座", async () => {
  const { captured } = await loadBundle();
  const seats = [];
  const mkCtx = () => ({
    slots: {
      inject: (name, cb) => { cb(); return () => {}; },
      register: (meta, comp) => { seats.push(meta.key); },
    },
  });
  const api1 = captured.factory(stubRequire());
  const api2 = captured.factory(stubRequire());
  const d1 = api1.apply(mkCtx());
  const d2 = api2.apply(mkCtx());
  assert.equal(seats.length, 2, "第二个实例不得再挂座（单行=两个座位）");
  assert.equal(typeof d1, "function");
  assert.equal(typeof d2, "function");
  d1(); d2(); // 清理不得抛
});

test("factory 导出 apply/inject（宿主客户端契约）", async () => {
  const { captured } = await loadBundle();
  const api = captured.factory(stubRequire());
  assert.equal(typeof api.apply, "function");
  assert.deepEqual(api.inject, ["slots"]);
});

test("apply：两个插件页座位都挂上且组件可渲染", async () => {
  const { captured, fetchCalls } = await loadBundle();
  const api = captured.factory(stubRequire());
  const seats = [];
  const registrations = [];
  const ctx = {
    slots: {
      inject: (name, cb) => {
        seats.push(name);
        return cb();
      },
      register: (meta, comp) => {
        registrations.push({ meta, comp });
        return () => {};
      },
    },
  };
  api.apply(ctx);
  assert.deepEqual(seats.sort(), ["plugins.bundle.config", "plugins.row.config"]);
  // v0.9.6 单行：bundle 详情页 + 唯一行页（同一张「登录卡+union 配置」页）。
  // Single row: bundle detail seat + the one row seat, same page.
  assert.equal(registrations.length, 2);
  const keys = registrations.map((r) => r.meta.key).sort();
  assert.deepEqual(keys, [
    "dsh-dianshu-market",
    "dsh-dianshu-market#dianshu",
  ]);
  const bundleSeat = registrations.find((r) => r.meta.name === "plugins.bundle.config");
  assert.equal(bundleSeat.meta.key, "dsh-dianshu-market");
  // summary/detail 两态各渲染一次，必须是 jsx 节点。
  // Render both view modes of each seat.
  for (const { comp } of registrations) {
    assert.ok(isNode(comp({ view: "summary" })), "summary 态渲染");
    assert.ok(isNode(comp({ view: "detail" })), "detail 态渲染");
    assert.ok(isNode(comp(undefined)), "无 props 也不能崩");
  }
  // 回归 v0.4.1 实错：真 jsx() 丢弃可变 children，卡片曾渲染成空框。
  // 必须能在子树里数到 input/button，children 收拢进 props 才算渲染成功。
  const detail = registrations.find((r) => r.meta.name === "plugins.bundle.config");
  const types = collectTypes(detail.comp({ view: "detail" }));
  assert.ok(types.includes("input"), "卡片必须含 token 输入框（children 丢失回归）");
  assert.ok(types.includes("button"), "卡片必须含按钮");
  // 两个座位都挂 union 配置区：collectTypes 就地展开函数组件会触发
  // load useEffect，按请求次数验证配置区真的挂载了。
  // Both seats carry the union config section; expanding fires load().
  for (const { comp } of registrations) collectTypes(comp({ view: "detail" }));
  const configCalls = fetchCalls.filter((c) => String(c.url).endsWith("/api/dianshu-bridge/config"));
  assert.ok(configCalls.length >= 2, `配置区请求数 ${configCalls.length} 应 ≥2`);
});

/** 递归收集 jsx 节点的 type。/ Walk a stub-node tree collecting element types. */
function collectTypes(node, out = [], depth = 0) {
  if (!node || typeof node !== "object" || depth > 12) return out;
  if (typeof node.type === "function") {
    // 模拟 React：函数组件就地展开。/ Expand function components like React would.
    collectTypes(node.type(node.props ?? {}), out, depth + 1);
    return out;
  }
  if (typeof node.type === "string") out.push(node.type);
  const c = node.props?.children;
  if (Array.isArray(c)) for (const x of c) collectTypes(x, out, depth + 1);
  else if (c && typeof c === "object") collectTypes(c, out, depth + 1);
  return out;
}

test("bridge URL 按 document.baseURI 解析为 api/dianshu-bridge/status", async () => {
  const { captured, fetchCalls } = await loadBundle();
  const api = captured.factory(stubRequire());
  const byKey = {};
  const ctx = { slots: { inject: (_n, cb) => cb(), register: (m, comp) => { byKey[m.key] = comp({ view: "detail" }); return () => {}; } } };
  api.apply(ctx);
  // jsx 替身只造节点不渲染：collectTypes 就地展开函数组件，触发各层
  // useEffect（MarketPage 是外层壳，必须展开到卡片/配置区才发请求）。
  // The jsx stub only creates nodes; expand function components in place so
  // the nested card + config effects actually run.
  const node = byKey["dsh-dianshu-market"];
  assert.equal(typeof node.type, "function");
  collectTypes(node);
  assert.ok(fetchCalls.some((c) => c.url === "http://127.0.0.1:8484/api/dianshu-bridge/status"), JSON.stringify(fetchCalls));
  assert.ok(fetchCalls.some((c) => c.url === "http://127.0.0.1:8484/api/dianshu-bridge/config"), "配置区必须走市场桥");
  assert.ok(!fetchCalls.some((c) => c.url.includes("dianshu-lib-bridge")), "KB 配置同样走市场桥，不请求 lib 桥");
});

test("fetch 失败时组件不抛异常（错误进状态）", async () => {
  const { captured } = await loadBundle({ failFetch: true });
  const api = captured.factory(stubRequire());
  const nodes = [];
  const ctx = { slots: { inject: (_n, cb) => cb(), register: (_m, comp) => { nodes.push(comp({ view: "summary" }), comp({ view: "detail" })); return () => {}; } } };
  api.apply(ctx);
  for (const n of nodes) assert.doesNotThrow(() => collectTypes(n));
});

test("apply：ctx.slots 缺失时安静退出（headless 宿主不崩）", async () => {
  const { captured } = await loadBundle();
  const api = captured.factory(stubRequire());
  const errors = [];
  const origError = console.error;
  console.error = (...args) => errors.push(args.join(" "));
  try {
    api.apply({});
    api.apply(undefined);
  } finally {
    console.error = origError;
  }
  assert.equal(errors.length, 2, "每次缺失都要留一条控制台痕迹");
  assert.match(errors[0], /ctx\.slots unavailable/);
});
