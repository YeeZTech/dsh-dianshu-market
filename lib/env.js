/**
 * 运行环境预设（生产 / 测试）。
 * Runtime environment presets (production / test).
 *
 * 为什么要有这一层：站点基址、主 API、DOS、KMS、数据 API 网关这五件套
 * 原先散落在十几个文件里硬编码，想整体切到测试环境得改一片代码。
 * 现在统一收敛到这里：环境名决定默认值，显式配置仍可逐项覆盖。
 *
 * 使用约定：
 *   - 模块加载时**不要**把值快照成常量，一律在调用时读 activeEnv()，
 *     这样运行中切环境（volatile 配置）立刻生效。
 *   - 新增服务地址先加进 ENV_PRESETS，再去改调用方，别在业务代码里写死域名。
 */

/** 各环境五件套 / per-environment endpoints. */
export const ENV_PRESETS = {
  production: {
    label: "生产",
    site: "https://dianshudata.com",
    api: "https://api.dianshudata.com",
    dos: "https://dos.dianshudata.com",
    kms: "https://kms.dianshudata.com",
    dataApi: "https://data-api.dianshudata.com",
    // 安全域服务（安全可控发布）：生产地址
    domainBackend: "https://dsbox.dianshudata.com/api",
    dsboxManager: "https://dsbox-manager.dianshudata.com/api",
    // 安全柜 API（买家侧：账户/流水/账单/订单）
    dsbox: "https://dsbox-api.dianshudata.com",
    // 单点登录（Casdoor）三件套：授权/令牌端点所在的 serverUrl、
    // 公共 client_id、授权完成回跳的 account 回调页。
    // 值与站点前端配置一致（bundle 里的 development/production 预设）。
    sso: "https://sso.dianshudata.com",
    ssoClientId: "fcdfeb6531b13151851f",
    ssoAccountCallback: "https://account.dianshudata.com/callback/",
  },
  test: {
    label: "测试",
    site: "https://test.dianshudata.com",
    api: "https://test-api.dianshudata.com",
    dos: "https://test-dos.dianshudata.com",
    kms: "https://test-kms.dianshudata.com",
    dataApi: "https://test-data-api.dianshudata.com",
    // 测试环境的安全域服务地址未落定：留空时安全可控发布会明确报「缺少配置」，
    // 公开交付（默认）不受影响。
    domainBackend: "",
    dsboxManager: "",
    // 测试环境的安全柜地址同样未落定：留空时安全柜工具明确报「未配置」，
    // 绝不静默回落到生产地址。
    dsbox: "",
    // 测试环境的单点登录是独立的一套 Casdoor（域名带 test- 前缀，
    // client_id 是另一个应用），与站点前端 test 构建使用的值一致。
    sso: "https://test-sso.dianshudata.com",
    ssoClientId: "2ca9e76c06266f8be002",
    ssoAccountCallback: "https://test-account.dianshudata.com/callback/",
  },
};

/** 可选环境名 / selectable environment names. */
export const ENV_NAMES = Object.keys(ENV_PRESETS);

let current = "production";

/**
 * 把任意输入收敛成合法环境名，非法值一律回退生产。
 * @param {any} name
 * @returns {string}
 */
export function normalizeEnvName(name) {
  const s = String(name ?? "").trim().toLowerCase();
  return ENV_NAMES.includes(s) ? s : "production";
}

/**
 * 读取一个「可能是 volatile 包装」的环境值。
 *
 * 宿主的 volatile 配置字段在 effectiveConfig 里是 `{get()}` 对象，不是裸字符串：
 * 直接 `normalizeEnvName(config.env)` 会把对象当非法值、静默回退 production
 * （2026-12-09 实测：设置里是 test，工具回显的页面链接却是生产域名，而 API 因为
 * 是普通字段显式配置所以照常打测试——现象极容易误判）。
 *
 * @param {any} raw 配置字段原值（`{get()}` 包装或裸值）
 * @returns {string} production | test
 */
export function readEnvValue(raw) {
  const value = raw !== null && typeof raw === "object" && typeof raw.get === "function" ? raw.get() : raw;
  return normalizeEnvName(value);
}

/**
 * 切换当前环境（volatile 配置变更时由宿主调用）。
 * @param {string} name production | test
 * @returns {string} 生效后的环境名
 */
export function setActiveEnv(name) {
  current = normalizeEnvName(name);
  return current;
}

/**
 * 让环境名「现读现用」：宿主注入一个返回配置值的回调，
 * activeEnvName() 每次都会先问它。
 *
 * 为什么要这一层：`env` 是 volatile 配置，改完宿主不会重新 apply，
 * 只在 apply 时 setActiveEnv 一次就会出现「设置里已经是 test、请求还打生产」
 * （2026-12-09 实测踩到）。注入 provider 后，任何 activeEnv() 调用都跟随最新值。
 *
 * @type {null | (() => string)}
 */
let envProvider = null;

/**
 * 注入环境名来源（传 null 取消注入）。
 * @param {null | (() => string)} fn
 */
export function setEnvProvider(fn) {
  envProvider = typeof fn === "function" ? fn : null;
}

/** 当前环境名 / active environment name. */
export function activeEnvName() {
  if (envProvider) {
    try {
      const live = normalizeEnvName(envProvider());
      if (live !== current) current = live;
    } catch {
      /* provider 抛错就沿用上一次的值，别把请求路径带崩 */
    }
  }
  return current;
}

/** 当前环境的整套端点 / active endpoint set. */
export function activeEnv() {
  // 先走一遍 activeEnvName()：它负责向 provider 取最新环境名。
  // 少了这一步，注入 provider 后只有 siteBase()（经 activeEnvName）会跟着变，
  // 而 resolveEndpoint/activeEnv 仍读旧值——2026-12-09 实测就是这个坑。
  activeEnvName();
  return ENV_PRESETS[current];
}

/** 站点基址（页面链接、Origin/Referer 用）/ site base for pages & headers. */
export function siteBase() {
  return activeEnv().site;
}

/**
 * 老版本写进 profile 的「显式生产默认值」。
 * 这类值看起来像用户手填，其实是当年安装时 patch 写死的默认值；切到
 * 测试环境时如果不识别它们，插件就还打生产。识别到就当作「未配置」，
 * 交给当前环境预设。
 * Legacy production defaults that older installs stored explicitly.
 */
export const LEGACY_DEFAULTS = {
  api: "https://api.dianshudata.com",
  dos: "https://dos.dianshudata.com",
  kms: "https://kms.dianshudata.com",
  domainBackend: "https://dsbox.dianshudata.com/api",
  dsboxManager: "https://dsbox-manager.dianshudata.com/api",
  dsbox: "https://dsbox-api.dianshudata.com",
};

/**
 * 解析一个端点：未配置 → 当前环境预设；配置了旧版生产默认值且当前不是生产
 * → 也按未配置处理（否则「切环境」会被老配置顶回去）。
 * Resolve one endpoint against the active preset.
 *
 * @param {keyof typeof LEGACY_DEFAULTS|"site"|"dataApi"} kind 端点种类
 * @param {any} configured 配置里读到的值（可能是 volatile 字段解包后的值）
 * @returns {string}
 */
export function resolveEndpoint(kind, configured) {
  const preset = activeEnv();
  const v = String(configured ?? "").trim();
  if (!v) return preset[kind] ?? "";
  const legacy = String(LEGACY_DEFAULTS[kind] ?? "").trim().replace(/\/+$/, "");
  const same = String(v).replace(/\/+$/, "");
  if (activeEnvName() !== "production" && legacy && same === legacy) {
    return preset[kind] ?? "";
  }
  return v;
}

/**
 * 拼一个站点页面地址（不带前导斜杠也可）。
 * @param {string} pathname 形如 "/dataDetail/5"
 * @returns {string}
 */
export function sitePage(pathname) {
  const p = String(pathname ?? "");
  return `${siteBase()}${p.startsWith("/") ? p : `/${p}`}`;
}
