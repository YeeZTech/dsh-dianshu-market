/**
 * KMS（密钥管理服务）客户端：登录换取 client_token、取 keystore 口令。
 * KMS client: JWT login + auth-password retrieval.
 *
 * 两步链路：
 * 典枢 JWT → POST /v1/auth/jwt/login → client_token
 *   client_token → GET /v1/secret/data/dianshu/users/{userNo}/auth-password → password
 *
 * Author: zhyyao
 */
const KMS_BASE = "https://kms.dianshudata.com";

/**
 * 创建 KMS 客户端。
 * @param {object} deps {fetchImpl, log}
 */
export function createKmsClient({ fetchImpl = fetch, log = () => {} } = {}) {
  return {
    /** 用典枢 JWT 换 client_token */
    async login(jwt, signal) {
      const res = await fetchImpl(`${KMS_BASE}/v1/auth/jwt/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        // 服务端要求的字段顺序/内容（顺序敏感）
        body: `{"role":"dianshu-user","jwt":"${jwt}"}`,
        signal,
      });
      const raw = await res.text();
      // 严格判 status != 200；Vault 错误体可能较长，截 1000。
      if (res.status !== 200) throw new Error(`KMS 登录返回 ${res.status}: ${raw.slice(0, 1000)}`);
      let json;
      try { json = JSON.parse(raw); } catch (err) { throw new Error(`解析 KMS 登录响应失败: ${err.message}`); }
      const token = json?.auth?.client_token;
      if (!token) throw new Error("KMS 登录响应缺少 client_token");
      log("KMS 登录成功");
      return token;
    },

    /** 用 client_token 取用户 keystore 口令（KV v2 双层 data）*/
    async getAuthPassword(userNo, clientToken, signal) {
      // 上游对 userNo 裸拼；此处 encodeURIComponent 是安全超集（纯数字 ID 等价）。
      const res = await fetchImpl(
        `${KMS_BASE}/v1/secret/data/dianshu/users/${encodeURIComponent(String(userNo))}/auth-password`,
        { headers: { "X-Vault-Token": clientToken }, signal },
      );
      const raw = await res.text();
      if (res.status !== 200) throw new Error(`KMS 获取授权密码返回 ${res.status}: ${raw.slice(0, 1000)}`);
      let json;
      try { json = JSON.parse(raw); } catch (err) { throw new Error(`解析 KMS secret 响应失败: ${err.message}`); }
      if (!json?.data) throw new Error("KMS secret 响应缺少 data");
      if (!json.data.data) throw new Error("KMS secret 响应缺少 data.data");
      const password = json.data.data.password;
      if (!password) throw new Error("KMS secret 响应缺少 password 字段");
      return password;
    },
  };
}
