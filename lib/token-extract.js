/**
 * 把用户粘贴的「登录凭据片段」还原成站点 token。
 * Turn whatever the user pastes into the site token.
 *
 * 站点把 token 存在 cookie（键名 token，非 HttpOnly），所以从浏览器里拿到的
 * 往往不是干净的 token，而是整串 `document.cookie`（`a=1; token=eyJ...; b=2`），
 * 也可能带引号、Bearer 前缀、或者是一段 devtools 复制出来的 JSON。
 * 这里统一清洗，让用户「粘什么都能用」。
 */

/** token 只可能由这些字符组成（JWT 的 base64url + 点） */
const TOKEN_RE = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;

/**
 * 从粘贴内容里提取 token。
 *
 * 支持：
 *   - 裸 token（JWT 三段式）
 *   - `a=1; token=eyJ...; b=2`（document.cookie 整串）
 *   - `"token":"eyJ..."` / `{"token":"eyJ..."}`（JSON）
 *   - `Bearer eyJ...`
 *   - 带引号/换行/空格的脏输入
 *
 * @param {string} raw 用户粘贴的原文
 * @returns {string} 清洗后的 token；识别不出返回空串
 */
export function extractToken(raw) {
  let text = String(raw ?? "").trim();
  if (!text) return "";

  // 去掉整体包裹的引号（单引号/双引号/反引号）
  if (/^["'`]/.test(text) && /["'`]$/.test(text) && text.length > 1) {
    text = text.slice(1, -1).trim();
  }
  // 去掉 Bearer 前缀
  text = text.replace(/^Bearer\s+/i, "").trim();

  // 裸 token：直接认
  if (TOKEN_RE.test(text)) return text;

  // 形如 key=value; key2=value2 —— 优先找 name 为 token 的那一段
  const cookiePairs = text.split(";");
  for (const pair of cookiePairs) {
    const idx = pair.indexOf("=");
    if (idx <= 0) continue;
    const name = pair.slice(0, idx).trim();
    const value = pair.slice(idx + 1).trim().replace(/^["']|["']$/g, "");
    if (name === "token" && value) return value;
  }

  // JSON 形态：取最长的 "token":"..." 值
  const jsonMatch = /"token"\s*:\s*"([^"]+)"/.exec(text);
  if (jsonMatch) return jsonMatch[1].trim();

  // 兜底：文本里出现三段式 JWT 就取第一个
  const jwtMatch = /[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/.exec(text);
  if (jwtMatch) return jwtMatch[0];

  // 再兜底：认不出结构就整体当凭据（去掉空白）。
  // 宁可交出去让服务端判，也不要因为本地规则把用户的凭据吃掉——
  // 早期版本这里直接返回空串，导致「粘对了也报缺参」。
  const compact = text.replace(/\s+/g, "");
  return compact;
}
