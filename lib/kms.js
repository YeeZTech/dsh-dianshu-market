import { activeEnv } from "./env.js";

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
/** 生产 KMS 地址（兼容常量；运行期用 activeEnv().kms）/ production KMS base for reference. */
/**
 * 当前 KMS 地址：优先用注入的（读配置的 kmsUrl），否则跟随环境。
 * Live KMS base — an injected getter (config `kmsUrl`) wins over the env preset.
 * @param {(() => string)|undefined} getBase
 */
function kmsBase(getBase) {
  const explicit = typeof getBase === "function" ? getBase() : "";
  return explicit || activeEnv().kms;
}


/**
 * 创建 KMS 客户端。
 * @param {object} deps {fetchImpl, log}
 */
export function createKmsClient({ fetchImpl = fetch, log = () => {}, getKmsBase } = {}) {
  return {
    /** 用典枢 JWT 换 client_token */
    async login(jwt, signal) {
      const res = await fetchImpl(`${kmsBase(getKmsBase)}/v1/auth/jwt/login`, {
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
        `${kmsBase(getKmsBase)}/v1/secret/data/dianshu/users/${encodeURIComponent(String(userNo))}/auth-password`,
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
