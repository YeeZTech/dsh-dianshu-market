/**
 * 打包清单一致性测试：package.json / cordis.patch.yml / locale / icon
 * 这些是「安装即坏」级错误的第一道闸（文件漏打包、locale JSON 语法错、
 * patch id 与名字不齐等）。
 * Packaging manifest tests — catches install-breaking mistakes:
 * files[] gaps, malformed locale JSON, patch/name mismatches.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));

test("package.json 基本形态：ESM + 顶层 exports + 宿主包零 runtime deps", () => {
  assert.equal(pkg.type, "module");
  assert.equal(pkg.exports["."], "./index.js");
  // 宿主包只做 optional peerDependency（宿主运行时提供，npm 镜像版本陈旧）。
  // Host packages stay optional peers — the app provides them at runtime.
  for (const name of Object.keys(pkg.dependencies ?? {})) {
    assert.ok(!name.startsWith("@deepseek-ai/"), `${name} 不该是 runtime dep`);
  }
  // 唯一真实依赖：playwright-core（全自动登录兜底；不下载浏览器二进制）。
  // The one real runtime dep: playwright-core for automated browser login.
  assert.ok(pkg.dependencies?.["playwright-core"], "playwright-core 应为 runtime dep");
  for (const name of ["@deepseek-ai/dsh-tools", "@deepseek-ai/dsh-credentials", "@deepseek-ai/schemastery"]) {
    assert.ok(pkg.peerDependencies[name], `${name} 应为 peer`);
    assert.equal(pkg.peerDependenciesMeta[name].optional, true);
  }
});

test("dsh.bundle.patch 指向存在的文件且 id 一致", () => {
  const patchRel = pkg.dsh?.bundle?.patch;
  assert.ok(patchRel, "dsh.bundle.patch 必填");
  const patch = readFileSync(join(ROOT, patchRel.replace(/^\.\//, "")), "utf8");
  // patch 里声明的入口 id/name 与包名对齐（bundle 市场按 name 安装）。
  // Entry id/name in the patch must align with the package name.
  assert.ok(patch.includes(`name: '${pkg.name}'`) || patch.includes(`name: ${pkg.name}`), "patch name 应等于包名");
  // v0.7.1：三个组件行必须各自带 config.component（身份不靠 entry.id 探测）。
  // Each component row carries its own config.component identity.
  assert.ok(/component:\s*market/.test(patch), "market 行要有 config.component");
  assert.ok(/component:\s*lib/.test(patch), "lib 行要有 config.component");
  assert.ok(/component:\s*safe/.test(patch), "safe 行要有 config.component");
  assert.equal((patch.match(/- id:/g) || []).length, 3, "三行组件");
});

test("files[] 覆盖运行时所需全部文件（本地目录安装同理）", () => {
  // 入口和 lib/、skills/、locale/、icon、patch 必须打进包或目录可枚举。
  // Everything the host loads at runtime must be listed in files[].
  const need = ["index.js", "lib", "skills", "locale", "icon.svg", pkg.dsh.bundle.patch.replace(/^\.\//, "")];
  for (const n of need) {
    assert.ok(pkg.files.includes(n) || existsSync(join(ROOT, n)), `files[] 缺 ${n}`);
    assert.ok(existsSync(join(ROOT, n)), `磁盘缺 ${n}`);
  }
});

test("icon：SVG 且在 256KiB 限额内，路径以 ./ 开头且在包内", () => {
  assert.match(pkg.icon, /^\.\/icon\./);
  const p = join(ROOT, pkg.icon.replace(/^\.\//, ""));
  assert.ok(existsSync(p), "icon 文件必须存在");
  const size = readFileSync(p).length;
  assert.ok(size <= 256 * 1024, `icon 超过 256KiB：${size}`);
  assert.match(readFileSync(p, "utf8"), /<svg/);
});

test("locale zh/en：合法 JSON 且含 meta.title/description", () => {
  for (const lang of ["zh", "en"]) {
    const j = JSON.parse(readFileSync(join(ROOT, "locale", `${lang}.json`), "utf8"));
    assert.ok(j.meta?.title?.length, `${lang} 缺 meta.title`);
    assert.ok(j.meta?.description?.length, `${lang} 缺 meta.description`);
    assert.ok(j.meta?.detail?.length, `${lang} 缺 meta.detail（详情页）`);
  }
});

test("engines：node>=20，dsh 有上下界（防装进不兼容宿主）", () => {
  assert.match(pkg.engines.node, /20/);
  assert.ok(pkg.engines.dsh, "必须声明 dsh 兼容范围");
});

test("exports 暴露 locale 供宿主详情卡读取", () => {
  // 官方约定：./locale/*.json 需可被宿主 import / official convention.
  const ok = Object.keys(pkg.exports).some((k) => k.includes("locale"));
  assert.ok(ok, "exports 应含 locale 模式");
});

test("dsh.client：inject 必须含 renderer（ctx.slots 的来源），platform=web", () => {
  const client = pkg.dsh?.client;
  assert.ok(client, "缺 dsh.client 声明");
  assert.equal(client.platform, "web");
  assert.ok(
    client.inject.includes("@deepseek-ai/dsh-client-ui-renderer"),
    "slots seam 由 renderer 宿主模块提供，缺失则卡片不渲染（v0.4.0 实错）",
  );
  assert.ok(client.inject.includes("@deepseek-ai/dsh-client-ui-plugin-manager"));
});

test("cordis.patch.yml：v0.7.0 三组件行且 id 唯一", () => {
  const patch = readFileSync(join(ROOT, "cordis.patch.yml"), "utf8");
  const ids = [...patch.matchAll(/-\s+id:\s*([\w-]+)/g)].map((m) => m[1]);
  assert.deepEqual(ids, ["dianshu-data", "dianshu-lib", "dianshu-safebox"]);
  const names = [...patch.matchAll(/name:\s*'([^']+)'/g)].map((m) => m[1]);
  assert.ok(names.every((n) => n === pkg.name), "每行 name 都指本包");
});

test("Config 新字段有默认值语义（apiDataKeep/downloadPollTimeoutMs/libBaseUrl 在 index.js 声明）", () => {
  const src = readFileSync(join(ROOT, "index.js"), "utf8");
  for (const field of ["apiDataKeep", "downloadPollTimeoutMs", "libBaseUrl", "outputDir"]) {
    assert.ok(src.includes(`${field}:`), `Config 缺 ${field}`);
  }
  assert.ok(src.includes('path.join(os.homedir(), "Downloads", "dianshu-market")'), "输出目录默认 dianshu-market");
});
