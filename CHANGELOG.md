# CHANGELOG

本项目遵循 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/) 与语义化版本。

## [0.11.4] - 2026-12-28

### 变更
- 适配 DSH 0.4：安装声明 `engines.dsh` 由 `^0.3.0-rc.1` 放宽为
  `^0.3.0-rc.1 || ^0.4.0-rc.1`。插件未使用 0.4 变更的任何宿主接口（已对照官方
  升级指南逐项核查并在 0.4.0-rc.1 上完成安装、激活与测试环境全链路验证），
  此前在 0.4 运行时会被 `incompatible-version` 拒绝安装。

## [0.11.3] - 2026-12-24

### 变更
- 本版本为 npm 首发版本：内容与 0.11.2 完全一致（0.11.2 仅打了 git 标签，未发布到
  npm）。发布后 `dsh-market` 插件市场与「包名安装」渠道均可直接安装：
  `dsh-dianshu-market@0.11.3`。

## [0.11.2] - 2026-12-24

### 新增
- **编辑已发布数据集的元数据**（两段式，与发布同款闸门）：
  `dianshu_dataset_edit(datasetId, datasetName?, price?, tag?, description?, descFormat?,
  imageUrls?, rcrFromSeller?)` 只做只读体检并输出「字段 从→到」差异草案与 6 位确认码；
  用户明确同意后 `dianshu_dataset_edit_confirm(draftId, confirmCode)` 才真正提交。
  缺省字段沿用线上值；封面支持 https 图片地址或本地图片路径（本地文件在确认阶段
  自动上传图床）；草案 30 分钟有效、只能执行一次。
  边界（与网站编辑页一致）：**数据文件与文件后缀 pattern 不可改**，审核方式等
  高级选项不可改；提交后状态变「待审核」，需再过一轮平台审核。
- `dianshu_dataset_listing` 新增 `action="delete"`：删除自己发布的数据集，**不可逆**，
  仅「已下架」或「审核不通过」的可删（已上架需先 offline，审核中不可删）；
  已购用户的订单不受影响。

### 变更
- 登录 token 的记录键按环境分离（`dianshu/token` 生产 / `dianshu/token-test` 测试）：
  切换 `env` 后两环境登录态互不覆盖，不再需要来回重新登录。
- 浏览器登录的 SSO 端点跟随 `env`：`env=test` 时走测试 SSO
  （test-sso / test-account 回调），修复了此前测试环境登录实际拿到生产 token 的问题。

## [0.11.1] - 2026-12-14

### 新增
- **零依赖的错误上报**：工具未预期异常会以 Sentry 事件发往
  `trace.dianshudata.com`（项目 29），不引入 `@sentry/node` 或任何新依赖。
  事件包含工具名、错误类型/消息/堆栈、插件版本与运行环境；**参数在发送前
  递归脱敏**（token / cookie / 私钥 / apiKey 等键名一律替换为 `[redacted]`，
  长字符串截断），不发文件内容与本地路径。
- 配置项 `sentryDsn`（market 与 safebox 两行各一份）：默认指向公司 Sentry，
  **留空即完全关闭**上报；上报失败只返回 `null`，不改变工具本身的失败语义。
- **全局日志错误接进同一通道**：通过 Cordis `ctx.logger.exporter()` 注册一个
  全局日志出口，宿主内部、后台任务、其他插件打的 `logger.error`（以及可选的
  `logger.warn`）也会上报，事件带 `source=logger`、`logger` 名与 `log_type`。
  内置节流：同一日志指纹 1 分钟内去重、每分钟最多 20 条，避免日志风暴打爆配额；
  market 与 safebox 两行共用同一个 exporter，不会重复上报。
- 配置项 `sentryWarnings`（默认 `true`）：是否连 `warn` 级日志一起上报；
  `error` 级始终上报。插件卸载/重载时 exporter 随 fiber 自动移除，不留悬挂监听。

## [0.11.0] - 2026-12-14

### 变更
- 桥接路由（`/api/dianshu-bridge/*`、`/api/dianshu-lib-bridge/*`）显式声明
  `auth: "required"`，由 DSH 宿主认证层校验 cookie / token；插件自带的
  Origin 同源守卫保留，作为纵深防御。未携带凭据的请求现在由宿主直接拒绝
  （实测 401），不再只依赖插件自己的判断。
- `engines.dsh` 收窄为 `^0.3.0-rc.1`：路由级鉴权与认证层只在 DSH 0.3 上
  验证过，0.2.x 不再放行。

### 修复
- `playwright-core` 解析候选补齐：profile 根目录（此前误写成
  `profiles/<name>/node_modules/dsh-dianshu-market`，少一层）、全局 npm
  安装位置（`~/.local/lib`、`~/.npm-global/lib`、`/opt/homebrew/lib`、
  `/usr/local/lib`）与 `NODE_PATH`。本地目录安装未执行 `npm install` 时，
  「浏览器登录」会给出带安装提示的错误，其余功能不受影响。

### 文档
- README「本地目录安装」补上先执行 `npm install` 的前置步骤。

## [0.10.0] - 2026-12-10

### 变更
- 新增 `dianshu_dataset_listing`：上架 / 下架自己发布的数据集。下架走
  `/system/dataset/delist`、立即生效；上架按站点做法「先取详情再带 id 保存」，提交后
  进入待审核、通过才自动上架；已上架或审核中的数据重复提交会被前置拒绝。
- `dianshu_search(scope="mine")` 现在返回全部发布记录（不再只筛过审），每条带上下架
  状态、下架原因与审核意见，并支持 `status=1/2/3/4` 按状态过滤（1 上架 / 2 下架 /
  3 待审 / 4 审核不通过）。
- 插件图标换成典枢数据流通平台的官方标识（透明底：篆书「典枢」+ DianShu 字标），
  替代此前的自绘「数据立方 + 枢轴环」；包根 `icon.png`（512×512）与 market 行
  `rows/market/icon.png`（108×108 原图）同步替换。旧的自绘矢量图 `icon.svg`
  与 `rows/market/icon.svg` 一并删除（`package.json` 本来就只指向 png）。
- 发布价格下限提到 **0.1 元**（此前只要求 > 0）：`preparePublish` / `publishData` 统一按
  `MIN_PRICE` 校验，低于下限直接拒绝，不再交给服务端（工具描述同步说明，schema 不写
  `minimum`——宿主的值 schema DSL 不支持该关键字，会让工具注册直接失败）。

### 整理
- 清掉未使用的导出与重复常量：`looksLikeJwt`、`LOGIN_PAGE_URL`、`RECORD_SEGMENT_RE`、`PUBLISH_API_BASE`、`DATA_API_BASE`、`KMS_BASE`；`SITE_URL`（硬编码生产站点）改由 `siteBase()` 提供，跟随 `env`。
- 移除补丁过程留下的两处行尾残留标记（`pipeline.js`）。
- 组件行公共件收敛到 `lib/row-common.js`：三个 `rows/*/index.js` 原本各抄一份
  `LOG` / `DEFAULT_OUTPUT_DIR` / `expandHome` / `fieldVal` / `registerTools`，
  现统一引用（`fieldVal` 改名 `readEffectiveField`，与 `config-api.js` 里「空串是
  真实值」的显示语义显式区分）。
- 工具输出渲染器收敛到 `lib/tool-output.js`（`stringOutput`），替换
  `lib/tools.js` 与 `lib/lib-tools.js` 里两份 `textOutput`。
- 密封文件格式常量收敛到 `lib/sealed-format.js`（`seal.js` 与 `sealed.js` 原先各
  抄一份 `PACKAGE_TAG` / `HASH_SEED` / 头部尺寸，改一侧漏另一侧会让新旧文件互读不出来）；
  两侧仍 re-export，既有 import 路径不变。
- 删除未被引用的资产与导出：`icon.svg`、`rows/market/icon.svg`（旧品牌矢量图，
  未被 `package.json` 的任何字段或 `files` 引用）；`lib/secp256k1.js` 的
  `uncompressedPub` / `verifyDigest` / `recoverPub`（全仓库含测试均无调用）。
- 清掉 7 处未使用的 import（`dsbox-tools` / `format` / `lib-tools` / `publish-api` /
  `publish` / `token-store` / `tools`）。

### 修复
- 登录窗口显示英文：SSO 是 Casdoor，按 `navigator.language` 挑文案，系统区域报
  `zh-Hans-CN` 这类带修饰的写法时匹配不到语言条目，会静默回退英文（URL 上加
  `?language=zh` 无效——实测不改变语言）。现在 `playwright-login.js` 启动浏览器时显式
  加 `--lang=zh-CN` 与 `--accept-lang=zh-CN,zh;q=0.9`，登录页固定中文。
- 下载密封文件改为优先使用服务端下发的 `downloadList` 地址：`fileUrl` 只是对象名，CDN 域名随环境不同（生产 `cdn1` / 测试 `cdn-test`），此前写死 `d.dianshudata.com` 会让测试环境的已购数据一律 403。
- 平台交付会重封装（外层密钥更换、header 的 `data_hash` 写全 0）。此前把它当成"内容损坏"记一条完整性警告，现在识别为正常交付形态，不再误报。
- 修复：环境档位（`env`）读不到真实值，导致「设置里是 test、工具回显的页面链接却带生产域名」。
  宿主里 `env` 是 volatile 字段，`effectiveConfig` 给的是 `{get()}` 包装，直接
  `normalizeEnvName(config.env)` 会把对象判成非法值、静默回退 `production`；而 `apiUrl`
  等是普通字段（裸值）显式配置，所以 API 一直正常打测试，只有站点链接暴露了这个问题。
  现在统一走 `readEnvValue()` 解包（`siteBase()`/`sitePage()`/`ssoStateCli()`/数据 API 全部跟随）。
- 修复：发布时标签被整串存成一个标签。平台 `tag` 是**分号分隔**（后端只在末尾补 `;`，
  不认逗号），此前直接把用户给的 `a,b,c` 原样提交，详情页与检索里会显示成一坨
  `a,b,c`。现在 `normalizeTags` 统一拆分中英文逗号/分号/顿号/换行、去空去重，再按分号
  拼回（只做规范化，标签内部的空格不拆）。
- 修复：发布数据集时的 `pattern`（数据集「数据形态」）取错，导致评估任务跑空、平台报告
  生成失败。站点里的 `pattern` 是**文件后缀**（zip/csv/txt…），不是 `download/api/db`
  交付形态；评估算法接口 `/algorithm/QueryAssessmentAlgorithm` 也按后缀匹配，并且要带
  `securityLevel`。旧实现固定传 `download`，接口返回的是平台内部占位条目（id=305
  「发布数据的算法」），评估任务挂到它上面必然失败。现在：`pattern` 按源文件后缀自动
  推断（目录发布视为 `zip`），查询带安全等级，并过滤掉 `algorithmName` 为空的内部
  占位条目；该类型没有真实评估算法时直接拒绝发布，不再静默发出去。
- 修复：主审计参数（`auditParam.algorithmHash`）改用平台全局「下载型」主算法
  （与站点 `initGlobals` 的 `DIANSHU_ALGORITHM_HASH` 一致），不再跟着文件类型变；
  各评估算法的附属参数仍用各自算法的 hash。
- 登录：`dianshu_login` 的 `bind` 现在接受整串 `document.cookie`（也能识别 `Bearer xxx`、
  JSON 片段、带引号的输入），自动提取其中名为 `token` 的值；认不出结构时按原样提交，
  不再因为本地规则把用户粘贴的凭据吃掉。获取方式收敛成一句：F12 → Console →
  `document.cookie` → 整串复制。
- 清理：移除未接入的实验性 CDP（DevTools 协议）登录实现——本机 Edge 158 会拒绝
  page target 上的 Runtime 域命令（`Runtime.enable`/`evaluate` 无响应并断连），
  而 cookie 解密又受钥匙串 ACL 限制，该方案在主流桌面环境下不可靠。

### 修复：密封文件加解密按官方 meta-encryptor 逐字节重做
### Fixed: sealed-file crypto reimplemented byte-for-byte against official meta-encryptor

本轮把「加解密」整条链路拿官方源码（`meta-encryptor`）逐文件核对了一遍，
下载解封侧和发布封装侧都按官方实现重写/校正，并做了双向对拍。

- **下载解封（`lib/sealed.js`）重写**：原实现按旧假设（无尾部 header、解密后
  「丢前 32 字节」、把 blockInfo 当数据块）解析，与真实产物不兼容。现在严格按
  官方布局：末尾 64B header（magic `1fe2ef7f3ed18847` / version 2 /
  blockNumber / itemNumber / dataHash）→ 往前是 blockInfo 区（每块 32B）→
  再往前是 `[8B 长度][密文]` 记录区；每个 NT 包逐项取出后只丢 12 字节头。
  解完按 `keccak(hashᵢ₋₁ ‖ item)` 滚动比对 `data_hash`，不一致默认报错。
- **修正 NT 包布局**：官方 `batch2ntpackage` 是 `[长度][数据]` **交错**的，
  不是「长度表 + 数据区」。单 item 时两者相同，多 item 会错位——已改成交错，
  并补了多 item 包的手工构造用例。
- **修正 `header.itemNumber` 语义**：它是外层记录（package）数，不是内层分块数；
  解封时区分 records / pieces，校验也按 records 比。
- **GCM 失败可读化**：篡改/密钥不对时不再抛底层 `Unsupported state or unable to
  authenticate data`，改为「解密块失败（GCM 认证不通过：密文被篡改，或密钥不对）」。
- **双向对拍**：官方 `DataProvider` 产出的 .sealed 插件能解（字节一致、
  `data_hash` 相同）；插件 `sealFile` 产出的 .sealed 官方 `Unsealer` 能解；
  官方 1000 字节小块（一个包含多个 item）也能解。
- 下载管线遇到「头部哈希与内容不一致」时退一步重解并给出 `warnings`，
  不再因为头部自证失败就拒绝交付可用数据（返回值新增 `sealedVerified`）。
- 测试 386 → 398；`test/fixtures/vectors.json` 的密封向量按新格式重建。

### 新增：发布前密封文件自检（upload 之前先确认能解开）
### Added: pre-upload sealed self-check

- `lib/seal.js` / `lib/sealed.js` 新增 `verifySealedFile()`：不落盘、流式把刚封好的
  .sealed 反向解一遍，核对滚动哈希与字节数。
- `publishData` 在封装完成后、上传之前自动自检；不一致直接中止并说明原因
  （上传很贵、建集不可撤销）。可用 `skipSelfCheck: true` 关闭（仅供调试）。
- 新增用例覆盖「自检通过」与「改一个字节就报错」。


### 修复：`playwright-core` 明明装了却报「未安装依赖」
### Fixed: false "playwright-core missing" in some host sandboxes

- 加载器不再只做裸包名 `import("playwright-core")`：宿主用 `link:` 安装插件、
  可能带 `--preserve-symlinks` 或自定义转译加载器，裸包名有时解析不到插件
  自己的 `node_modules`。现在先试裸 import，再按「插件真实目录 → profile
  安装目录 → 开发目录」逐个用 `createRequire().resolve()` 找入口文件再 import
  （CJS/ESM interop 都兼容）。
- 失败提示不再统一吞成「未安装」：会带上每个候选的真实错误码/原因，并给出
  可执行兜底（`dianshu_login bind <token>`）。
- 新增 1 条加载器用例（包含真实加载断言，本机无依赖时自动跳过）。

### 新增：运行环境档位（production / test），整套端点一键切换
### Added: runtime environment preset (production / test)

- 新增配置字段 `env`（`production` 默认 / `test`）。切换后**站点、主 API、
  DOS、KMS、数据 API、安全柜**的默认地址整套跟随；显式填写的地址字段
  仍然优先，非法值按 production 处理。
- 新增 `lib/env.js` 统一收口各环境地址；`client` / `publish-api` / `kms` /
  `sdk` / `format` / `publish` / `oauth` / 浏览器登录 / 下载管线 / 安全柜
  客户端全部改为运行期读取 `activeEnv()`，不再各自硬编码域名。
- `apiUrl` / `dosUrl` / `kmsUrl` / `domainBackendUrl` / `dsboxManagerUrl` /
  `dsboxApiUrl` 默认值改为空（留空=按 `env`）；老用户升级行为不变。
- 测试环境暂无安全域与安全柜地址：留空时相关工具报「未配置」，明确不
  回落到生产地址，避免误操作。
- 测试 379 → 386（新增环境档位与回落行为用例）。

### 新增：安全可控发布（安全域）+ 自有服务器审计 + COS 直传
### Added: secure-controlled publishing (security domain), seller-side audit, COS upload

发布不可撤销（建数据集、上链、开始收钱），所以插件不再提供「一次调用直接发出去」的入口。

- 新增 `dianshu_publish_data` 的新语义：**只出草案**。它做只读体检（登录态、
  钱包、评估算法、安全域、封面、源文件统计），返回人可读草案 + 6 位确认码；
  这一步不加密、不上传、不建数据集、不上链。
- 新增工具 `dianshu_publish_confirm(draftId, confirmCode)`：用户批准草案后才执行
  真正链路（密封 → 上传 → 建集 → 绑定安全域 → 上链）。
- 新增 `lib/publish-draft.js`：草案落盘 `<outputDir>/publish-drafts/`，只存确认码
  sha256；30 分钟过期自动作废；`.running` 原子核销，同一草案只能执行一次。
- 新增源数据快照校验：出草案时记录「相对路径 + 大小 + mtime」，确认时重算比对，
  数据在审核期间被改动则拒绝发布（审过的必须就是发出去的那份）。
- 新增 `estimateSealedSize()`：草案阶段按 68 字节头 + 每 64 KiB 块 8 字节报头估算
  封装后大小，避免为出草案而整份加密大文件。
- 草案参数补齐 `covers`（多张封面，按序下发）与 `datasetChargeRatio`。
- 草案阶段就把明显不合规的参数拦下：交付形态只收 `download / api / db`
  （`pattern` 写错不再等到后端报错），分佣比例 `rcrFromSeller` /
  `datasetChargeRatio` 必须是 0~100。
- 新增封面指纹：草案记录封面的「大小 + 修改时间」（URL 封面比字符串），
  审核期间把封面换成另一张图也会拒绝发布——审过的图才发得出去。
- 目录发布（`source` 是文件夹）纳入草案：草案里显示文件数与总字节，
  确认时重新打 zip；审核期间目录内任何文件改动都会拒发。
- 工具总数 14 → 15（市场行）。

- `dianshu_publish_data` 支持 `controllable: true`（或 `securityLevel: "SL_SECURED"`
  / `SL_ADJUSTING`）：自动查询已有安全域，没有就新建（secp256k1 密钥对，
  私钥先经 KMS Transit 包成密文再交给域服务），数据集创建后自动绑定。
  需要新配置项 `domainBackendUrl` / `dsboxManagerUrl` / `kmsUrl`。
- 新增 `lib/domain.js`：域查询/建域、KMS（OpenBao Transit）登录与加密域私钥、
  `dsbox-manager` 域绑定；KMS token 按 base+role 缓存。
- 自有服务器审计：`auditType: 1` + `serverUrl` + `serverPublicKey`，
  PKEY 改用商家公钥（发布体仍然原样下发商家填写的公钥）。
- `lib/dos-upload.js` 补齐 COS 直传：`getUploadEndpoint` 返回 `cos` 时按
  COS 私有签名（q-sign-algorithm=sha1）上传，≤5 MiB 单 PUT，超过则
  init → 分片 → complete；`finishUploadObject` 现在上报真实
  `contentLength` 与文件 MD5（服务端据此做完整性校验）。
- **修复** `lib/keccak.js`：吸收循环把 padding 写进了每个完整块，导致
  ≥136 字节输入的摘要全错（1–135 字节恰好正常）。发布用的 dataHash、
  交易 RLP 签名、EIP-191 摘要都受影响，本次一并修正，并对 noble
  keccak_256 全尺寸校验通过。
- **修复** `lib/seal.js` 的 NT 包标记字节序：官方 `batch2ntpackage` 用
  `writeUInt32LE`，插件此前写成 BE；本地自解无感，服务端/审计按官方
  格式校验会判非法。
- 密封文件与官方 `@yeez-tech/meta-encryptor` 逐字节对拍通过：1000B /
  64KiB / 200000B / 17MiB 四组样本的 size、magic、version、blockNumber、
  itemNumber、dataHash、blockBytes 全部一致，双向可解。
- 测试：`test/publish.test.mjs` 扩到 16 项（域服务/绑定/KMS 缓存/可控端到端/
  自有审计/COS 单发与分块/签名与官方 SDK 对拍），全套 342 项通过。

### 发布链路（加密封装 / COS 上传 / 安全可控 / 审计）

### 新增：发布数据（把网站发布向导搬进插件）
### Added: publish data (the website publish wizard, in one tool call)

- 新工具 `dianshu_publish_data`：`source`（文件或目录）+ `name` + `price`，
  一次调用走完「打包 → 加密封装 → 上传 → 建集 → 上链 → 等发布」。
- 新模块：
  - `lib/seal.js` 逐块加密封装（64 KiB/块），产出 `.sealed` 与
    `data_hash/hash_sig/shu_public_key` 三元组；
  - `lib/audit-param.js` 生成审计参数与各评估算法的 `auditParam/forwardSig`；
  - `lib/publish-api.js` 发布链路接口（建集/算法列表/状态/链上三段式/MD5）；
  - `lib/dos-upload.js` 自实现 DOS 上传（getUploadEndpoint → TUS 2 MiB 分块
    → finishUploadObject），不引入任何新依赖；
  - `lib/publish.js` 管线编排，外部依赖全部可注入。
- `lib/chain.js` 新增 `createStaticData` 的 ABI 编码、dry-run 载荷与
  EIP-155 legacy 交易签名；合约地址改为严格 40 位十六进制校验
  （补零会打到错误合约，链上不可撤回）。
- 新配置项 `dosUrl`（默认 `https://dos.dianshudata.com`），发布上传用。
- 明文不出本机：加密在本地完成，先 dry-run 再广播，中间产物结束后清理。
- 测试：新增 `test/publish.test.mjs`（ABI/签名/objectId/端到端替身），
  全套 334 项通过。

## [0.9.11] - 2026-12-03

### 修复：凭据记录键格式对齐宿主校验（防止启动级联故障）
### Fix: credential record keys now match the host's strict key validation

- 背景：宿主 0.2.2-rc.5 起对凭据记录键强制 `<scope>/<id>` 两段、每段
  `^[a-z][a-z0-9-]*$`；历史版本写入的 `dianshu/libToken`（大写）、
  `dianshu/sshPassword`（大写）、`dianshu/ssh/<host>`（三段+点号）会让
  credentials 服务启动即崩，连带 connection / sessionController 全部
  起不来。
- 现在：新增 `lib/credential-key.js` 格式守卫；知识库 token 键改为
  `dianshu/lib-token`；SSH 按主机键改为 `dianshu/ssh-<slug>`（点号等转
  连字符，如 `dianshu/ssh-203-0-113-10`）；旧单键更名
  `dianshu/ssh-password`（读兼容保留）。所有键在写入前都过守卫，
  不可能再产生非法形态。
- 存量数据：宿主升级时已就地把旧键改名为同款合法名，密码/token 值
  不丢；若某台机器的密码找不到，在会话里重新给一次即可。
- Context: host rc.5 validates record keys as two `^[a-z][a-z0-9-]*$`
  segments; legacy uppercase/three-segment keys bricked the credentials
  service at boot. New guard module + legal key shapes; values preserved
  via the host's in-place rename.

## [0.9.10] - 2026-12-01

### 新增 / Added（多登录用户适配，用户 m07572：「有的服务器不支持 root 直连」）

- **`user` 参数（可选，缺省 root）**：`dianshu_secure_usage` 与 `dsbox_dv`
  每次调用可带登录用户（或把 host 写成 `ubuntu@203.0.113.10`）。
  命令**最终以 root 运行**的规范不变——非 root 登录时插件自动提权。
- **sudo 自动探测（lib/ssh-exec.js）**：普通用户登录后先探一次
  `sudo -n true`——免密（NOPASSWD）走 `sudo -n bash -lc '…'`；要密码走
  `sudo -S` 且密码经 stdin 管道第一行喂入（绝不进 argv/日志；业务
  stdin 如授权码自动接在后面）。探测结果按 `user@host` 缓存，
  每台服务器只多一次往返。
- **无解时明确引导**：sudo 要密码但主机密码没存 → 直接报错并给出两条
  出路（会话里保存密码 / 配 NOPASSWD / 换 root 直连）；`sudo: incorrect
  password` / `not in the sudoers` 等退出码 1 场景在 execOk 里标注对应
  处置建议。
- **两段式登录同样适配**：`login_start` 在密码型 sudo 下先把密码写进
  常驻 stdin，`login_submit` 的授权码接在其后，链接抓取与跨主机校验不变。
- **修复**：`parseTarget` 的 `ssh://` 前缀剥离正则漏了冒号（0.9.9 起
  实际未生效），现已生效。
- 测试 323 项（新增 sudo 探测/缓存/密码管道/引导语/`ssh://` 解析等
  8 个用例）；文档与工具描述同步「root 直连或自动 sudo」口径。

## [0.9.9] - 2026-12-01

### 变更 / Changed（按用户实测反馈修订服务器侧规范）

- **服务器地址改为会话按次提供**：`dsboxCmdHost`/`dsboxCmdUser` 两个配置项
  退役（设置里不再有），`dianshu_secure_usage`、`dsbox_dv`、`dsbox_config`
  新增必填 `host` 参数——多台服务器按次切换，互不串台。
- **登录一律 root（硬规范）**：非 root 目标直接拒绝；远端命令不再走
  sudo 提权探测，root 直跑 apt/CLI（v0.9.9 起）。
- **SSH 密码按主机保存**：凭据记录从单键改为 `dianshu/ssh/<host>`
  （旧单键读时兼容、首次使用后自动迁移）；`dsbox_config` 的
  `set_ssh_password` 需带 host，status 列出已保存密码的主机，绝不回显。
- **CLI 登录态守卫（新增 lib/cli-session.js）**：业务命令前先探
  `dianshu whoami` / `dv auth whoami`——**过期**或**登录账户与当前典枢
  账户不一致**时自动发起两段式重新登录并回授权链接，不带坏状态硬跑
  （对应用户实测的 `✗ 失败,用户未登录或登录失效` 与 `登录状态: 已过期`）。
- dv 写命令同样先守卫；`run` 只读命令免守卫直跑。
- 文档/技能/README 同步（服务器不进配置、root 硬规范、守卫语义）。
- 示例脱敏：全部文档/工具描述/测试桩里的服务器地址与账户样例改为
  RFC 5737 文档保留段（203.0.113.10 / demo-user），不出现任何真实环境信息。
- 测试重写：ssh-exec 16、secure-usage 19、dsbox-tools 13 全绿；
  全量 316/316。

## [0.9.8] - 2026-12-01

### 新增 / Added
- 登录卡片 token 回显：已登录/已过期状态下，状态徽章旁显示脱敏 token 芯片（前4…后4，等宽字体，仅展示不复制）。Sign-in card now shows a masked token chip (first4…last4) next to the status badge.
- 手动绑定成功后改走一次 status 刷新，芯片即时出现。Manual bind now refreshes status so the chip appears immediately.

## [0.9.7] - 2026-12-01

### 组件恢复三行 + 设置界面精简美化（按用户反馈）

- **三行回归，界面集中主行**：`cordis.patch.yml` 恢复三条组件行——
  `dianshu`（name=裸包名，典枢数据市场）、`dianshu-lib`
  （name=`dsh-dianshu-market/kb`，知识库预留）、`dianshu-safebox`
  （name=`dsh-dianshu-market/safe`，数据安全柜 7 工具）。设置页重新
  出现三个可独立开关的组件；v0.9.6 的「一行组合激活」退役。
- **为什么界面只挂主行**：宿主客户端加载器只认裸包名行（见 0.9.6 条目），
  子路径行拿不到客户端——kb/safe 本就是无界面工具组件，配置走聊天工具
  `dianshu_config`，这是设计而非缺陷。登录卡 + 下载目录卡全部挂主行
  （详情页与行页同款）。
- **设置 UI 精简**（用户要求：只留登录配置与下载目录，其余暂不展示）：
  配置区新增字段白名单，市场卡只渲染「下载目录」一项，路径以等宽芯片
  展示、自定义/默认有标记，留空保存即恢复默认；apiUrl、超时、留档开关
  等仍在 schema 内，聊天里 `dianshu_config` 可改。
- **`dianshu_config` 三行聚合**：`action=get` 按组件行分组列出全部字段；
  `action=set` 省略 `component` 时**扇出**写入所有声明该字段的行
  （`outputDir` 同存于市场行与安全柜行，改「下载目录」一次改齐），
  显式指定则只写该行。配置桥 `/api/dianshu-bridge/config` 同步支持。
- **卡片美化**：登录卡头部整合状态徽章与退出按钮、分区小标题、分隔线；
  按钮/输入框加 hover/focus 态与主按钮投影，卡片圆角与层次加深，
  明暗主题皆用半透明色保证可读。
- 每行 config 块恰覆盖该行模块 schema（manifest 测试逐行 deepEqual 守护）；
  子路径行**禁止**出现 client 导出（防再次误挂界面）。299 项测试全绿。
- ⚠️ **升级必读**：行结构变化（一行→三行），请**先卸载再重装**本插件
  （本地目录安装），然后重启 DSH。仅重启不会刷新行。

## [0.9.6] - 2026-12-01

### 修复（登录卡/配置区消失——真凶定位并根治）

- **真凶（宿主源码实锤）**：`@deepseek-ai/dsh-client-modules` 的
  `exactPackageSpecifier` 只认「裸包名」或「@scope/名」两种行 name；
  v0.9.0 引入的子路径行名（`dsh-dianshu-market/market|kb|safe`）在客户端
  脚本解析阶段就被**静默跳过**（返回 void，不报错、不加载）——登录卡与
  配置区从此消失。0.9.4 的 exports 补丁、0.9.5 的多 id 注册都治不了它：
  行 name 带斜杠，宿主根本不去取脚本。
- **修复：回归宿主唯一支持的单行形态。** profile 只有一条组件行
  （id=`dianshu`，name=包名）；根 `index.js` 组合激活三个组件模块
  （市场 13 工具 + 安全柜 7 工具 + 知识库预留 0），配置字段合并为一份
  union schema，同时喂给宿主自动表单、`/api/dianshu-bridge/config`
  配置桥与聊天工具 `dianshu_config`（component 参数缺省 `dianshu`）。
- 设置页呈现：一条「典枢数据市场」行 + 详情页一张「登录卡 + 全量配置」
  页（行页同款）。知识库仍是预留占位（不注册卡片，避免 404）。
- 测试契约同步：manifest（单行 name/id/config union 覆盖）、entry
  （组合激活 20 工具 5 路由）、browser（单 id 注册、两个座位
  `dsh-dianshu-market` 与 `#dianshu`）。298 项全绿。
- ⚠️ **升级必读**：行结构再次变化（三行→一行），请**先卸载再重装**
  本插件（本地目录安装即可），然后重启 DSH。仅重启不会刷新行。

## [0.9.5] - 2026-12-01

### 修复（配置区/登录卡不显示——机制级修复）

- 对照本机三个正常工作的插件（archive-manager / free-search / dshmarket）：它们的客户端脚本都以 `id = 包名` 注册，且行 name 也等于包名（根模块）。本包 0.9.0 起行 name 变为子路径模块（`dsh-dianshu-market/market|kb|safe`），而脚本只登记了根 id——宿主按行模块名取到脚本后 id 配对失败，静默丢弃。这解释了 0.9.4 补 exports 仍无效（文件取得到，配对不上）。
- 修复一：同一 factory 现在以四个 id 各注册一次（包根 + 三个行模块名），并加全局 once 守卫——无论宿主命中哪个 id，座位只挂一次，绝不重复注册。
- 修复二：`dsh.client.inject` 显式声明 `@deepseek-ai/dsh-client-ui-slots`（对照 skills-manager / connect-trae 两个用 slots 的插件都显式声明，此前缺失会让 apply 走「slots 不可用」静默退出分支）。
- 新增工具 `dianshu_config`（市场组件第 13 个工具）：聊天里直接 get/set 三个组件的全部配置项，与设置页卡片同一条持久化链路（configEditor），value=null 恢复默认。界面之外从此有兜底入口。
- 诊断信标：客户端包被加载 / apply 被调用 / 座位注册成功三个时点各写一条 localStorage（`dianshu-client-boot|apply|seated`），宿主吞错也能远程取证。

## [0.9.4] - 2026-12-01

### 修复（配置区/登录卡不显示）

- 排查事实：配置桥服务端一直健康（本机实测 GET 返回三行完整字段）；客户端卡片代码用真 React 离线渲染全部通过；但页面连 v0.4 时代就存在的登录卡也不见了 → 结论：渲染端从未加载本插件的客户端脚本，且宿主静默吞掉了加载失败。
- 最可能机制（推断，未从宿主源码直接证实）：0.9.0 起行模块名变为 `dsh-dianshu-market/market|kb|safe`，宿主对行元数据（标题/图标）正是按该子路径解析的（这部分工作正常）；若客户端脚本按同一约定取 `<行模块名>/client`，则 exports 里缺失该子路径 → 导入失败被吞 → 卡片与配置区一起消失。
- 修复：exports 补 `./market/client`、`./kb/client`、`./safe/client`，全部指向同一个 `./lib/browser.js`（模块缓存保证只执行一次，四个注册照常）；根 `./client` 保留兼容。
- 新增：数据市场与安全柜两行图标分别换成官方帮助站的产品图标（典枢数据流通平台 108px / 数据安全柜 136px，PNG）；知识库行沿用立方体标识。

## [0.9.3] - 2026-12-01（品牌视觉：官方 LOGO 图标 + 七大核心能力预览图）

### 变更 / Changed
- **图标换成官方品牌标志**：包图标与市场组件行图标改为从熠智科技官方 LOGO
  （竖版蓝底）裁切出的方形 PNG（512px，约 54KiB，远低于 256KiB 限额）；
  知识库/数据安全柜行保留各自的语义图标（书本/保险柜）。
  The bundle and market-row icons are now square PNG crops of the official
  YeeZTech logo; KB and safebox rows keep their semantic SVG icons.
- **详情页预览图重做**：docs/preview.svg 不再是抽象插画，而是典枢官网
  「七大核心能力」卡片的合成图（安全可信 / 市场化定价 / 出域可控 / 高效撮合 /
  质量可验 / 结算保障 / 合规存证），素材取自官网 CDN，自包含 base64 PNG，
  符合宿主预览图规范（640x300、无脚本无外链）。
  The detail-page hero is now a composite of the seven core-capability
  cards from the official site, self-contained and spec-compliant.
- package.json files[]/exports 同步图标路径；manifest 测试放行 PNG 魔数。
  Manifest wiring and tests updated to accept the PNG icons.

## [0.9.2] - 2026-12-01（配置编辑区：插件自带，不再赌宿主表单）

### 新增 / Added
- **组件配置编辑区**：插件详情页与三个组件行页面现在都带自己的配置卡片，
  直接读写每行的 Config（文本/数字/布尔三种控件，支持「恢复默认」）。
  字段元数据取自各行 schema，当前值来自宿主 configEditor 的
  configuration()（override > inherited > 默认），写入走官方持久化通道
  `configEditor.edit(entry, fn)`——与普通字段编辑同一链路，即时生效。
  A plugin-owned settings editor on the bundle page and all three row
  seats: reads each row's live values through the host configEditor and
  writes back via the documented edit() persistence path. No dependency
  on the host's auto-generated form for subpath rows.
- 服务端新增 `/api/dianshu-bridge/config` 桥（GET 语义的 action=get/set，
  仅本机 + POST + Origin 守卫，与登录桥同一套闸）。
- 三行行页：市场行 = 登录卡 + 配置区；安全柜行 = 配置区（与主站共用
  token，无需二次登录）；知识库行 = 配置区（组件仍是预留状态，只有
  libBaseUrl 一项）。

### 修正 / Corrected
- 0.9.1 条目里「宿主设置页按行 config 键渲染表单」的推断**不成立**：
  真机验证（卸载重装后字段仍缺失）+ 宿主源码核对表明，自动表单是否
  出现取决于 describe() 的内部条件（fiber.runtime.Config、ACTIVE 态、
  mirror 暴露），对子路径行不可靠。patch 里的 config 默认值块本身
  仍然保留——它是行默认值的正确来源，只是不再指望它渲染 UI。
  The 0.9.1 hypothesis was wrong: the auto form depends on describe()
  internals that do not fire reliably for subpath rows. The patch config
  blocks stay (they are the correct defaults source) but the UI no longer
  relies on them.

### 测试 / Tests
- 新增 config-api 9 例、web-api 配置桥 3 例；browser 冒烟改为展开
  函数组件验证三行配置区挂载。296 例全绿。

## [0.9.1] - 2026-12-01（设置页字段回归修复）

### 修复 / Fixed
- **设置页配置项恢复**：v0.9.0 拆行时删掉了 bundle patch 里各行的 `config:`
  默认值块，而宿主设置页正是按行 config 的键渲染表单（dsh-mnemon /
  dsh-free-search 同款做法），导致三行全部"没有配置"。现在每行声明自己
  的全量默认字段（市场 6 项 / 安全柜 5 项 / 知识库 1 项），带注释。
  v0.9.0 dropped the per-row `config:` default blocks from the bundle patch
  — but the Settings form renders exactly the keys declared there (same as
  dsh-mnemon / dsh-free-search), so every row lost its fields. Each row now
  declares its full default field list again.
- **`~/` 路径展开**：outputDir 等配置支持 `~` 前缀（宿主原样透传字符串，
  插件侧自行展开到家目录）。
- 新增 manifest 测试锁定「patch config 键 == 各组件 Config 字段」一致性。

## [0.9.0] - 2026-12-01（三行独立身份 + 详情页升级）

### 新增 / Added
- **组件行子路径化**：`rows/market/`、`rows/safe/`、`rows/kb/` 三个独立入口
  模块，各自携带行级 locale（标题/描述）与 icon.svg。宿主按行 name 的
  子路径解析行级元数据——设置页三行显示各自的名字与说明。
  Subpath row entries with per-row locale/icon; the host resolves row
  metadata from the subpath specifier.
- **行级配置**：每行只暴露与自己有关的 Config 字段（市场行 apiUrl/
  requestTimeoutMs/outputDir/apiDataKeep/downloadPollTimeoutMs/helperPage，
  安全柜行 dsboxApiUrl/dsboxCmdHost/dsboxCmdUser/outputDir/
  requestTimeoutMs，知识库行 libBaseUrl）。混合大表与 `component`
  判别字段退役——子路径模块本身就是身份。
- **详情页 README 兜底**：locale 不再声明 meta.detail，宿主详情页读
  双语 README（hero 图 + 三组件表 + 特性 + 工具明细 + 分置配置表）。

### 调整 / Changed
- `cordis.patch.yml` 行 `name` 改为子路径入口（`dsh-dianshu-market/market`
  等）；行 `id` 保持 v0.8.1 命名（开关状态按 id 记忆）。
- 包根 `index.js` 精简为市场行转发（兼容旧 profile 行引用）。
- `dianshu_secure_usage` 从市场行迁入安全柜行（安全柜共 7 工具）。

### 移除 / Removed
- `DETAIL.md`、`docs/DETAIL.md`、`docs/DETAIL.zh.md`（meta.detail 声明
  缺失文件正是「详细介绍文件无效」红字的根因）。

### 修复 / Fixed
- 设置页三个组件行标题/描述雷同的问题（用户实错报告）。

### 测试 / Tests
- 283 项：行级入口装配（市场 12 工具 + 4 桥路由、安全柜 7 工具零路由、
  知识库零注册）、行级 locale/icon 清单、README 兜底与 hero 图规范、
  废弃 DETAIL 文件移除校验。

> ⚠️ 升级提示：行 `name` 在安装时写入 profile，请**先卸载再重装**本
> 插件；仅重启不会刷新行信息。

## [0.8.1] - 2026-12-01（组件行更名）

### 调整 / Changed
- 设置里的三行按用户定稿更名：数据市场 `dianshu` → **`dianshu-data`**、
  数据安全柜 `dianshu-safe` → **`dianshu-safebox`**、知识库行保持
  `dianshu-lib`。旧 id 在 ROW_ALIASES 中保留为兼容别名（profile 行未刷新
  时仍能正确分支）；登录卡片行席位键同步为 `…#dianshu-data`。
- locale 描述、README、USAGE（中英）、测试断言全部对齐新行名。

### 真机冒烟（用户授权，2026-12-01）/ live smoke test
- 用凭据库现网 token 直连 dsbox-api 冒烟：`/user/info`、`/user/balance`、
  `/user/arrears/overview`、`/account/records/list`、`/order/query`、
  `/pay/detail`、`/bill/download` 全部打通，信封 resultCode=200 语义确认。
- 按抓包修正字段名：余额是 `accountBalance`（非 balance）；欠费总览是
  `isArrears/creditLimit/isDangerous/inGrace/graceEndTime/isPaused/
  owedInstances`；典枢号是 `authUserName`、手机是 `phone`。
- `/bill/download` 无账单月份实测为 HTTP 404 + 空 body → 专门映射为
  「该月无账单」。业务错误走 HTTP 200 + resultCode 400/404（订单/支付
  不存在），信封解包已覆盖。
- 流水行内字段仍未验证（该账户 0 条记录）；格式化器保持防御式取值。
- 测试 289 项（+2：account 真机形状全渲染、bill 404 空 body）。

## [0.8.0] - 2026-12-01（三组件定稿：安全柜落地、知识库留口子）

按用户 2026-12-01 口述愿景（同一典枢账户、三包=三开关）重构组件分工。

### 新增 / Added
- **dianshu-safe 数据安全柜**（从占位变为可用，6 个 `dsbox_*` 工具）：
  - `dsbox_account` 余额/欠费/资料汇总；`dsbox_records` 计费流水与支付详情；
    `dsbox_order` 订单核验与申领文件；`dsbox_bill` 月度账单 PDF 落盘。
    走 dsbox-api（`https://dsbox-api.dianshudata.com/api/`，信封 resultCode=200
    为成功，防重放 `_t`），与主站共用同一 token。
  - `dsbox_dv` 在买家命令服务器上编排官方 `dv` CLI（安全域/实例/白名单/审计/
    导入导出）：只读子命令直跑，写操作需 `confirm=true`；两段式 `dv auth login`
    （浏览器授权→粘回授权码）；`install` 走 apt（`deb [trusted=yes]
    https://repo.yeez.tech stable main`，datasafebox-cmd-cli，amd64+arm64）。
  - `dsbox_config` 查看通道就绪状态、保存 SSH 密码（record `dianshu/sshPassword`
    / 环境变量 `DIANSHU_SSH_PASSWORD`，绝不回显）。
- **lib/ssh-exec.js**：OpenSSH 密码注入执行器（SSH_ASKPASS_REQUIRE=force +
  askpass 临时脚本，密码只进子进程 env/stdin，绝不进 argv/日志）；sudo 走
  stdin；交互式登录会话跨工具调用存活（10 分钟惰性回收）；毁机命令黑名单兜底
  （rm -rf /、mkfs、dd of=/dev/、fork bomb、shutdown/reboot、curl|sh 等）。
- **市场组件新增 `dianshu_secure_usage`（第 13 个工具）**：同一 SSH 通道编排官方
  `dianshu` CLI（status/install/login/orders/download/run）。下载语义按实测标注：
  SL_PERMISSIVE 落 `.enc` 密文（解密仍走网页），SL_SECURED 落 `.sealed` 需
  `dv instance import` 导入安全域实例。
- 技能 `dianshu-safe`、`dianshu-usage`（dv/dianshu 命令手册，禁止编造子命令）。
- Config 新增 `dsboxApiUrl` / `dsboxCmdHost` / `dsboxCmdUser`（均 volatile）。

### 调整 / Changed
- **dianshu-lib 知识库改为纯预留**：不注册工具、不显示登录卡片，激活仅记日志；
  lib-client/lib-tools/卡片工厂等实现保留在仓库，待官方环境定版后一键恢复。
- locale meta.description 重写为三组件新分工。

### 测试 / Tests
- 287 项（+49：ssh-exec 16、dsbox-client 9、dsbox-tools 11、secure-usage 12、
  entry/manifest/skills 同步）。全部通过 stub 驱动，不碰真实网络。

## [0.7.1] - 2026-12-01（修复：多组件行激活崩溃）

### 修复 / Fixed
- **组件行激活崩溃**：v0.7.0 用 `ctx.fiber.entry.id` 判断当前激活的是
  哪一行，实测宿主并不保证暴露该字段 → 三行全部落进 market 分支，
  第二、三行注册 `dianshu_login` 时抛「tool already registered」，
  激活失败（`2 entries did not activate`）。激活失败还会污染后续的
  profile 重载流程——更新其他插件时被迫先卸载典枢。
  Entry-id probing was unreliable; component identity now comes from
  each row's own `config.component` (the documented per-row contract).
- cordis.patch.yml 三行各自写入 `config: {component: market|lib|safe}`。
- 注册改为撞名安全：同名工具已存在时跳过并告警，绝不崩掉整行激活
  （兜底旧 profile 未重装就升级代码的场景）。
- Config 新增 `component` 字段（union 常量，非 volatile：改动重启该行
  即生效）。测试 238 项（+4：config 优先、safe 空操作、撞名跳过、
  未知值回落告警）。

### 操作 / Action required
- **只需重启 DSH**。本地目录安装是符号链接，组件行与行上的 config 在每次
  启动时从包内 cordis.patch.yml 实时读取——实测 profile 里并没有典枢的
  行快照（.dsh-market/pending-rows.json 为空、cordis.patch.yml 无典枢行）。
  Restart only: rows are read live from the linked bundle's own patch file.
- 此前「更新其他插件必须先卸载典枢」的连带故障源于典枢行激活失败污染了
  重载流程；修复后更新其他插件不会再看到典枢的 did-not-activate 警告。

## [0.7.0] - 2026-11-30

### 新增 / Added
- **组件化拆分**：一个包在设置里拆为三行——`dianshu` 数据市场（12 工具）、
  `dianshu-lib` 知识库（6 个 dianshu_lib_* 工具，test-lib/knowhere 测试环境）、
  `dianshu-safe` 数据安全柜（占位，激活为空操作）。各行可独立启停。
  One package, three component rows; independent enable/disable.
- **知识库组件**：全自动登录（独立凭据 knowhere 会话，与主站 token 分库存储）、
  库列表（我的/公开）、词元检索（命中才计费，topK 钳 50）、文档/切片浏览、
  用量与计费流水（逐段降级）、MCP 接入配置生成（含凭据内嵌警示）。
  上游为测试环境且无接口文档，格式化全部防御式：未知结构降级为精简 JSON 回显。
- **配置项扩充**（全部 volatile，改完即生效）：
  `outputDir` 默认改为 `~/Downloads/dianshu-market`（旧目录台账扫描兼容）；
  `apiDataKeep` 数据 API 结果留档开关（默认开）；
  `downloadPollTimeoutMs` 链上发布等待上限（默认 10 分钟）；
  `libBaseUrl` 知识库站点地址。
- 内置技能 `dianshu-kb`（第 4 个）；设置页知识库登录卡片（独立桥
  `/api/dianshu-lib-bridge/*`，同一套 origin/loopback 守卫）。
- 测试 234 项（新增 lib-client 9、lib-tools 18、双凭据隔离、lib 桥、
  组件行分支、playwright lib 变体等）。

### 注意 / Notes
- **需要卸载后重新安装**：组件行在安装时写入 profile，热重载不会新增行。
- 知识库上游响应结构未官方承诺，字段以实测为准；工具遇到未知形态会
  回显精简 JSON 而不是猜字段。

## [0.6.2] - 2026-11-30（线上实测两处修正）

- 修复（已购 API 查询 401）：data-api 子网关鉴权此前照抄上游的
  「空 token 头 + 完整浏览器 cookie 集」——但插件只持有 localStorage
  的 token、没有全套 cookie，单 cookie 通道线上 401。改为
  **真值 token 头 + Cookie 双通道**（任一被识别即通过，与主站鉴权同源）。
- Fix (purchased-API list 401): gateway auth now sends the REAL token header
  plus the Cookie fallback. The upstream empty-header path relies on a full browser
  cookie set the plugin never holds.
- 修复（登录弹两个窗口）：authorize 授权页签不再预开——只开【一个】站点
  窗口；站点凭证在 60 秒内迟迟没出现时，才补开授权码页签做兜底
  （同一浏览器上下文，登录态还在，打开即出码）。
- Fix (two browser windows): the authorize tab is opened lazily — normally
  you now see exactly ONE window; the code-fallback tab only appears if no
  site credential shows up after 60s.
- 测试 197 全绿（新增延迟开页签与双通道鉴权用例）。

## [0.6.1] - 2026-11-30（线上实测驱动的下载修复）

- 修复（P0，用户实测「未找到任务 P…」）：pipeline 查任务后按
  `{data:[…]}` 再取一层，而 `client.listTasks` 的真实契约是**已解包的数组**
  （内部已 `unwrap().data`）——双重解包永远拿到空表。改为数组下标，
  并把测试替身从错误的对象形状改成与真实现同形状（错误替身正是
  该 bug 的掩护者，教训⑥的契约版）。
- Fix (P0): the pipeline double-unwrapped `listTasks` (real contract is the
  unwrapped array), so every download failed with "task not found" after
  KMS/keystore succeeded. Test double corrected to the real shape.
- 线上探针实证：过期 token 的接口返回 = HTTP 200 + 信封 resultCode 401
  「失败,用户未登录或登录失效」（0.6.0 的双路过期识别按此设计）；
  公开 GraphQL 首页推荐真实打点通过（22 个板块，信封解析一致）。
- Live probes: expired-session envelope shape confirmed; public homepage
  GraphQL verified end-to-end against the real API.

## [0.6.0] - 2026-11-30（线上协议全面回归修复）

- 修复（P0，下载报错直接原因）：pipeline/chain 两处把 **async 的 token getter
  当同步用**——`"jwt": client.getToken()` 拼出 `[object Promise]`，Vault 报
  「compact JWS format must have three parts」。全部补 await；测试替身同步
  改成返回 Promise 的真异步形状（假替身是这类 bug 的温床）。
- Fix (P0): un-awaited async token getters produced `[object Promise]` JWTs.
- 修复（P0，call_api）：uniqueApiId 改从 **API 详情** 解析
  （`detail.uniqueApiId || detail.apiCode`）——已购列表项根本没有这个字段；
  method 缺省按详情 requestMethod（1=GET 其余 POST，零值按 POST）；
  query/body 合并为单一 params（同键 body 覆盖 query，对象值 JSON 序列化）。
- Fix (P0): call_api resolves uniqueApiId from the API detail (list items lack
  the field), derives default method from detail, merges query/body into one
  Single merged params map.
- 新功能：call_api 结果落盘（`{outputDir}/api-data/
  {名称}_{时间戳}.json`，双层 JSON 解包 + 2 空格缩进，写失败仅告警；
  返回全文不再截断 20000 字符。
- New: call_api results persist to `{outputDir}/api-data/*.json`;
  full text returned, no 20000-char clipping.
- 下载目录规整：默认落 `{outputDir}/downloads/`（显式 outputDir 参数原样
  使用）；workspace 台账扫描兼容新旧目录。
- Downloads now default to `{outputDir}/downloads`.
- 登录捕获优先级修正：站点 **cookie token 最权威**，其次
  localStorage，授权码兑换只在超时后作兜底——避免把 Casdoor access_token
  存成站点 token 导致 KMS 401。
- Login capture priority: site cookie token first, localStorage second,
  auth-code exchange only as post-timeout fallback (site token is what KMS
  accepts).
- 密封下载改流式：响应体流式写临时文件 + 分块流式解密（unsealToFile），
  大文件不再整读内存；仅接受 200/206。
- Sealed download streams to disk (no full arrayBuffer), accepts 200/206 only.
- 错误语义全面规整：未登录/过期一律 **抛错** 且带统一中文前缀
  （查询订单失败: / 调用 API 失败: / 下载失败: …）；过期判定同时识别
  HTTP 401/403 与信封 resultCode 401「未登录或登录失效」（线上探针实证）。
- Error semantics: not-logged-in/expired now throw with exact Chinese
  prefixes; expiry detection covers both HTTP 401/403 and envelope
  resultCode 401 (verified against the live API).
- 数据 API 网关鉴权修正：`/api/getBuyerApi`、`/api/detail` 改发
  `token: <t>` + `Cookie: token=<t>` 双通道，真实调用端点本就无登录态。
- Data-API gateway auth: real token header + Cookie fallback.
- 其他：链上状态查询 fail-closed（非 100 抛「检查链上状态失败」）、
  publishStatus 语义修正（0 才发交易、3 直接失败）、fetchTask 无条件查封装
  私钥（额外记 warning）、KMS 响应截断 200→1000 并区分缺字段
  文案、client 超时覆盖响应体解析、strict 非 200 一律报错、keystore scrypt
  maxmem 动态上限、crypto 注释字节数勘误、dianshu_apis 描述加防编造护栏。
- Misc: chain status fail-closed, publishStatus 0/3 semantics, unconditional
  sealed-private-key fetch, KMS error wording, timeout spans body parse,
  dynamic scrypt maxmem, comment fixes, apis description guardrail.
- 测试：196 项全绿（新增 call_api 新契约、下载目录、网关头、JWT 预检、
  信封 401、流式解密、授权码兜底时序等回归用例）。
- Tests: 196 green (new contracts above all covered).

## [0.5.2] - 2026-11-30（修复 + 新功能：授权码 PKCE 登录链路）

- 修复（装用失败 #7，决定性）：index.js 曾把凭据缝写成 `get credentials()`
  属性名，token-store 解构的是 `getCredentials`——缝永远拿不到，所有绑定
  （卡片/对话/浏览器登录）统一报「当前宿主没有凭据存储能力」。改为
  `getCredentials: () => ctx.get("credentials")`，并加接线回归测试
  （假缝 modifyRecord/deleteRecord 必须被调用）。
- Fix (install failure #7, decisive): the credentials seam was passed under
  the wrong key, so every bind path reported "no credential storage".
- 新功能：官方 SSO（Casdoor）授权码登录链路（lib/oauth.js，PKCE S256 免
  client_secret）。浏览器登录现在优先导航到带 code_challenge 的 authorize
  页（state=cliCallback，授权码直接显示在页面上），三条捕获链路：
  回调 URL ?code= → 页面「授权码: …」→ 站点 localStorage token 兜底；
  授权码经 /api/login/oauth/access_token + code_verifier 兑换，一次性码
  不重试，兑换失败自动降级继续等 localStorage。
- New: auth-code (PKCE) capture in the automated browser login, mirroring
  the official CLI flow; localStorage stays as fallback.
- 测试：oauth.test.mjs 10 例；playwright-login.test.mjs 重写为按轮回放
  url/text/token 的替身，新增码捕获/兑换失败降级/authorize 回退 3 例。
- 文档：USAGE/README 登录一节补充授权码链路说明。

## [0.5.1] - 2026-11-30（修复：浏览器登录打开 404 协助页）

- 修复：点击「浏览器登录」后系统浏览器打开
  `dianshudata.com/dsh-login?port=…&state=…` 显示站点 404 页、流程空等
  超时。根因：典枢站是 SPA，任意路径都返回 HTTP 200 壳页，协助页探测
  无法区分「/dsh-login 已上线」与「客户端路由 404」。
- 变更：回环协助页流程改为默认关闭（`browserLogin` 新参数
  `helperPage=false`）；主路径直接走本机浏览器窗口全自动登录
  （playwright 链路），不再依赖站点配合。
- 新增：配置项 `helperPage`（volatile，默认关）——站点真正部署
  /dsh-login 协助页后，可在设置里开启回环回调登录。
- 接线：工具与插件页卡片共用同一个 `loginImpl` 包装，调用时实时读取
  `helperPage` 配置。
- 测试：回环用例显式 `helperPage:true`；新增默认路径用例（断言不探测
  站点、不开系统浏览器、继承取消信号）；176/176。

## [0.5.0] - 2026-11-30（全自动登录：不再需要 F12 复制 token）

- 新增：插件页登录卡片主按钮「浏览器登录（推荐）」——点一下自动打开本机
  Chrome/Edge 窗口（全新临时 profile，不碰日常浏览器数据），用户在窗口里
  正常登录（微信扫码/密码均可），插件轮询页面 localStorage 取回 token，
  验证绑定后自动关窗。全程零复制；等待上限 5 分钟，可取消。
- 新增：`lib/playwright-login.js`（playwright-core 驱动，通道依次试
  chrome→msedge；无浏览器/依赖缺失给可读错误），`browserLogin` 在站点
  （0.5.1 起回环协助页流程默认关闭，需配置 helperPage 显式开启。）
- 新增：桥路由 `POST /api/dianshu-bridge/browser-login`
  （action start|status|cancel，进程内单例后台流程；运行中 start 幂等；
  cancel 后迟到 token 丢弃不入库；成功走与 bind 相同的先存后验回滚）。
- 变更：`dianshu_login(action="browser")` 描述与错误文案改为全自动口径，
  新增 playwright-missing/no-browser 软引导；手动贴 token 降级为备用路径
  （卡片与工具都保留）。
- 依赖：新增唯一真实运行时依赖 `playwright-core`（纯 JS，不含浏览器
  二进制，约 8MB）；本地目录安装需 `npm install` 一次。
- 文档：README/USAGE 登录章节重写为「方式 0 浏览器按钮 → 方式 1 对话 →
  方式 2 手动备用」；locale 描述同步。
- 测试：新增 playwright-login 10 例、browser-login 兜底 2 例、桥
  browser-login 6 例（含 cancel 竞态）；175/175。

## [0.4.2] - 2026-11-30（登录卡片渲染成空框的修复）

- 修复：v0.4.0 起卡片位置只剩一条空框。根因：`h = jsxRuntime.jsx` 却按
  `createElement` 习惯传可变 children——真 React 的 `jsx(type, props, key)`
  会静默丢弃第 3 个及之后的参数，`ds-card` 内所有子节点（标题/输入框/按钮）
  全部丢失，只剩带边框的空 div。测试 stub 此前不校验 children 所以漏网。
- 改法：`h` 改为显式把多余参数收拢进 `props.children` 再调 jsx；
  `test/browser.test.mjs` 新增子树断言（detail 态必须数到 input/button，
  函数组件就地展开），此类 children 丢失今后必红。
- 注：v0.4.1 的 renderer inject 声明保留（ctx.slots 来源，无害且更稳）。

## [0.4.1] - 2026-11-30（登录卡片不渲染修复）

- 修复：v0.4.0 插件页登录卡片不出现（详情页只剩一条空框）。根因：
  `package.json` 的 `dsh.client.inject` 缺 `@deepseek-ai/dsh-client-ui-renderer`
  ——`ctx.slots` 这个客户端 seam 由它提供；缺失时宿主客户端 apply 直接失败，
  两个座位从未注册。对照先例：dsh-free-search 与 dsh-connect-trae 的
  inject 列表均含 renderer。
- 加固：`lib/browser.js` apply 增加 `ctx.slots` 缺失守卫——console.error
  留痕后安静退出，不再向宿主抛穿；新增 browser/manifest 回归测试（158 例）。

## [0.4.0] - 2026-11-30（插件页登录卡片 + DETAIL 声明修复）

- 新增：**DSH 插件详情页内嵌「典枢登录」卡片**（浏览器 bundle `lib/browser.js`，
  经 `plugins.bundle.config` / `plugins.row.config` 两个座位挂载）：
  显示登录态（昵称 + token 掩码），粘贴 token 一键绑定，退出登录，
  打开典枢网站快捷链接；折叠态在插件行显示一行状态。
- 新增：`lib/web-api.js` 设置页服务端桥 `/api/dianshu-bridge/{status,bind,logout}`：
  POST-only、跨站/Origin/回环三重守卫；绑定沿用「先存后验、失败回滚」守护；
  status 校验失败只标 stale 不清凭据（防断网误登出）。
  `webServer` 缝走延迟 `ctx.inject`——无头宿主照常激活。
- 修复：插件页红字「插件声明的详细介绍文件无效」——宿主规范里
  `meta.detail` 必须是**文件路径**（`docs/DETAIL.md` / `docs/DETAIL.zh.md`，
  内容为一行预览图 `![preview](preview.svg)`），0.3.x 误把长文本塞进了
  locale；功能说明改放 `meta.description`，预览图为无文字自包含 SVG。
- 测试：新增 `test/web-api.test.mjs`（15 例，含守卫与回滚）、
  `test/browser.test.mjs`（5 例，加载协议/座位/渲染冒烟）；
  entry 测试补 `ctx.inject` 替身与无头宿主负例。`npm test` 156 全绿。

## [0.3.3] - 2026-11-30（技能名平名化 + provider 自校验）

- 修复：嵌套技能用了 `dianshu-market/login` 这类斜杠名，宿主规则是
  `/^[a-z0-9]+(?:-[a-z0-9]+)*$/` 且 ≤64（镜像 dsh-mnemon-source-skills 校验），
  provider 返回非法名会让宿主**每轮**报错刷屏，只能关插件。
- 技能改名：`dianshu-market/login` → `dianshu-login`，
  `dianshu-market/search` → `dianshu-search`（目录结构不变，交叉引用同步）。
- 加固：`PackageSkillProvider.list()` 自带名字守卫——非法名跳过并留日志，
  绝不再把脏候选递给宿主；新增临时目录负例测试。`npm test` 135 全绿。

## [0.3.2] - 2026-11-30（宿主 logger 形状修复）

- 修复：`apply()` 里把宿主 `ctx.logger` 的返回值当可调用函数用——真实宿主
  返回的是**带 `.info/.warn/.error` 方法的对象**（两态：工厂/本体），
  装用即 `TypeError: log is not a function`。
- 新增 `lib/log.js`：日志适配器（复刻 dsh-plugin-wallpaper-engine 先例），
  两态兼容 + console 镜像兜底 + 激活里程碑日志。
- 测试基建：`entry.test.mjs` 假 ctx 的 logger 改为忠实的「方法对象」形状，
  新增老宿主形态（logger 即对象）与未接线形态（undefined）两组回归。
  `npm test` 134 项全绿。

## [0.3.1] - 2026-11-30（schema DSL 本地校验）

- 修复：`dianshu_call_api` 的 `query`/`body` 对象参数缺
  `additionalProperties`——宿主 DSL 要求 object 节点**显式**声明开放度
  （`dsh-tools/src/schema.ts:368`），此前装用即 `JsonSchemaError`。
- 新增 `lib/schema-dsl.js`：宿主工具 schema 编译规则的本地复刻，
  **收集全部违规**（宿主首错即抛，本地一次看全）。
- 测试基建升级：`pretest` 生成的 dsh-tools 替身 `defineTool` 现在会跑
  该校验器；新增 `test/schema-dsl.test.mjs`（正/负 8 组用例）；
  `tools.test.mjs` 白名单同步。`npm test` 132 项全绿。

## [0.3.0] - 2026-11-30（浏览器跳转登录）

- `dianshu_login` 新增 `action="browser"`：本机起回环回调服务（127.0.0.1 随机端口 +
  一次性 state），打开系统默认浏览器跳转站点协助页，用户在浏览器里登录后 token
  自动回到插件并验证存储。协助页未上线/打开失败/超时均给出软文案并回退手动绑定。
- `lib/browser-login.js` 新模块 + 7 项单测（假协助页闭环）；bind 路径与 browser
  共用「先存后验、失败回滚」守护。
- 注：全自动体验需典枢网页端上线 ~30 行的 `/dsh-login` 协助页（前端小改，
  见 docs/USAGE.md 附注）；插件侧已就绪，页面上线即生效，无需更新插件。
- 向量生成器移出插件仓库（fixture 独立维护），
  fixtures 出处见 `test/fixtures/README.md`。
- 修复：`Config.requestTimeoutMs` 误用 `z.number().integer()`——宿主 schemastery
  无 `.integer()`，导致装用即 `failed to import`。改为 `z.natural().min(1000)`。
- 测试基建：新增 `scripts/test-host-setup.mjs`（pretest），schemastery 替身升级
  为软链宿主 profile 真包，此类「替身宽容、宿主崩」的 API 误用从此当场暴露。

## [0.2.0] - 2026-11-30（M1+M2+分析）

- 新增 `dianshu_call_api`：已购数据 API 直连调用（ECDH + AES-GCM 加密通道，
  逐字节回归验证）。
- 新增 `dianshu_download`：密封数据文件下载 + 本地解密
  （KMS keystore 口令、封装密钥解密、链上授权自动发起与轮询、逐块 AES-GCM）。
- 新增数据分析三件套（纯本地，零依赖上传）：
  `dianshu_data_inspect`（格式/列画像/预览）、
  `dianshu_data_analyze`（内存 SQLite 只读 SQL）、
  `dianshu_workspace`（下载台账与工作区管理）。
- 配置新增 `outputDir`（热更新）。
- 测试 64 → 118 项（加密向量、下载管线、SDK 往返、分析、工具行为全覆盖）。
- Docs: README/DETAIL/USAGE 同步 v0.2；双语 locale 更新。

## [0.1.0] - 2026-11-30（M0）

### Added
- 7 个只读工具：`dianshu_login`（绑定/状态/退出）、`dianshu_account`、
  `dianshu_transactions`、`dianshu_search`（market/recommend/mine）、
  `dianshu_dataset`、`dianshu_orders`、`dianshu_apis`（列表/详情）。
- token 凭据存储：DSH credentials 记录（`dianshu/token`）→ 引用
  （`DIANSHU_TOKEN`）→ 环境变量 三层解析，绑定即验证、失败回滚。
- 内置技能 `dianshu-market`（含 login / search 子技能），经
  `ctx.skills.registerProvider` 随包发布。
- 设置项（volatile，改后不重启即生效）：`apiUrl`、`requestTimeoutMs`。
- 中英文 locale（meta.title/description/detail）、双语 README、
  使用手册（docs/USAGE*.md）、插件详情页（docs/DETAIL.md）。
- 单元测试 57 项（client / format / token-store / tools / skills / manifest），
  `npm test` 零依赖可跑。

### 规划中（未实现，勿在文案里宣称）
- M1 `dianshu_call_api`（加密数据 API 直连，secp256k1/ECDH 管线）
- M2 `dianshu_download`（密封文件下载 + 解密）
- M3 扫码登录（浏览器自动化）与设置页登录卡片
