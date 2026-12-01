/**
 * 宿主工具 schema DSL 的本地校验器
 * Local mirror of the host's author-facing tool-schema DSL validator.
 *
 * 为什么存在：defineTool 的参数/输出 schema 只在【宿主内】编译
 * （@deepseek-ai/dsh-tools/src/schema.ts 的 runSchemaCompiler +
 * json-schema.ts 的 assertSupportedJsonSchema），宿主遇到第一处违规就
 * throw——装用时才爆炸，报错还一次只报一条。0.3.0 装用失败
 * （parameters.query.additionalProperties must be explicitly true or false）
 * 就是因为本地测试完全没跑这套规则。
 * Why: the host compiles tool schemas only at registration and throws on the
 * FIRST violation, so plugin authors learn about schema bugs at install
 * time, one at a time. The v0.3.0 activation failure proved our test suite
 * never exercised these rules.
 *
 * 本模块用纯 JS 镜像同一套规则，但【收集全部违规】而不是首错即抛，
 * 让 `npm test` 一次性暴露所有问题。规则出处逐条对应宿主源码：
 * This pure-JS mirror enforces the same rules but collects ALL violations.
 *
 * 宿主规则摘要 / rule summary (schema.ts + json-schema.ts):
 * 1. 参数根是「隐式开放对象」：parameters 是 { 属性名: 属性spec } 映射，
 * 属性 spec 可带 `required: true`（且只认字面量 true）。
 * 2. 每个节点允许的键 = 注解(description/title/default/examples) +
 * 该 type 对应的约束键；其余键一律拒绝。
 * 3. `type:"object"` 必须【显式】声明 additionalProperties: true|false
 *    ——没有默认值可依赖（宿主原文：must be explicitly true or false）。
 * 4. `type:"array"` 的 items 可省略（接受任意 JSON）；给了就必须是值 spec。
 * 5. `enum` 必须是非空标量数组且与 type 匹配；`const` 必须是匹配标量，
 * 与 enum 同时出现时必须是 enum 成员。
 * 6. `oneOf` 至少 2 个分支，且不能与 type 并存；分支里不允许 required。
 * 7. `type:"json"` 是作者侧「任意无损 JSON」节点，只能带注解。
 * 8. description/title 必须是字符串；default/examples 必须是无损 JSON。
 * 9. defineTool 层：timeoutMs 必须是正的有限数；render/execute 必须是函数。
 */

/** 宿主 SCHEMA_TYPES（raw 层 7 种）+ 作者层独有的 json。 */
const RAW_TYPES = ["object", "array", "string", "number", "integer", "boolean", "null"];
const AUTHOR_TYPES = [...RAW_TYPES, "json"];

/** 注解键（宿主 ANNOTATION_KEYS）。 */
const ANNOTATIONS = ["description", "title", "default", "examples"];

/** 无损 JSON 值判定（对应宿主 isJsonValue 的语义子集）。
 *  Lossless-JSON check mirroring the host's isJsonValue semantics. */
function isJsonValue(v) {
  if (v === null) return true;
  const t = typeof v;
  if (t === "string" || t === "boolean") return true;
  if (t === "number") return Number.isFinite(v) && !Object.is(v, -0);
  if (t === "bigint" || t === "function" || t === "symbol" || t === "undefined") return false;
  if (Array.isArray(v)) return v.every(isJsonValue);
  if (Object.getPrototypeOf(v) !== Object.prototype && Object.getPrototypeOf(v) !== null) return false;
  return Object.values(v).every(isJsonValue);
}

/** 标量值是否匹配声明的标量 type（对应宿主 scalarMatches）。 */
function scalarMatches(type, v) {
  switch (type) {
    case "string": return typeof v === "string";
    case "number": return typeof v === "number" && Number.isFinite(v) && !Object.is(v, -0);
    case "integer": return typeof v === "number" && Number.isFinite(v) && Number.isInteger(v) && !Object.is(v, -0);
    case "boolean": return typeof v === "boolean";
    case "null": return v === null;
    default: return false;
  }
}

/** 普通对象记录判定（宿主 isJsonSchemaRecord 的宽松等价）。 */
function isRecord(v) {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/**
 * 校验一个「属性 spec」（parameters 根或 properties 映射的成员）。
 * Validate one property spec: value node + optional literal-`true` required.
 * @param {unknown} node
 * @param {string} path
 * @param {string[]} out 违规收集器 / violation sink
 */
function checkProperty(node, path, out) {
  if (!isRecord(node)) {
    out.push(`${path} must be a value schema object`);
    return;
  }
  // 宿主 schema.ts:293 —— required 存在时必须 === true。
  if ("required" in node && node.required !== true) {
    out.push(`${path}.required must be true when present`);
  }
  checkValue(node, path, out, true);
}

/**
 * 校验一个值 spec 节点（对应宿主 runSchemaCompiler 的 value 任务）。
 * @param {unknown} node
 * @param {string} path
 * @param {string[]} out
 * @param {boolean} inProperty 是否处于属性上下文（允许 required 键）
 */
function checkValue(node, path, out, inProperty) {
  if (!isRecord(node)) {
    out.push(`${path} must be a value schema object`);
    return;
  }

  // ── 注解键类型检查（宿主在 raw 层做，这里前置到作者层）──
  if ("description" in node && typeof node.description !== "string") {
    out.push(`${path}.description must be a string`);
  }
  if ("title" in node && typeof node.title !== "string") {
    out.push(`${path}.title must be a string`);
  }
  for (const k of ["default", "examples"]) {
    if (k in node && !isJsonValue(node[k])) {
      out.push(`${path}.${k} annotation must be lossless JSON data`);
    }
  }

  const allowed = new Set(ANNOTATIONS);
  if (inProperty) allowed.add("required");

  // ── oneOf 分支 ──
  if ("oneOf" in node) {
    allowed.add("oneOf");
    allowed.add("type"); // 宿主允许键里带 type，但 type+oneOf 并存会报错
    for (const k of Object.keys(node)) {
      if (!allowed.has(k)) out.push(`${path}.${k} is not supported by the value schema DSL`);
    }
    if ("type" in node) out.push(`${path} cannot declare both type and oneOf`);
    if (!Array.isArray(node.oneOf) || node.oneOf.length < 2) {
      out.push(`${path}.oneOf must be an array of at least two value schemas`);
    } else {
      node.oneOf.forEach((branch, i) => checkValue(branch, `${path}.oneOf[${i}]`, out, false));
    }
    return;
  }

  // ── type 分支 ──
  if (!("type" in node)) {
    out.push(`${path}.type must be ${AUTHOR_TYPES.join("/")}, or use oneOf`);
    return;
  }
  const type = node.type;
  if (typeof type !== "string" || !AUTHOR_TYPES.includes(type)) {
    out.push(`${path}.type must be one of ${AUTHOR_TYPES.join("/")}`);
    return;
  }
  allowed.add("type");

  if (type === "object") {
    allowed.add("properties");
    allowed.add("additionalProperties");
    for (const k of Object.keys(node)) {
      if (!allowed.has(k)) out.push(`${path}.${k} is not supported by the value schema DSL`);
    }
    // 宿主 schema.ts:368 —— 本次装用失败的确切规则。
    if (!("additionalProperties" in node) || typeof node.additionalProperties !== "boolean") {
      out.push(`${path}.additionalProperties must be explicitly true or false`);
    }
    if ("properties" in node) {
      if (!isRecord(node.properties)) {
        out.push(`${path}.properties must be an object of value schemas`);
      } else {
        for (const [k, child] of Object.entries(node.properties)) {
          checkProperty(child, `${path}.properties.${k}`, out);
        }
        // required 名字必须都在 properties 里（宿主 raw 层检查）。
        // （作者层 required 是逐属性标注，天然满足，无需额外检查。）
      }
    }
    return;
  }

  if (type === "array") {
    allowed.add("items");
    for (const k of Object.keys(node)) {
      if (!allowed.has(k)) out.push(`${path}.${k} is not supported by the value schema DSL`);
    }
    if ("items" in node) checkValue(node.items, `${path}.items`, out, false);
    return;
  }

  if (type === "json") {
    // 宿主 schema.ts:363 —— json 节点只能带注解（+type）。
    for (const k of Object.keys(node)) {
      if (!allowed.has(k)) out.push(`${path}.${k} is not supported by the value schema DSL`);
    }
    return;
  }

  // ── 标量类型 ──
  allowed.add("enum");
  allowed.add("const");
  for (const k of Object.keys(node)) {
    if (!allowed.has(k)) out.push(`${path}.${k} is not supported by the value schema DSL`);
  }
  if ("enum" in node) {
    if (!Array.isArray(node.enum) || node.enum.length === 0) {
      out.push(`${path}.enum must be a non-empty array of ${type} values`);
    } else if (!node.enum.every((v) => scalarMatches(type, v))) {
      out.push(`${path}.enum must be a non-empty array of ${type} values`);
    }
  }
  if ("const" in node) {
    if (!scalarMatches(type, node.const)) {
      out.push(`${path}.const must be a ${type} value`);
    } else if (Array.isArray(node.enum) && !node.enum.includes(node.const)) {
      out.push(`${path}.const must be one of ${path}.enum when both are declared`);
    }
  }
}

/**
 * 校验一个完整的 defineTool 规格（parameters 映射 + output.schema + 基本字段）。
 * Validate one full defineTool spec the way the host compiles it at
 * registration time — but collect every violation instead of throwing early.
 * @param {object} spec
 * @returns {string[]} 违规列表（空 = 合法）/ violations (empty = valid)
 */
export function validateToolSpec(spec) {
  const out = [];
  if (!isRecord(spec)) {
    return ["tool spec must be an object"];
  }
  if (typeof spec.name !== "string" || spec.name.length === 0) {
    out.push("name must be a non-empty string");
  }
  if (typeof spec.description !== "string" || spec.description.length === 0) {
    out.push(`${spec.name ?? "?"}.description must be a non-empty string`);
  }
  if (typeof spec.execute !== "function") {
    out.push(`${spec.name ?? "?"}.execute must be a function`);
  }
  // 宿主 schema.ts:575 —— timeoutMs 正的有限数。
  if (spec.timeoutMs !== undefined && (!Number.isFinite(spec.timeoutMs) || spec.timeoutMs <= 0)) {
    out.push(`defineTool(${spec.name}): timeoutMs must be a positive finite number`);
  }
  // 参数根：隐式开放对象 → 每个值是属性 spec（路径前缀 parameters.，
  // 与宿主报错文案 `parameters.query.additionalProperties …` 完全一致）。
  if (!isRecord(spec.parameters)) {
    out.push("parameters must be an object of value schemas");
  } else {
    for (const [k, child] of Object.entries(spec.parameters)) {
      checkProperty(child, `parameters.${k}`, out);
    }
  }
  // 输出：值 spec（根上下文不允许 required 键——宿主 allowRequired:false）。
  if (!isRecord(spec.output) || !("schema" in spec.output)) {
    out.push(`${spec.name ?? "?"}.output.schema is required`);
  } else {
    checkValue(spec.output.schema, "output.schema", out, false);
    if (typeof spec.output.render !== "function") {
      out.push(`${spec.name ?? "?"}.output.render must be a function`);
    }
  }
  return out;
}
