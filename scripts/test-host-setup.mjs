/**
 * 测试宿主包准备脚本（pretest 自动跑）。
 * Prepares the host-package test fixtures under node_modules (gitignored).
 *
 * 背景：@deepseek-ai/dsh-tools、dsh-credentials 只存在于 DSH 宿主内部
 * （app.asar），npm 上的版本过旧或不存在；本地 `node --test` 需要
 * `import '@deepseek-ai/dsh-tools'` 能解析。
 * Context: these host packages live inside the DSH app bundle; local
 * node:test still needs the bare specifiers to resolve.
 *
 * 策略：
 * - schemastery：优先软链本机 DSH profile 里的【真包】——真 API 校验，
 * 能立刻暴露 z.number().integer() 这类「替身 Proxy 不会报错、宿主却
 * 崩掉」的兼容问题（0.3.0 装用时就踩过这个）。找不到 profile 才退化为
 *   Proxy 替身。
 * - dsh-tools：恒为替身（defineTool 恒等返回即可，schema 编译只在宿主内发生）。
 * - dsh-credentials：index.js 并不静态 import 它，无需替身。
 */
import fs from "node:fs";
import path from "node:path";
import os from "node:os";

const root = path.dirname(path.dirname(new URL(import.meta.url).pathname));
const ai = path.join(root, "node_modules", "@deepseek-ai");
fs.mkdirSync(ai, { recursive: true });

/** 写一个最小 ESM 包 / write a minimal ESM package */
function writeStub(name, body) {
  const dir = path.join(ai, name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, "package.json"),
    JSON.stringify({ name: `@deepseek-ai/${name}`, version: "0.0.0-teststub", type: "module", main: "index.js" }),
  );
  fs.writeFileSync(path.join(dir, "index.js"), body);
}

// ── dsh-tools 替身：defineTool 跑真实 DSL 校验（lib/schema-dsl.js 镜像宿主）──
// The stub runs the ported host validator, so schema-DSL violations fail
// locally at registration exactly like the host would (宿主首错即抛、
// 这里收集全部 / host throws first-error, we collect all).
writeStub(
  "dsh-tools",
  `import { validateToolSpec } from "../../../lib/schema-dsl.js";
export function defineTool(def) {
  const violations = validateToolSpec(def);
  if (violations.length > 0) {
    throw new Error("unsupported JSON schema: " + violations.join("; "));
  }
  return def;
}
export default { defineTool };
`,
);

// ── schemastery：优先软链真包 ──────────────────────────────────
const real = path.join(
  os.homedir(),
  ".dsh/profiles/desktop/node_modules/@deepseek-ai/schemastery",
);
const link = path.join(ai, "schemastery");
const lstat = fs.existsSync(link) ? fs.lstatSync(link) : null;
// 已是软链就信任现状；普通目录（旧替身）才重建。
// Trust an existing symlink; only rebuild a plain stub directory.
if (!lstat || !lstat.isSymbolicLink()) {
  fs.rmSync(link, { recursive: true, force: true });
  if (fs.existsSync(real)) {
    fs.symlinkSync(real, link, "dir");
    console.log("[test-host] schemastery → 真包软链", real);
  } else {
    // 兜底替身：链式 Proxy，任何方法可调用（无真 API 校验力）。
    writeStub(
      "schemastery",
      `const chain = new Proxy(function () {}, {
  get: (_t, k) => (k === "then" ? undefined : chain),
  apply: () => chain,
});
const z = new Proxy({}, { get: () => (...a) => chain });
export default z;
`,
    );
    console.log("[test-host] schemastery → Proxy 替身（未找到宿主 profile 真包）");
  }
}
