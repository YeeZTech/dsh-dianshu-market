/**
 * lib/env.js：环境档位（production / test）与「显式配置优先」的切换语义。
 * Env presets: production/test defaults and explicit-override precedence.
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import * as envModule from "../lib/env.js";
import {
  ENV_NAMES, ENV_PRESETS, activeEnv, activeEnvName, normalizeEnvName, readEnvValue, setActiveEnv, siteBase, sitePage,
} from "../lib/env.js";
import { createClient } from "../lib/client.js";
import { datasetPageURL } from "../lib/format.js";
import { ssoStateCli } from "../lib/oauth.js";

/** 跑一段用例后把环境恢复成 production，避免污染同进程其它测试。 */
function inEnv(name, fn) {
  const prev = activeEnvName();
  try {
    setActiveEnv(name);
    return fn();
  } finally {
    setActiveEnv(prev);
  }
}

test("env：预设齐全，生产/测试都给出站点与五件套", () => {
  assert.deepEqual(ENV_NAMES, ["production", "test"]);
  for (const name of ENV_NAMES) {
    const e = ENV_PRESETS[name];
    for (const k of ["site", "api", "dos", "kms", "dataApi"]) {
      assert.equal(typeof e[k], "string", `${name}.${k}`);
      assert.match(e[k], /^https:\/\//, `${name}.${k} 必须是 https`);
    }
  }
  assert.equal(ENV_PRESETS.production.site, "https://dianshudata.com");
  assert.equal(ENV_PRESETS.test.site, "https://test.dianshudata.com");
  assert.equal(ENV_PRESETS.test.api, "https://test-api.dianshudata.com");
  assert.equal(ENV_PRESETS.test.dos, "https://test-dos.dianshudata.com");
});

test("env：默认生产；非法名字一律回退生产", () => {
  assert.equal(normalizeEnvName(undefined), "production");
  assert.equal(normalizeEnvName(""), "production");
  assert.equal(normalizeEnvName("PROD"), "production");
  assert.equal(normalizeEnvName("  test "), "test");
  assert.equal(normalizeEnvName("staging"), "production");
});

test("env：volatile 的 {get()} 包装必须解包，否则静默回退生产", () => {
  // 宿主 effectiveConfig 里 volatile 字段是 {get()} 对象：不解包就会被
  // normalizeEnvName 判成非法值 → production（页面链接带生产域名的根因）
  assert.equal(readEnvValue({ get: () => "test" }), "test");
  assert.equal(readEnvValue({ get: () => " production " }), "production");
  assert.equal(readEnvValue({ get: () => undefined }), "production");
  assert.equal(readEnvValue("test"), "test");
  assert.equal(readEnvValue(undefined), "production");
  assert.equal(readEnvValue(null), "production");
});

test("env：切到测试后站点、页面链接、CLI 回调全部跟随", () => {
  inEnv("test", () => {
    assert.equal(siteBase(), "https://test.dianshudata.com");
    assert.equal(sitePage("/dataDetail/9"), "https://test.dianshudata.com/dataDetail/9");
    assert.equal(sitePage("dataDetail/9"), "https://test.dianshudata.com/dataDetail/9");
    assert.equal(ssoStateCli(), "https://test.dianshudata.com/cliCallback");
    assert.equal(datasetPageURL(9, "dataset"), "https://test.dianshudata.com/dataDetail/9");
    assert.equal(datasetPageURL(9, "api"), "https://test.dianshudata.com/dataAPIDetail/9");
  });
});

test("env：切到测试后 API 请求打到 test-api（Origin/Referer 同步换）", async () => {
  // 异步用例必须自己 try/finally：同步版 inEnv 会在 promise 完成前就恢复环境。
  const prev = activeEnvName();
  setActiveEnv("test");
  try {
    const seen = [];
    const client = createClient({
      getApiBase: () => activeEnv().api,
      getToken: () => "tk",
      log: () => {},
      fetchImpl: async (url, init) => {
        seen.push({ url, init });
        return {
          ok: true,
          status: 200,
          async json() {
            return { resultCode: 100, data: { userNo: "u1" } };
          },
        };
      },
    });
    const info = await client.getUserInfo();
    assert.equal(info.userNo, "u1");
    assert.equal(seen.length, 1);
    assert.equal(seen[0].url, "https://test-api.dianshudata.com/login/getUserInfo");
    assert.equal(seen[0].init.headers.Origin, "https://test.dianshudata.com");
    assert.equal(seen[0].init.headers.Referer, "https://test.dianshudata.com/");
  } finally {
    setActiveEnv(prev);
  }
});

test("env：恢复生产后 URL 回到正式域名（状态不粘住）", () => {
  inEnv("production", () => {
    assert.equal(activeEnv().api, "https://api.dianshudata.com");
    assert.equal(datasetPageURL(9, "dataset"), "https://dianshudata.com/dataDetail/9");
  });
  assert.equal(activeEnvName(), "production");
});

test("env：切到测试环境后安全柜地址为空，工具明确报未配置（不回落生产）", async () => {
  const { createDsboxClient } = await import("../lib/dsbox-client.js");
  const prev = activeEnvName();
  setActiveEnv("test");
  try {
    const client = createDsboxClient({
      getToken: async () => "tk",
      log: () => {},
      fetchImpl: async () => {
        throw new Error("不该发请求");
      },
    });
    await assert.rejects(() => client.balance(), /安全柜服务地址未配置（当前环境 test）/);
  } finally {
    setActiveEnv(prev);
  }
});

test("env：生产环境安全柜请求打到 dsbox-api", async () => {
  const { createDsboxClient } = await import("../lib/dsbox-client.js");
  const prev = activeEnvName();
  setActiveEnv("production");
  const seen = [];
  try {
    const client = createDsboxClient({
      getToken: async () => "tk",
      log: () => {},
      fetchImpl: async (url) => {
        seen.push(url);
        return {
          ok: true,
          status: 200,
          async json() {
            return { resultCode: 200, data: { balance: "0" } };
          },
        };
      },
    });
    await client.balance();
    assert.equal(seen[0], "https://dsbox-api.dianshudata.com/api/user/balance");
  } finally {
    setActiveEnv(prev);
  }
});

test("env：resolveEndpoint——留空跟随环境、旧默认值在测试环境被忽略、自定义值永远优先", () => {
  const { resolveEndpoint } = envModule;
  const prev = activeEnvName();
  try {
    setActiveEnv("production");
    assert.equal(resolveEndpoint("api", ""), "https://api.dianshudata.com");
    assert.equal(resolveEndpoint("api", "https://api.dianshudata.com"), "https://api.dianshudata.com");
    assert.equal(resolveEndpoint("domainBackend", ""), "https://dsbox.dianshudata.com/api");

    setActiveEnv("test");
    // 老 profile 里写死的生产默认值：切到测试后被识别为「未配置」，跟着换域
    assert.equal(resolveEndpoint("api", "https://api.dianshudata.com"), "https://test-api.dianshudata.com");
    assert.equal(resolveEndpoint("dos", "https://dos.dianshudata.com"), "https://test-dos.dianshudata.com");
    assert.equal(resolveEndpoint("kms", "https://kms.dianshudata.com"), "https://test-kms.dianshudata.com");
    // 测试环境没有的地址：解析成空，调用方会明确报「未配置」
    assert.equal(resolveEndpoint("dsbox", "https://dsbox-api.dianshudata.com"), "");
    // 显式自定义的值不被吃掉
    assert.equal(resolveEndpoint("api", "https://api.example.com"), "https://api.example.com");
  } finally {
    setActiveEnv(prev);
  }
});

test("env：注入 provider 后环境名现读现用（volatile 改 env 无需重新 apply）", () => {
  const { setEnvProvider, activeEnvName: name } = envModule;
  const prev = name();
  try {
    envModule.setActiveEnv("production");
    // 没注入 provider 时，只有 setActiveEnv 能改
    assert.equal(name(), "production");

    // 模拟宿主配置：volatile 字段改了但 apply 没重跑
    let live = "test";
    setEnvProvider(() => live);
    assert.equal(name(), "test", "读环境时应跟随 provider 的最新值");
    assert.equal(envModule.siteBase(), "https://test.dianshudata.com");

    live = "production";
    assert.equal(name(), "production", "provider 改回生产后立即生效");

    // 非法值按 production 处理
    live = "nonsense";
    assert.equal(name(), "production");

    // provider 抛错时沿用上一次的值，不把调用方带崩
    setEnvProvider(() => {
      throw new Error("boom");
    });
    assert.equal(name(), "production");
  } finally {
    envModule.setEnvProvider(null);
    envModule.setActiveEnv(prev);
  }
});
