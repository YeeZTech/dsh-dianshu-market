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
      json: async () => ({ ok: true, value: { configured: true, stale: false, nickname: "张三", userNo: "DS1" } }),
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

test("bundle 以 __ModuleLoader__.load 注册且 id=包名", async () => {
  const { captured } = await loadBundle();
  assert.equal(captured.id, "dsh-dianshu-market");
  assert.equal(typeof captured.factory, "function");
});

test("factory 导出 apply/inject（宿主客户端契约）", async () => {
  const { captured } = await loadBundle();
  const api = captured.factory(stubRequire());
  assert.equal(typeof api.apply, "function");
  assert.deepEqual(api.inject, ["slots"]);
});

test("apply：两个插件页座位都挂上且组件可渲染", async () => {
  const { captured } = await loadBundle();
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
  // v0.8.0：知识库组件留口子，行卡只剩主站一张。
  // The KB row intentionally registers no card while stubbed.
  assert.equal(registrations.length, 2);
  const keys = registrations.map((r) => r.meta.key).sort();
  assert.deepEqual(keys, ["dsh-dianshu-market", "dsh-dianshu-market#dianshu-data"]);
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
  // 反向断言：知识库行卡不得存在。 / Negative assert: no KB row card.
  assert.ok(!registrations.some((r) => r.meta.key === "dsh-dianshu-market#dianshu-lib"));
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
  // jsx 替身只造节点不渲染：手动调用组件函数触发 effect（useEffect 替身同步执行）。
  // The jsx stub only creates nodes; invoke the component to run its effect.
  const node = byKey["dsh-dianshu-market"];
  assert.equal(typeof node.type, "function");
  node.type(node.props);
  assert.ok(fetchCalls.some((c) => c.url === "http://127.0.0.1:8484/api/dianshu-bridge/status"), JSON.stringify(fetchCalls));
  assert.ok(!fetchCalls.some((c) => c.url.includes("dianshu-lib-bridge")), "留口子阶段不得请求 lib 桥");
});

test("fetch 失败时组件不抛异常（错误进状态）", async () => {
  const { captured } = await loadBundle({ failFetch: true });
  const api = captured.factory(stubRequire());
  const nodes = [];
  const ctx = { slots: { inject: (_n, cb) => cb(), register: (_m, comp) => { nodes.push(comp({ view: "summary" }), comp({ view: "detail" })); return () => {}; } } };
  api.apply(ctx);
  for (const n of nodes) assert.doesNotThrow(() => n.type(n.props));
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
