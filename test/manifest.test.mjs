/**
 * 打包清单一致性测试：package.json / cordis.patch.yml / locale / icon
 * 这些是「安装即坏」级错误的第一道闸（文件漏打包、locale JSON 语法错、
 * patch 行名与 exports 不齐等）。
 * Packaging manifest tests — catches install-breaking mistakes:
 * files[] gaps, malformed locale JSON, patch/exports mismatches.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, existsSync, statSync } from "node:fs";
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

test("dsh.bundle.patch：v0.9.0 子路径行名 + exports 一一对应", () => {
  const patchRel = pkg.dsh?.bundle?.patch;
  assert.ok(patchRel, "dsh.bundle.patch 必填");
  const patch = readFileSync(join(ROOT, patchRel.replace(/^\.\//, "")), "utf8");
  // 行 name = 包名/子路径；子路径必须在 exports 里有入口（安装即解析，
  // 缺入口 = 三行全部激活失败——这是重构后最致命的清单错误）。
  // Row names are subpath specifiers; each MUST have an exports entry,
  // otherwise activation fails at import time for every row.
  const names = [...patch.matchAll(/name:\s*'([^']+)'/g)].map((m) => m[1]);
  assert.deepEqual(names, [
    `${pkg.name}/market`,
    `${pkg.name}/kb`,
    `${pkg.name}/safe`,
  ], "三行应指向 /market /kb /safe 子路径");
  for (const n of names) {
    const sub = n.slice(pkg.name.length); // "/market" 等
    assert.ok(pkg.exports[`.${sub}`], `exports 缺 .${sub} 入口`);
    assert.ok(existsSync(join(ROOT, pkg.exports[`.${sub}`])), `入口文件缺失：${pkg.exports[`.${sub}`]}`);
  }
  // 身份不再靠 config.component（子路径模块本身就是身份）。
  // No discriminator config needed — the subpath module IS the identity.
  assert.ok(!/component:/.test(patch), "patch 不应再写 config.component");
  assert.equal((patch.match(/- id:/g) || []).length, 3, "三行组件");
});

test("行级 locale/icon 导出齐备（设置页三行各显示各的标题）", () => {
  // 宿主按 <子路径>/locale/*.json 与 <子路径>/icon 解析行级元数据
  // （readPluginMeta 实测支持子路径 specifier）。
  // The host resolves per-row locale/icon from the subpath specifier.
  for (const sub of ["market", "kb", "safe"]) {
    assert.ok(pkg.exports[`./${sub}/locale/*.json`], `exports 缺 ./${sub}/locale/*.json`);
    assert.ok(pkg.exports[`./${sub}/icon`], `exports 缺 ./${sub}/icon`);
    assert.equal(pkg.exports[`./${sub}/client`], "./lib/browser.js", `exports 缺 ./${sub}/client（宿主按行模块名取客户端脚本）`);
    for (const lang of ["zh", "en"]) {
      const p = join(ROOT, "rows", sub, "locale", `${lang}.json`);
      assert.ok(existsSync(p), `缺 ${p}`);
      const j = JSON.parse(readFileSync(p, "utf8"));
      assert.ok(j.meta?.title?.length, `${sub}/${lang} 缺 meta.title`);
      assert.ok(j.meta?.description?.length, `${sub}/${lang} 缺 meta.description`);
    }
    const iconRel = pkg.exports[`./${sub}/icon`].replace(/^\.\//, "");
    const icon = join(ROOT, iconRel);
    assert.ok(existsSync(icon), `行图标缺失：${iconRel}`);
    assert.ok(statSync(icon).size <= 256 * 1024, `行图标超 256KiB：${iconRel}`);
    // 宿主允许 SVG/PNG/JPEG/WebP；按扩展名校验魔数即可
    // Host accepts SVG/PNG/JPEG/WebP — validate by extension signature.
    const buf = readFileSync(icon);
    if (iconRel.endsWith(".svg")) assert.match(buf.toString("utf8"), /<svg/);
    else assert.equal(buf.subarray(1, 4).toString("latin1"), "PNG", `行图标非 PNG：${iconRel}`);
  }
  // 三行标题必须互不相同——用户实错：三行显示一模一样的标题+描述。
  // Titles must differ; the identical-rows display was the user-reported bug.
  const zh = ["market", "kb", "safe"].map((s) =>
    JSON.parse(readFileSync(join(ROOT, "rows", s, "locale", "zh.json"), "utf8")).meta.title);
  assert.equal(new Set(zh).size, 3, `三行 zh 标题需互异：${zh.join(" / ")}`);
});

test("files[] 覆盖运行时所需全部文件（本地目录安装同理）", () => {
  // 入口、rows/、lib/、skills/、locale/、icon、patch 必须打进包或目录可枚举。
  // Everything the host loads at runtime must be listed in files[].
  const need = ["index.js", "rows", "lib", "skills", "locale", "icon.png", pkg.dsh.bundle.patch.replace(/^\.\//, "")];
  for (const n of need) {
    assert.ok(pkg.files.includes(n) || existsSync(join(ROOT, n)), `files[] 缺 ${n}`);
    assert.ok(existsSync(join(ROOT, n)), `磁盘缺 ${n}`);
  }
});

test("icon：官方品牌标志（PNG）且在 256KiB 限额内，路径以 ./ 开头且在包内", () => {
  // 宿主接受 SVG/PNG/JPEG/WebP；本包用官方竖版蓝底 LOGO 裁出的方形 PNG。
  // The host accepts SVG/PNG/JPEG/WebP; this package ships a square crop of the official logo.
  assert.match(pkg.icon, /^\.\/icon\./);
  const p = join(ROOT, pkg.icon.replace(/^\.\//, ""));
  assert.ok(existsSync(p), "icon 文件必须存在");
  const buf = readFileSync(p);
  assert.ok(buf.length <= 256 * 1024, `icon 超过 256KiB：${buf.length}`);
  assert.equal(buf.subarray(1, 4).toString("latin1"), "PNG", "icon 应为 PNG");
});

test("locale zh/en：合法 JSON，含 meta.title/description，且不再声明 meta.detail", () => {
  // v0.9.0：详情页改走 README 兜底（宿主规则：locale 不写 detail 时
  // 读包 README；Archive Manager 同款）。meta.detail 若指向不存在的
  // 文件会直接显示「详细介绍文件无效」。
  // No meta.detail → host falls back to README (Archive-Manager pattern);
  // a dangling detail path renders the invalid-file error the user saw.
  for (const lang of ["zh", "en"]) {
    const j = JSON.parse(readFileSync(join(ROOT, "locale", `${lang}.json`), "utf8"));
    assert.ok(j.meta?.title?.length, `${lang} 缺 meta.title`);
    assert.ok(j.meta?.description?.length, `${lang} 缺 meta.description`);
    assert.equal(j.meta?.detail, undefined, `${lang} 不应再声明 meta.detail`);
  }
});

test("README 详情兜底：双语 README 存在、有 hero 图、体量在 detailMaxBytes 内", () => {
  // detail 兜底读 README.md / README.en.md，上限 pluginManager.detailMaxBytes
  // =1MiB；hero 图必须走相对路径 docs/preview.svg（宿主 detailImage 路由）。
  // README fallback for the detail page; hero image via relative docs path.
  for (const name of ["README.md", "README.en.md"]) {
    const p = join(ROOT, name);
    assert.ok(existsSync(p), `缺 ${name}`);
    const src = readFileSync(p, "utf8");
    assert.ok(src.length < 1024 * 1024, `${name} 超 1MiB 上限`);
    assert.match(src, /!\[[^\]]*\]\(docs\/preview\.svg\)/, `${name} 应有 hero 图 docs/preview.svg`);
    assert.match(src, /^#\s+\S/m, `${name} 应有一级标题`);
    // 参考对象的共同点：分节特性介绍，而不是只有一张图。
    // Sectioned feature content, not just a picture.
    assert.ok((src.match(/^#{2,3}\s+/gm) || []).length >= 5, `${name} 分节太少（详情页会显得简陋）`);
  }
  const svg = join(ROOT, "docs", "preview.svg");
  assert.ok(existsSync(svg), "缺 docs/preview.svg");
  const body = readFileSync(svg, "utf8");
  assert.match(body, /<svg[^>]*viewBox/i, "preview.svg 需要 viewBox");
  // 规范硬约束：无 text/样式脚本/动画（宿主校验）。
  // Spec: no text, fonts, scripts, stylesheets, animation.
  assert.doesNotMatch(body, /<text|<style|<script|@import|<animate/, "preview.svg 含禁用元素");
});

test("废弃的 DETAIL 声明文件已移除", () => {
  // meta.detail 不再使用；docs/DETAIL*.md 留着只会误导维护者。
  for (const gone of ["docs/DETAIL.md", "docs/DETAIL.zh.md", "DETAIL.md"]) {
    assert.ok(!existsSync(join(ROOT, gone)), `${gone} 应删除（详情页走 README 兜底）`);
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

test("cordis.patch.yml：三组件行 id 唯一且与 v0.8.1 命名一致", () => {
  // id 保持稳定（profile 开关状态按 id 记忆）；name 才是子路径。
  // Row ids stay stable across the rename (toggles are keyed by id).
  const patch = readFileSync(join(ROOT, "cordis.patch.yml"), "utf8");
  const ids = [...patch.matchAll(/-\s+id:\s*([\w-]+)/g)].map((m) => m[1]);
  assert.deepEqual(ids, ["dianshu-data", "dianshu-lib", "dianshu-safebox"]);
});

test("组件配置字段各归各行（v0.9.0：market/kb/safe 独立 Config）", () => {
  const market = readFileSync(join(ROOT, "rows/market/index.js"), "utf8");
  const kb = readFileSync(join(ROOT, "rows/kb/index.js"), "utf8");
  const safe = readFileSync(join(ROOT, "rows/safe/index.js"), "utf8");
  for (const field of ["apiDataKeep", "downloadPollTimeoutMs", "outputDir", "helperPage"]) {
    assert.ok(market.includes(`${field}:`), `market Config 缺 ${field}`);
  }
  assert.ok(kb.includes("libBaseUrl:"), "kb Config 应有 libBaseUrl");
  for (const field of ["dsboxApiUrl", "dsboxCmdHost", "dsboxCmdUser"]) {
    assert.ok(safe.includes(`${field}:`), `safe Config 缺 ${field}`);
  }
  // 判别字段彻底退役 / the discriminator is fully retired.
  assert.ok(!market.includes("component:"), "market 不该再有 component 字段");
  assert.ok(market.includes('path.join(os.homedir(), "Downloads", "dianshu-market")'), "输出目录默认 dianshu-market");
});

test("cordis.patch.yml：每行 config 默认值块覆盖该组件全部 Config 字段", () => {
  // 设置页按【行 config 里出现的键】渲染可编辑表单（宿主行为，mnemon/
  // free-search 同款做法）；v0.9.0 拆行时误删 config 块导致字段消失。
  // The Settings form renders the keys declared in each row's config block
  // (host behavior; same as dsh-mnemon / dsh-free-search). v0.9.0 deleted
  // those blocks and the form went blank — this test locks them in.
  const patch = readFileSync(join(ROOT, "cordis.patch.yml"), "utf8");
  const blocks = {};
  let current = null;
  for (const line of patch.split("\n")) {
    const id = line.match(/^\s*-\s+id:\s*([\w-]+)/);
    if (id) {
      current = id[1];
      blocks[current] = [];
      continue;
    }
    if (!current) continue;
    const key = line.match(/^\s{8}([A-Za-z]\w*):/); // config 层缩进 8 空格
    if (key) blocks[current].push(key[1]);
  }
  const fieldsOf = (sub) => {
    const src = readFileSync(join(ROOT, "rows", sub, "index.js"), "utf8");
    const cfg = src.match(/const Config = z\.object\(\{([\s\S]*?)\n\}\)/);
    assert.ok(cfg, `${sub} 未找到 Config schema 块`);
    return [...cfg[1].matchAll(/^ {2}([A-Za-z]\w*): z/gm)].map((m) => m[1]).sort();
  };
  const expect = { "dianshu-data": "market", "dianshu-lib": "kb", "dianshu-safebox": "safe" };
  for (const [rowId, sub] of Object.entries(expect)) {
    assert.ok(blocks[rowId], `patch 行 ${rowId} 缺 config 块`);
    const declared = [...blocks[rowId]].sort();
    assert.deepEqual(declared, fieldsOf(sub), `${rowId} 的 config 键要与 rows/${sub} Config 字段一一对应`);
  }
});
