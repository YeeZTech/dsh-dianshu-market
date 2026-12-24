# dsh-dianshu-market

> 中文 | [English](./README.en.md)

![典枢数据平台组件包一览](docs/preview.svg)

**典枢数据平台（dianshudata.com）的 DeepSeek Harness 原生插件包**。
在对话里直接：浏览数据集市场、查详情与推荐、核对订单和钱包、下载并
**本地解密**密封数据文件、直接调用已购数据 API、用内置 SQLite 做数据
探查与分析；另含**数据安全柜**（dsbox 查账/账单/安全域编排 + 在你的
服务器上编排官方 dianshu CLI 安全取数）。

纯 Node 宿主插件：不需要额外起服务、不需要配 MCP、不需要 Python 环境——
安装 → 登录 → 开聊。加解密流程用**真实字节级 fixture** 做回归验证，
与站点线上协议逐字节兼容。

## 三个组件，一次安装

安装后在「设置 → 插件」里是**三条组件行、各自开关**。界面
卡片只挂主行——宿主客户端加载器仅认裸包名行；kb/safe 两行是无界面
的工具组件，配置走聊天 `dianshu_config`：

| 组件 | 能力 | 工具数 |
| --- | --- | --- |
| 典枢数据市场 | 逛市场 / 账户 / 下载解密 / API 直调 / 本地分析 / 登录 / 配置 | 13 |
| 典枢数据安全柜 | 安全柜查账与账单 PDF / dv 安全域与实例 / 服务器端 dianshu CLI 取数 | 7 |
| 典枢知识库 | **预留**：官方测试环境未定版，激活不注册任何工具 | 0 |

## 特性一览

- **全自动登录，零复制粘贴**：插件页卡片或对话里一句「登录典枢」，自动拉起
  本机浏览器窗口，登录完成后凭证（Cookie → localStorage → Casdoor 授权码
  PKCE 三级兜底）自动取回并绑定；先存后验，失败自动回滚。
- **下载即解密，全程本地**：密封文件（ECDH + AES-CMAC 派生 + AES-GCM 分块）
  在你机器上流式解密，链上发布状态自动轮询等待；明文不落第三方。
- **数据 API 直调**：加密参数、签名、响应解密全自动，结果全文返回并留档
  `api-data/`。
- **分析三件套**：文件探查（格式/列画像/预览）→ 内存 SQLite 只读 SQL →
  下载台账；不污染工作区。
- **安全柜与服务器编排**：SSH 密码只进子进程环境/标准输入（askpass 机制），
  绝不进命令行、日志与对话；毁机命令黑名单兜底；dv 写操作需二次确认。
- **对宿主友好**：工具注册带撞名保护，任何一行激活失败都不拖累其他插件；
  配置全部热更新。

## 环境要求

- DeepSeek Harness ≥ 0.2（桌面版或 Web 版均可）
- Node.js ≥ 20（本地目录安装时由宿主加载，无独立进程）
- 可选：Google Chrome 或 Microsoft Edge（全自动登录需要本机浏览器）

## 快速开始

1. **安装**：完整步骤见 [安装手册](./docs/INSTALL.md)。
   支持：插件页粘贴包名 / 跟 AI 说一句话 / dsh-market 插件市场 /
   Gitee、GitHub 仓库地址。
   - ⚠️ 升级请**先卸载再重装**：行信息只在安装时写入 profile，
     仅重启不会刷新（为三行 `dianshu` / `dianshu-lib` / `dianshu-safebox`）。
2. **登录**（全自动，无需复制任何东西）：
   - **插件页卡片**：设置 → 插件 → 典枢数据市场行，点「浏览器登录（推荐）」，
     在自动打开的窗口里正常登录（扫码/密码），凭证自动取回并绑定；
   - 或对助手说「**登录典枢**」（`dianshu_login action="browser"`，同一条
     全自动链路：打开本机浏览器窗口等登录，凭证自动取回）；
   - 备用：浏览器登录 dianshudata.com 后从开发者工具 → Local Storage 复制
     `token`，说「登录典枢，token 是 …」（先存后验，失败自动回滚）。
3. **使用**：直接问，例如
   - 「典枢上有没有医疗影像数据集？」→ `dianshu_search`
   - 「我的余额和最近消费」→ `dianshu_account` + `dianshu_transactions`
   - 「我买过哪些数据 API？第 3 个怎么调？」→ `dianshu_apis`
   - 「调用这个 API 取个数」→ `dianshu_call_api`；「把订单里的数据下载解密」→ `dianshu_download`
   - 「分析下这份数据，哪列空值最多」→ `dianshu_data_inspect` + `dianshu_data_analyze`
   - 「安全柜这个月账单多少？」→ `dsbox_account` + `dsbox_bill`
   - 「在命令服务器上把已购数据取到安全域」→ `dianshu_secure_usage` + `dsbox_dv`

完整说明书见 [docs/USAGE.md](./docs/USAGE.md)（[English](./docs/USAGE.en.md)）。

## 数据市场组件：15 工具

| 工具 | 作用 | 需要登录 |
| --- | --- | --- |
| `dianshu_login` | 全自动浏览器登录 / 绑定 token / 查登录态 / 退出 | action |
| `dianshu_account` | 资料 + 钱包余额一览 | 是 |
| `dianshu_transactions` | 钱包交易明细（分页） | 是 |
| `dianshu_search` | 市场搜索 / 首页推荐 / 我的数据集（含上下架状态，可按状态筛） | recommend 免登录 |
| `dianshu_dataset` | 数据集详情（卖家/价格/格式/URL） | 是 |
| `dianshu_dataset_listing` | 上架 / 下架 / 删除自己发布的数据集（下架立即生效；上架需重新审核；删除不可逆） | 是 |
| `dianshu_orders` | 已购订单；`downloadableOnly` 看可下载项 | 是 |
| `dianshu_apis` | 已购数据 API 列表与参数详情 | 是 |
| `dianshu_call_api` | 直接调用已购数据 API（加密通道自动） | 是 |
| `dianshu_download` | 下载并解密已购数据文件 | 是 |
| `dianshu_data_inspect` | 本地数据探查（格式/列/预览） | 否 |
| `dianshu_data_analyze` | 内存 SQLite 跑只读 SQL | 否 |
| `dianshu_workspace` | 下载台账与工作区管理 | 否 |
| `dianshu_publish_data` | 发布第一步：只出草案（参数体检 + 确认码），不加密不上传不上链 | 是 |
| `dianshu_publish_confirm` | 发布第二步：用户批准后凭确认码真正封装 → 上传 → 建集 → 上链 | 是 |
| `dianshu_dataset_edit` | 编辑第一步：元数据改动只出差异草案（名称/价格/标签/说明/封面/分佣）+ 确认码，不提交 | 是 |
| `dianshu_dataset_edit_confirm` | 编辑第二步：用户批准后凭确认码提交（状态变「待审核」；文件与后缀不可改） | 是 |
| `dianshu_config` | 聊天里查看/修改三个组件的配置项（等价设置页卡片） | 否 |

## 数据安全柜组件：7 工具

| 工具 | 作用 | 需要登录 |
| --- | --- | --- |
| `dsbox_account` | 安全柜余额/欠费/资料汇总 | 是（与主站同一 token） |
| `dsbox_records` | 计费流水分页 + 支付详情 | 是 |
| `dsbox_order` | 订单核验 / 申领文件列表 | 是 |
| `dsbox_bill` | 月度账单 PDF 落盘 | 是 |
| `dsbox_dv` | 命令服务器上操作 dv 安全域/实例/审计（写需 confirm；两段式登录；apt 安装） | SSH 密码 |
| `dsbox_config` | 通道就绪状态 / 保存 SSH 密码（绝不回显） | — |
| `dianshu_secure_usage` | 安全可控的数据使用：在你指定的服务器上编排官方 dianshu CLI（体检/安装/登录/已购/下载） | 是（SSH） |

## 配置（一份清单，全部热更新）

设置页卡片只展示**登录 + 下载目录**；全量配置字段按三行分组，
聊天工具 `dianshu_config` 查看/修改（set 省略 component 时同名键扇出）。
配置编辑区由插件自带，即时生效、走宿主官方持久化通道：

**数据市场字段**

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| `env` | `production` | 运行环境：`production` / `test`。切换后站点、主 API、DOS、KMS、数据 API（以及安全柜地址）**整套跟着换**；填错按生产处理 |
| `apiUrl` | 空（按 `env`） | 主 API 域名；留空跟随环境，需要混搭时再显式填 |
| `requestTimeoutMs` | `30000` | 单请求超时毫秒 |
| `outputDir` | `~/Downloads/dianshu-market` | 下载落 `<此目录>/downloads/`，API 结果落 `<此目录>/api-data/` |
| `apiDataKeep` | `true` | 数据 API 结果留档 api-data/ |
| `downloadPollTimeoutMs` | `600000` | 下载等待链上发布上限 |
| `helperPage` | `false` | 站点协助页回环登录（实验，待网页端上线） |
| `dosUrl` | 空（按 `env`） | 发布数据时 DOS 对象存储地址 |
| `domainBackendUrl` | 空（按 `env`；测试环境暂无） | 安全域服务（安全可控发布） |
| `dsboxManagerUrl` | 空（按 `env`；测试环境暂无） | 域绑定服务（dsbox-manager） |
| `kmsUrl` | 空（按 `env`） | KMS/OpenBao（托管安全域私钥） |
| `sentryDsn` | 公司 Sentry | 工具未预期异常 + 全局日志错误上报（参数脱敏后发送）；**留空即完全关闭** |
| `sentryWarnings` | `true` | 是否连 `warn` 级日志一起上报（`error` 始终上报） |

**数据安全柜字段**

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| `dsboxApiUrl` | 空（按 `env`；测试环境暂无） | 安全柜 API 域名；留空且环境无地址时工具明确报「未配置」，不会回落到生产 |
| `outputDir` | `~/Downloads/dianshu-market` | 账单 PDF 落 `<此目录>/dsbox-bills/` |
| `requestTimeoutMs` | `30000` | 单请求超时毫秒 |
| `sentryDsn` | 公司 Sentry | 与市场行同一项目；留空即关闭 |
| `sentryWarnings` | `true` | 与市场行共用同一个日志出口（两行只装一次） |

**知识库字段（预留）**：仅 `libBaseUrl`（转正后生效）。

命令服务器地址不进配置：每次会话里给 IP（支持多台）；默认 root 直连，
不支持 root 登录的服务器传 user（如 ubuntu）自动 sudo，命令始终以 root 运行
（硬规范）。token 与 SSH 密码存于 DSH 凭据体系（主站
`dianshu/token`、SSH 密码按主机 `dianshu/ssh/<host>`），日志与对话不回显明文。

## 项目结构

```text
index.js              包根入口（主行=市场；kb/safe 各自成行）
rows/                 组件模块（拆分保留；不再是 profile 行入口）
  market/             数据市场：装配 13 工具 + 技能 + 登录/配置桥
  safe/               数据安全柜：装配 7 工具（dv/CLI 的 SSH 配置）
  kb/                 知识库：预留占位（不注册能力）
lib/                  纯 Node 实现，零宿主依赖，可独立单测
  client.js           主站 API 客户端（信封/错误前缀与线上协议一致）
  crypto.js sealed.js keystore.js   加解密三件套（字节级 fixture 验证）
  pipeline.js chain.js kms.js       下载管线 / 链上发布 / OpenBao KMS
  sdk.js              数据 API 加密调用 SDK
  format.js           输出格式化（与官方客户端逐字符一致）
  tools.js            市场 13 工具定义
  dsbox-client.js dsbox-tools.js    安全柜 API 与 6 工具
  secure-usage.js ssh-exec.js       官方 CLI 的 SSH 编排通道
  analysis.js workspace.js          探查 / SQLite 分析 / 台账
  token-store.js oauth.js           凭据库读写 / Casdoor PKCE
  lib-client.js lib-tools.js        知识库客户端与工具（待转正启用）
  browser.js web-api.js skills.js   登录卡片（浏览器包）/ 本地桥 / 技能供给
skills/               随包发布的技能（market/login/search/safe/usage/article）
locale/  rows/*/locale/  中英文案（包级 + 行级）
docs/  test/  scripts/  使用手册与 hero 图 / 289 项单测 / 测试桩
cordis.patch.yml      单组件行（id=dianshu，name=裸包名——宿主只认这个）
```

## 安全与隐私

- token 与 SSH 密码存于 DSH 凭据体系（主站 `dianshu/token`、SSH 密码按
  主机 `dianshu/ssh/<host>`），日志、对话、工具输出只出现掩码（`eyJh…sUd0`）。
- 下载解密、数据探查与 SQL 分析全部在本机进行；插件不上传任何数据内容。
- 服务器侧命令只走白名单编排 + 毁机命令黑名单兜底；写操作需显式确认。
- 登录取回的凭证只在本地回环与官方域名之间流转，无第三方中转。

## 开发

```bash
npm install
npm test        # 289 项单测，零第三方测试框架（node:test）
```

测试哲学：加密/密封/签名等核心路径用**真实字节 fixture** 回归
（`test/fixtures/vectors.json`）；其余为
stub 驱动的行为测试（假 fetch/假 spawn/假 React），不碰真实网络。
`scripts/test-host-setup.mjs` 为 pretest 提供宿主包桩，使仓库在没装 DSH 的
机器上也能全量跑测试。端点行为以线上协议为准逐一验证。

## 版本与变更

见 [CHANGELOG.md](./CHANGELOG.md)（遵循 Keep a Changelog 与语义化版本）。
使用手册：[docs/USAGE.md](./docs/USAGE.md)（[English](./docs/USAGE.en.md)）。

## 相关

- [典枢数据平台](https://dianshudata.com)：所对接的数据集市站点（顶部导航含数据安全柜与数据词元入口）。
- [DeepSeek Harness](https://dsh.so)：宿主运行时。

## 许可

MIT — 详见 [LICENSE](./LICENSE)。
