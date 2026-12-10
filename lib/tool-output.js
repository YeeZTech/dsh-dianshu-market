/**
 * 工具输出规格的公共渲染器。
 * Shared output spec for string-typed tools.
 *
 * 宿主要求 `render` 返回 ContentBlock[]；早期 lib/tools.js 与
 * lib/lib-tools.js 各抄了一份，这里统一成一份（含 `String()` 兜底，
 * 防止 execute 返回非字符串时 render 崩掉）。
 * The host expects render() to return ContentBlock[]; both tool modules
 * used to duplicate this. One String() fallback keeps render safe.
 */

/**
 * 字符串输出：schema + 文本渲染器。
 * String output: schema plus text renderer.
 * @returns {{schema: {type: string}, render: (args: object, value: unknown) => Array<{type: "text", text: string}>}}
 */
export function stringOutput() {
  return {
    schema: { type: "string" },
    /**
     * @param {object} _args 工具入参（渲染未用到）/ tool args (unused)
     * @param {unknown} value execute 返回的文本 / returned text
     * @returns {Array<{type: "text", text: string}>}
     */
    render(_args, value) {
      return [{ type: "text", text: String(value ?? "") }];
    },
  };
}
