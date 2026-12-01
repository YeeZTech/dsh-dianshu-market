/**
 * lib/schema-dsl.test.mjs — 宿主 schema DSL 规则的本地回归验证测试。
 * Local parity tests for the host's tool-schema DSL rules.
 *
 * 背景：0.3.0 装用失败（parameters.query.additionalProperties must be
 * explicitly true or false）暴露了盲区——宿主 defineTool 在注册时才编译
 * schema，且首错即抛。本测试用 lib/schema-dsl.js（对宿主
 * dsh-tools/src/schema.ts + json-schema.ts 的纯 JS 复刻）把全部 12 个
 * 工具规格一次校验完，收集【所有】违规。
 * Background: the v0.3.0 activation failure proved the host validates
 * schemas only at registration (throwing on the FIRST violation). This
 * suite runs the ported validator over every spec and collects them all.
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import { validateToolSpec } from "../lib/schema-dsl.js";
import { buildToolSpecs } from "../lib/tools.js";

/** 空转依赖：规格工厂只建闭包，不调任何方法。
 *  No-op deps: the spec factory only builds closures. */
const specs = buildToolSpecs({
  client: {},
  tokens: { read: async () => "" },
});

test("全部工具规格通过宿主 DSL 规则校验（零违规）", () => {
  assert.ok(specs.length >= 12, "至少 12 个工具");
  const report = [];
  for (const spec of specs) {
    for (const v of validateToolSpec(spec)) report.push(`${spec.name}: ${v}`);
  }
  // 断言消息直接打印违规清单，方便一眼看全（宿主只会一次报一条）。
  // Print every violation at once — unlike the host's first-error throw.
  assert.deepEqual(report, [], `schema DSL violations:\n${report.join("\n")}`);
});

test("object 节点缺 additionalProperties → 违规（0.3.0 装用失败回归）", () => {
  const bad = {
    name: "x",
    description: "d",
    parameters: { q: { type: "object", description: "obj" } },
    output: { schema: { type: "string" }, render: () => [] },
    execute: async () => "",
  };
  const v = validateToolSpec(bad);
  assert.deepEqual(v, ["parameters.q.additionalProperties must be explicitly true or false"]);
});

test("嵌套 object / items.object 同样强制显式 openness", () => {
  const bad = {
    name: "x",
    description: "d",
    parameters: {
      outer: {
        type: "object",
        additionalProperties: false,
        properties: {
          inner: { type: "object" }, // 缺 additionalProperties
        },
      },
      arr: { type: "array", items: { type: "object", properties: {} } }, // 同缺
    },
    output: { schema: { type: "string" }, render: () => [] },
    execute: async () => "",
  };
  const v = validateToolSpec(bad);
  assert.ok(v.includes("parameters.outer.properties.inner.additionalProperties must be explicitly true or false"));
  assert.ok(v.includes("parameters.arr.items.additionalProperties must be explicitly true or false"));
});

test("required 只认字面量 true；enum/const 必须与 type 匹配", () => {
  const bad = {
    name: "x",
    description: "d",
    parameters: {
      a: { type: "string", required: "yes" },
      b: { type: "integer", enum: ["1", 2] },
      c: { type: "string", const: 7 },
      d: { type: "string", enum: ["p", "q"], const: "r" },
    },
    output: { schema: { type: "string" }, render: () => [] },
    execute: async () => "",
  };
  const v = validateToolSpec(bad);
  assert.ok(v.some((m) => m.includes("parameters.a.required must be true when present")));
  assert.ok(v.some((m) => m.includes("parameters.b.enum must be a non-empty array of integer values")));
  assert.ok(v.some((m) => m.includes("parameters.c.const must be a string value")));
  assert.ok(v.some((m) => m.includes("parameters.d.const must be one of")));
});

test("oneOf 至少两分支且不与 type 并存；未知键一律拒绝", () => {
  const bad = {
    name: "x",
    description: "d",
    parameters: {
      u: { oneOf: [{ type: "string" }] },
      t: { type: "string", minLength: 3 },
      j: { type: "json", properties: {} },
    },
    output: { schema: { type: "object", additionalProperties: false }, render: () => [] },
    execute: async () => "",
  };
  const v = validateToolSpec(bad);
  assert.ok(v.some((m) => m.includes("parameters.u.oneOf must be an array of at least two value schemas")));
  assert.ok(v.some((m) => m.includes("parameters.t.minLength is not supported by the value schema DSL")));
  assert.ok(v.some((m) => m.includes("parameters.j.properties is not supported by the value schema DSL")));
});

test("defineTool 层：timeoutMs 必须为正有限数，render/execute 必须是函数", () => {
  const bad = {
    name: "x",
    description: "d",
    timeoutMs: -5,
    parameters: {},
    output: { schema: { type: "string" }, render: "not-a-function" },
    execute: "nope",
  };
  const v = validateToolSpec(bad);
  assert.ok(v.some((m) => m.includes("timeoutMs must be a positive finite number")));
  assert.ok(v.some((m) => m.includes("output.render must be a function")));
  assert.ok(v.some((m) => m.includes("execute must be a function")));
});

test("output.schema 根上下文不允许 required 键", () => {
  const bad = {
    name: "x",
    description: "d",
    parameters: {},
    output: {
      schema: { type: "object", additionalProperties: false, properties: {}, required: true },
      render: () => [],
    },
    execute: async () => "",
  };
  const v = validateToolSpec(bad);
  assert.ok(v.some((m) => m.includes("output.schema.required is not supported by the value schema DSL")));
});
