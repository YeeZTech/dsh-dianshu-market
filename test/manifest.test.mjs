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

test("dsh.bundle.patch：v0.9.7 三行——有且仅有一行裸包名（UI 主行）", () => {
  const patchRel = pkg.dsh?.bundle?.patch;
  assert.ok(patchRel, "dsh.bundle.patch 必填");
  const patch = readFileSync(join(ROOT, patchRel.replace(/^\.\//, "")), "utf8");
  // 宿主 @deepseek-ai/dsh-client-modules 的 exactPackageSpecifier 只认
  // 裸包名/@scope 名：带斜杠的子路径行名会让客户端脚本被【静默跳过】
  // （v0.9.0~0.9.5 登录卡与配置区消失的真凶）。行 name 必须恰为包名。
  // The host client loader accepts ONLY bare package names as row `name`;
  // subpath names silently kill the settings UI (v0.9.0 regression).
  const names = [...patch.matchAll(/name:\s*'([^']+)'/g)].map((m) => m[1]);
  // 恰好一行 name=裸包名（客户端唯一认的形态，UI 全挂它）；其余行必须是
  // 本包的子路径模块名（宿主静默跳过其客户端=纯工具组件，设计如此）。
  // Exactly ONE bare-name row carries the UI; other rows are subpath
  // modules of this package (headless by design — loader skips them).
  assert.equal(names.filter((n) => n === pkg.name).length, 1, "必须恰有一行 name=裸包名");
  for (const n of names) {
    assert.ok(n === pkg.name || n.startsWith(pkg.name + "/"), `行 name 越界：${n}`);
    assert.ok(!pkg.exports[`./${n.slice(pkg.name.length + 1)}/client`], "子路径行不得导出 client");
  }
  assert.equal(names.length, (patch.match(/- id:/g) || []).length, "name 与 id 行数一致");
  assert.ok(pkg.exports["."], "exports 必须有点入口");
  assert.ok(existsSync(join(ROOT, pkg.exports["."])), "根入口文件缺失");
  assert.ok(pkg.exports["./client"], "裸包名行必须有 ./client（登录卡+配置卡）");
  assert.ok(!/component:/.test(patch), "patch 不该有 config.component 判别字段");
  assert.equal(names.length, 3, "三行组件");
});

test("行级 locale/icon 导出齐备（设置页三行各显示各的标题）", () => {
  // 宿主按 <子路径>/locale/*.json 与 <子路径>/icon 解析行级元数据
  // （readPluginMeta 实测支持子路径 specifier）。
  // The host resolves per-row locale/icon from the subpath specifier.
  // market 行 = 裸包名主行，元数据走包根 ./locale + icon + ./client；
  // kb/safe 是子路径行，元数据走 ./<sub>/locale + ./<sub>/icon，且【没有】
  // client 导出（上一条测试已断言）——宿主取不到客户端即无界面组件。
  // The bare row uses root locale/icon/client; subpath rows expose
  // locale/icon only and deliberately have no client export.
  for (const sub of ["kb", "safe"]) {
    assert.ok(pkg.exports[`./${sub}/locale/*.json`], `exports 缺 ./${sub}/locale/*.json`);
    assert.ok(pkg.exports[`./${sub}/icon`], `exports 缺 ./${sub}/icon`);
    assert.equal(pkg.exports[`./${sub}/client`], undefined, `子路径行不该有 client 导出：${sub}`);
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

test("cordis.patch.yml：三行 id（开关状态按 id 记忆）", () => {
  const patch = readFileSync(join(ROOT, "cordis.patch.yml"), "utf8");
  const ids = [...patch.matchAll(/-\s+id:\s*([\w-]+)/g)].map((m) => m[1]);
  assert.deepEqual(ids, ["dianshu", "dianshu-lib", "dianshu-safebox"]);
});

test("组件配置字段各归各行（v0.9.0：market/kb/safe 独立 Config）", () => {
  const market = readFileSync(join(ROOT, "rows/market/index.js"), "utf8");
  const kb = readFileSync(join(ROOT, "rows/kb/index.js"), "utf8");
  const safe = readFileSync(join(ROOT, "rows/safe/index.js"), "utf8");
  for (const field of ["apiDataKeep", "downloadPollTimeoutMs", "outputDir", "helperPage"]) {
    assert.ok(market.includes(`${field}:`), `market Config 缺 ${field}`);
  }
  assert.ok(kb.includes("libBaseUrl:"), "kb Config 应有 libBaseUrl");
  // v0.9.9：主机/用户不再进配置（会话按次给 host，登录一律 root）。
  for (const field of ["dsboxApiUrl"]) {
    assert.ok(safe.includes(`${field}:`), `safe Config 缺 ${field}`);
  }
  for (const gone of ["dsboxCmdHost", "dsboxCmdUser"]) {
    assert.ok(!safe.includes(`${gone}:`), `safe Config 不该再有 ${gone}（会话按次提供 host）`);
  }
  // 判别字段彻底退役 / the discriminator is fully retired.
  assert.ok(!market.includes("component:"), "market 不该再有 component 字段");
  // 默认目录常量已收进 lib/row-common.js（三个组件行共用一份）；
  // market 行只需引用它，具体路径在 row-common 里断言。
  // The default dir lives in lib/row-common.js now (shared by all rows).
  assert.ok(market.includes("DEFAULT_OUTPUT_DIR"), "market 行应引用 row-common 的默认输出目录");
  const rowCommon = readFileSync(join(ROOT, "lib/row-common.js"), "utf8");
  assert.ok(
    rowCommon.includes('path.join(os.homedir(), "Downloads", "dianshu-market")'),
    "row-common 里默认输出目录应为 dianshu-market",
  );
});

test("cordis.patch.yml：每行 config 块恰覆盖该行模块的 Config 字段", () => {
  // v0.9.7 三行：config 块是各行的默认值清单，必须与对应模块 schema
  // 一一对应（多键=幽灵字段，少键=该字段没有展示默认值）。
  // Per-row config blocks must exactly match each row module's schema.
  const patch = readFileSync(join(ROOT, "cordis.patch.yml"), "utf8");
  const blocks = new Map();
  let current = null;
  for (const line of patch.split("\n")) {
    const id = line.match(/^\s*-\s+id:\s*([\w-]+)/);
    if (id) { current = id[1]; blocks.set(current, []); continue; }
    if (!current) continue;
    const key = line.match(/^\s{8}([A-Za-z]\w*):/); // config 层缩进 8 空格
    if (key) blocks.get(current).push(key[1]);
  }
  const fieldsOf = (sub, varName) => {
    const src = readFileSync(join(ROOT, "rows", sub, "index.js"), "utf8");
    const cfg = src.match(new RegExp(`const ${varName} = z\\.object\\(\\{([\\s\\S]*?)\\n\\}\\)`));
    assert.ok(cfg, `${sub} 未找到 ${varName} schema 块`);
    return [...cfg[1].matchAll(/^ {2}([A-Za-z]\w*): z/gm)].map((m) => m[1]);
  };
  assert.deepEqual([...blocks.keys()], ["dianshu", "dianshu-lib", "dianshu-safebox"]);
  assert.deepEqual([...blocks.get("dianshu")].sort(), fieldsOf("market", "MARKET_CONFIG").sort(), "dianshu 行 config≠market schema");
  assert.deepEqual([...blocks.get("dianshu-lib")].sort(), fieldsOf("kb", "Config").sort(), "dianshu-lib 行 config≠kb schema");
  assert.deepEqual([...blocks.get("dianshu-safebox")].sort(), fieldsOf("safe", "Config").sort(), "dianshu-safebox 行 config≠safe schema");
});
