/**
 * lib/skills.js 单元测试：frontmatter 解析 + 内置技能目录可被发现。
 * Skill-provider tests: frontmatter parsing + shipped skills discoverable.
 */
import { test } from "node:test";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import assert from "node:assert/strict";

import { PackageSkillProvider, SKILLS_DIR, parseFrontmatter } from "../lib/skills.js";

test("parseFrontmatter：基础 key/value 与引号剥离", () => {
  const r = parseFrontmatter('---\nname: a/b\ndescription: "quoted"\n---\nbody here\n');
  assert.equal(r.name, "a/b");
  assert.equal(r.description, "quoted");
  assert.match(r.body, /^body here/);
});

test("parseFrontmatter：description: | 块标量折叠为一段", () => {
  const r = parseFrontmatter("---\nname: x\ndescription: |\n 第一行\n 第二行\n---\nB");
  assert.equal(r.description, "第一行 第二行");
});

test("非法技能名的 SKILL.md 被过滤（宿主 /^ [a-z0-9-]+ $ 规则回归验证，防刷屏回归）", async () => {
  // 真实宿主会抛 `skill provider "dianshu-plugin" returned invalid skill name`
  // 并每轮刷屏（0.3.2 装用失败 #4）。provider 必须自己拦下非法名。
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dianshu-skills-"));
  fs.mkdirSync(path.join(dir, "weird"), { recursive: true });
  fs.writeFileSync(
    path.join(dir, "weird", "SKILL.md"),
    "---\nname: A/B Upper\ndescription: bad name must be skipped\n---\nbody",
  );
  fs.mkdirSync(path.join(dir, "ok"), { recursive: true });
  fs.writeFileSync(
    path.join(dir, "ok", "SKILL.md"),
    "---\nname: good-one\ndescription: valid nested skill\n---\nbody",
  );
  const skipped = [];
  const p = new PackageSkillProvider(dir, (m) => skipped.push(String(m)));
  const list = await p.list();
  assert.deepEqual(list.map((c) => c.name), ["good-one"]);
  assert.equal(skipped.length, 1, "非法名须留痕一条");
  fs.rmSync(dir, { recursive: true, force: true });
});

test("parseFrontmatter：无头/无 name 返回 undefined", () => {
  assert.equal(parseFrontmatter("# no head"), undefined);
  assert.equal(parseFrontmatter("---\ndescription: only\n---\nx"), undefined);
});

test("包内技能全部可发现（主 + login + search 嵌套 + safe + usage + article）", async () => {
  const p = new PackageSkillProvider();
  const list = await p.list();
  const names = list.map((c) => c.name).sort();
  assert.deepEqual(names, [
    "dianshu-dataset-article",
    "dianshu-login",
    "dianshu-market",
    "dianshu-safe",
    "dianshu-search",
    "dianshu-usage",
  ]);
  for (const c of list) {
    assert.equal(c.provider, p.name);
    assert.equal(c.source, "plugin");
    assert.ok(c.description.length > 8, `${c.name} 需要非空描述`);
    // 平名（宿主规则禁斜杠）后目录可嵌套：只断言「在 SKILLS_DIR 下且
    // 指向 SKILL.md」，不再要求 目录名==技能名。
    assert.ok(c.locator.path.startsWith(SKILLS_DIR + "/") && c.locator.path.endsWith("/SKILL.md"));
    assert.equal(c.resourceBase.kind, "directory");
    assert.equal(c.invocation.modelInvocable, true);
  }
});

test("get() 返回正文（不含 frontmatter）", async () => {
  const p = new PackageSkillProvider();
  const list = await p.list();
  const main = list.find((c) => c.name === "dianshu-market");
  const s = await p.get(main);
  assert.equal(s.name, "dianshu-market");
  assert.ok(!s.content.includes("---\nname:"), "正文应已剥离 frontmatter");
  assert.match(s.content, /dianshu_login/);
});

test("list() 响应 abort：宿主取消即中断", async () => {
  const p = new PackageSkillProvider();
  const ac = new AbortController();
  ac.abort();
  await assert.rejects(() => p.list({ signal: ac.signal }));
});
