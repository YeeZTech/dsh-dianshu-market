/**
 * index.js 装配冒烟测试：用本地 node_modules 宿主包替身（见该目录下
 * dsh-tools / schemastery 的 index.js）+ 假 ctx，完整跑一遍 apply，
 * 断言 12 工具注册、技能 provider 挂载、volatile 两种字段形态兼容、
 * credentials/skills 缝缺席时优雅降级。
 *
 * Entry smoke test: runs apply() against a fake ctx with the stubbed
 * host packages (node_modules is a gitignored test-only directory),
 * asserting registration, the skills provider, volatile config shapes
 * and graceful degradation when seams are absent.
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import { apply, inject } from "../index.js";

/**
 * 构造假宿主上下文 / fake host context
 * @param {object} [over]
 * @param {any} [over.credentials] 注入的凭据缝 / fake credentials seam
 * @param {any} [over.webServer] webServer 缝：默认有；false=无头宿主
 * @param {object} [over.ctx] 追加/覆盖 ctx 字段 / extra ctx fields
 */
function fakeCtx(over = {}) {
  const registered = [];
  const providers = [];
  const routes = [];
  const webServer = over.webServer === undefined ? { register: (r) => { routes.push(r); return () => {}; } } : over.webServer;
  return {
    registered,
    providers,
    routes,
    // 忠实形状：工厂返回【方法对象】而非可调用——0.3.1 装用失败 #3 的盲区，
    // 替身若给可调用函数就会掩盖宿主 TypeError。
    // Faithful host shape: factory → method object, NOT callable.
    logger: () => ({ info() {}, warn() {}, error() {}, debug() {} }),
    get: (name) => (name === "credentials" ? over.credentials : undefined),
    tools: { register: (def) => registered.push(def) },
    skills: { registerProvider: (fnFactory) => providers.push(fnFactory()) },
    // 延迟缝注入：apply 用它挂设置页桥路由；webServer=false 模拟无头宿主。
    // Deferred seam injection used for the settings-page bridge.
    inject: (seams, cb) => {
      if (Array.isArray(seams) && seams.includes("webServer") && webServer) {
        cb({ webServer, get: () => webServer });
      }
      return () => {};
    },
    ...over.ctx,
  };
}

// ── v0.7.0 组件行分支 / component-row branching ────────────────────

test("apply：dianshu-lib 行是预留口子（零工具零路由，v0.8.0 起）", () => {
  const ctx = fakeCtx({ ctx: { fiber: { entry: { id: "dianshu-lib" } } } });
  apply(ctx, { apiUrl: "http://127.0.0.1:1" });
  assert.equal(ctx.registered.length, 0, "知识库留口子阶段不注册工具");
  assert.equal(ctx.routes.length, 0, "知识库留口子阶段不注册桥路由");
});

test("apply：dianshu-safebox 行注册 6 个 dsbox_* 工具（零路由）", () => {
  const ctx = fakeCtx({ ctx: { fiber: { entry: { id: "dianshu-safebox" } } } });
  apply(ctx, {});
  assert.deepEqual(
    ctx.registered.map((t) => t.name).sort(),
    ["dsbox_account", "dsbox_bill", "dsbox_config", "dsbox_dv", "dsbox_order", "dsbox_records"],
  );
  assert.equal(ctx.routes.length, 0, "安全柜行没有设置页桥路由");
});

test("apply：无 fiber 信息时按主站市场行激活（13 工具）", () => {
  const ctx = fakeCtx();
  apply(ctx, { apiUrl: "http://127.0.0.1:1" });
  assert.equal(ctx.registered.length, 13);
});

test("apply：设置页桥注册 status/bind/logout/browser-login 四条路由", () => {
  const ctx = fakeCtx();
  apply(ctx, {});
  assert.deepEqual(
    ctx.routes.map((r) => r.path).sort(),
    [
      "/api/dianshu-bridge/bind",
      "/api/dianshu-bridge/browser-login",
      "/api/dianshu-bridge/logout",
      "/api/dianshu-bridge/status",
    ],
  );
});

test("apply：无头宿主（无 webServer 缝）不崩，工具照注册", () => {
  const ctx = fakeCtx({ webServer: false });
  assert.doesNotThrow(() => apply(ctx, {}));
  assert.equal(ctx.routes.length, 0);
  assert.equal(ctx.registered.length, 13);
});

test("apply：ctx.logger 为直接 Logger 对象（老宿主形态）不崩", () => {
  const ctx = fakeCtx({ ctx: { logger: { info() {}, warn() {}, error() {} } } });
  apply(ctx, {});
  assert.equal(ctx.registered.length, 13);
});

test("apply：ctx.logger 缺席（未接线宿主）走 console 兜底不崩", () => {
  const ctx = fakeCtx({ ctx: { logger: undefined } });
  apply(ctx, {});
  assert.equal(ctx.registered.length, 13);
});

test("inject 声明 credentials/skills/tools 三个缝", () => {
  assert.deepEqual(inject.slice().sort(), ["credentials", "skills", "tools"]);
});

test("apply：注册 13 个 dianshu_* 工具且名字正确", () => {
  const ctx = fakeCtx();
  // volatile 字段形态 A：{get()} 访问器对象。
  const config = {
    apiUrl: { get: () => "https://api.dianshudata.com" },
    requestTimeoutMs: { get: () => 30000 },
  };
  apply(ctx, config);
  assert.deepEqual(
    ctx.registered.map((t) => t.name).sort(),
    [
      "dianshu_account",
      "dianshu_apis",
      "dianshu_call_api",
      "dianshu_data_analyze",
      "dianshu_data_inspect",
      "dianshu_dataset",
      "dianshu_download",
      "dianshu_login",
      "dianshu_orders",
      "dianshu_search",
      "dianshu_secure_usage",
      "dianshu_transactions",
      "dianshu_workspace",
    ],
  );
});

test("apply：裸值配置同样工作（宿主版本兼容）", async () => {
  const ctx = fakeCtx();
  apply(ctx, { apiUrl: "https://x.example", requestTimeoutMs: 5000 });
  const account = ctx.registered.find((t) => t.name === "dianshu_account");
  // 未登录现在按统一语义抛错（获取资料失败: 未登录…），不发网络——
  // 这里只验证裸值没把装配弄崩。
  // Signed-out now throws (hard error); bare values must not break wiring.
  await assert.rejects(() => account.execute({}, {}), /获取资料失败: 未登录/);
});

test("apply：技能 provider 挂载并发现包内 5 个技能", async () => {
  const ctx = fakeCtx();
  apply(ctx, {});
  assert.equal(ctx.providers.length, 1);
  const list = await ctx.providers[0].list();
  // v0.8.0: market + login + search + safe + usage（kb 技能仍在 docs/reserved）。
  assert.equal(list.length, 5);
});

test("apply：宿主缺 skills 缝时降级不崩，工具照注册", () => {
  const ctx = fakeCtx();
  delete ctx.skills;
  assert.doesNotThrow(() => apply(ctx, {}));
  assert.equal(ctx.registered.length, 13);
});

test("apply：credentials 缝缺席时走 env 兜底，status 正常应答", async () => {
  delete process.env.DIANSHU_TOKEN;
  const ctx = fakeCtx({ credentials: undefined });
  apply(ctx, {});
  const login = ctx.registered.find((t) => t.name === "dianshu_login");
  assert.match(await login.execute({ action: "status" }, {}), /未登录/);
});

test("bind 全流程：假凭据缝 + 假网络下的成功路径", async () => {
  // 记录层假缝 + 直接改写 client 太深，这里用 env 兜底层驱动登录：
  // 绑定动作本身走 tokens.set（modifyRecord 路径），getUserInfo 用
  // apiUrl 指向不可达域会抛网络错——所以我们只验「无缝时报错文案」。
  const ctx = fakeCtx({ credentials: undefined });
  apply(ctx, {});
  const login = ctx.registered.find((t) => t.name === "dianshu_login");
  await assert.rejects(
    () => login.execute({ action: "bind", token: "T" }, {}),
    (err) => /验证失败，已回滚/.test(err.message) || /凭据存储能力/.test(err.message),
  );
});

// 回归（0.5.2 装用失败 #7）：apply 里曾把 getCredentials 误写成
// `get credentials()` 属性名，token-store 解构拿不到，缝永远 undefined，
// 所有 bind 报「凭据存储能力」——替身必须带 modifyRecord 并断言被调用。
// (Regression: apply once passed a `credentials` getter instead of the
// `getCredentials` key the store destructures, so the seam was silently
// always undefined. Stub a real seam and assert modifyRecord runs.)
test("apply：credentials 缝存在时 bind 走 modifyRecord + 失败回滚", async () => {
  const stored = [];
  const deleted = [];
  const cred = {
    modifyRecord: async (key, fn) => {
      stored.push(key);
      return fn(undefined);
    },
    deleteRecord: async (key) => {
      deleted.push(key);
    },
    describeRecord: async () => ({ configured: false }),
  };
  const ctx = fakeCtx({ credentials: cred });
  // apiUrl 指向不可达端口：验证必然失败 → 先存后验 → 回滚。
  // Unreachable apiUrl: store succeeds, verify fails, rollback runs.
  apply(ctx, { apiUrl: "http://127.0.0.1:1" });
  const login = ctx.registered.find((t) => t.name === "dianshu_login");
  await assert.rejects(() => login.execute({ action: "bind", token: "regression-token" }, {}));
  assert.deepEqual(stored, ["dianshu/token"]);
  assert.deepEqual(deleted, ["dianshu/token"]);
});

// ── v0.7.1 组件身份改由 config.component 驱动（宿主不保证暴露 entry.id）──
// v0.7.1: identity comes from the row's own config; entry-id is fallback only.

test("apply：config.component 优先于 fiber 探测（fiber=dianshu 但 config=safe → safe 分支）", () => {
  const ctx = fakeCtx({ ctx: { fiber: { entry: { id: "dianshu" } } } });
  apply(ctx, { component: "safe", apiUrl: "http://127.0.0.1:1" });
  assert.equal(ctx.registered.length, 6, "config 说了算（safe 分支 6 工具，非 market 13）");
  assert.equal(ctx.routes.length, 0);
});

test("apply：config.component=safe → 安全柜分支（6 工具零路由）", () => {
  const ctx = fakeCtx();
  apply(ctx, { component: "safe" });
  assert.equal(ctx.registered.length, 6);
  assert.equal(ctx.routes.length, 0);
});

test("apply：撞名「already registered」→ 跳过并告警，激活不崩", () => {
  const seen = new Set();
  const dupRegister = (def) => {
    if (seen.has(def.name)) {
      throw new Error(`tool "${def.name}" is already registered (for a per-agent variant, register through that agent's \`agent.ctx\` instead)`);
    }
    seen.add(def.name);
  };
  const logs = [];
  const first = fakeCtx({ ctx: { tools: { register: dupRegister }, logger: () => ({ info: (m) => logs.push(String(m)), warn() {}, error() {}, debug() {} }) } });
  apply(first, { component: "market", apiUrl: "http://127.0.0.1:1" });
  assert.equal(seen.size, 13, "第一行正常注册 13 个");
  // 第二行（模拟旧 profile 两行都解析成 market）：不得抛错，撞名全部跳过。
  const second = fakeCtx({ ctx: { tools: { register: dupRegister }, logger: () => ({ info: (m) => logs.push(String(m)), warn() {}, error() {}, debug() {} }) } });
  apply(second, { component: "market", apiUrl: "http://127.0.0.1:1" });
  assert.equal(seen.size, 13, "第二行零新增");
  assert.ok(logs.some((l) => l.includes("already registered by another row — skipped")), "必须留跳过告警");
});

test("apply：未知 component 值 → 回落 market 并告警", () => {
  const logs = [];
  const ctx = fakeCtx({ ctx: { logger: () => ({ info: (m) => logs.push(String(m)), warn() {}, error() {}, debug() {} }) } });
  apply(ctx, { component: "wat", apiUrl: "http://127.0.0.1:1" });
  assert.equal(ctx.registered.length, 13);
  assert.ok(logs.some((l) => /unknown component/.test(l)));
});
