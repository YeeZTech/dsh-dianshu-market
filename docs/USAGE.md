# 使用手册

本手册面向「装好插件之后」的日常使用。安装步骤见根 README。

## 1. 第一次登录

> 登录是**全自动**的：不需要 F12、不需要复制任何东西。
> 手动绑定只作为备用路径保留（断网、没装 Chrome/Edge 等场景）。

### 方式 0：插件页「浏览器登录」按钮（推荐）

DSH 设置 → 插件 → **典枢数据市场**，详情页「典枢登录」卡片顶部就是
**「浏览器登录（推荐）」**按钮：

1. 点按钮 → 插件自动在你机器上打开一个典枢网站窗口
   （优先用已安装的 Chrome/Edge，全新临时配置，不碰你日常浏览器数据）；
2. 在窗口里照常登录：微信扫码或账号密码均可；
3. 登录成功的瞬间，插件自动从页面取回凭证、关窗、验证并绑定，
   卡片回显你的昵称。**全程不用复制任何字符串，token 不经过聊天。**

取凭证的优先级以**站点登录态为准**：先看浏览器里的站点
cookie token（典枢后端、尤其 KMS 只认这个），其次 localStorage token；
官方 SSO 授权码链路（与官方 CLI 同款 OAuth2 + PKCE）只在超时前没拿到
站点凭证时才作为兜底兑换。对用户都完全透明。

等待上限 5 分钟，可点「取消」。如果机器上没有 Chrome/Edge，卡片会给出
原因，此时走方式 2 的备用绑定。

### 方式 1：对话里说「登录典枢」

对助手说「**登录典枢**」，助手调用 `dianshu_login(action="browser")`，
效果与按钮相同（同一条全自动链路）：打开本机浏览器窗口等你登录，
凭证自动取回。（实验性的站点协助页回环流程默认关闭——典枢站是 SPA，
任意路径都返回 200，探测分不出协助页是否真上线；待站点部署
`/dsh-login` 后可在设置里开启 `helperPage` 启用回环回调。）
已登录且凭证有效时该调用直接返回昵称，不会重复开窗。

### 方式 2：手动绑定 token（备用）

1. 浏览器打开 https://dianshudata.com 并登录（微信扫码或账号密码均可）。
2. 按 `F12` 打开开发者工具 → **应用 / Application** 标签 →
   左侧 **Local Storage** → `https://dianshudata.com`。
   （Safari 需先在 偏好设置→高级 勾选「显示开发菜单」。）
3. 找到键名 `token` 的那一行，双击值，**整行复制**——JWT 很长，
   截断会导致验证失败。
4. 回到 DSH 对话，直接说：

   > 帮我登录典枢，token 是 eyJhbGciOi……（粘贴完整值）

   助手会调用 `dianshu_login(action="bind")`。该工具先保存、再调用
   平台 getUserInfo 验证：成功会回显你的昵称；失败自动回滚，
   不会留下坏凭据。插件页卡片底部的「备用：手动粘贴 token」同理。

> 不想把 token 发到对话里？把它写进宿主凭据引用 `DIANSHU_TOKEN`
> （或 DSH 环境变量注入），插件读取顺序为：
> 记录 `dianshu/token` → 引用 `DIANSHU_TOKEN` → 进程环境变量。

## 2. 日常能问什么

| 你说 | 助手调用 |
| --- | --- |
| 「典枢上有没有 XX 数据集」 | `dianshu_search(scope="market", keyword="XX")` |
| 「首页有什么推荐」（未登录也行） | `dianshu_search(scope="recommend")` |
| 「我发布的数据集审核过了吗」 | `dianshu_search(scope="mine")`（结果带上下架状态） |
| 「我上架/下架里的数据」 | `dianshu_search(scope="mine", status=1)` / `status=2` |
| 「看下 ID 1234 这个数据集」 | `dianshu_dataset(datasetId=1234)` |
| 「把 ID 1234 下架 / 重新上架」 | `dianshu_dataset_listing(datasetId=1234, action="offline"/"online")` |
| 「我还有多少钱 / 最近买了啥」 | `dianshu_account` |
| 「最近一个月的消费明细」 | `dianshu_transactions` |
| 「我买过的数据都能下载吗」 | `dianshu_orders(downloadableOnly=true)` |
| 「我的订单列表」 | `dianshu_orders` |
| 「我买过哪些数据 API」 | `dianshu_apis` |
| 「API 7 需要传什么参数」 | `dianshu_apis(apiId=7)` |
| 「登录典枢」 | `dianshu_login(action="browser")` |
| 「退出典枢登录」 | `dianshu_login(action="logout")` |

搜索/列表结果里带 `📋 https://dianshudata.com/dataDetail/<id>` 链接，
点开会到网站详情页，两边数据同源。

## 3. 取数：调用 API 与下载数据集

**已购数据 API（在线取数）**

- 「调用我买的那个身份证核验 API，参数 name=张三, idno=…」
  → `dianshu_call_api`（加密握手全自动，返回明文结果；结果同时落盘到
  `{outputDir}/api-data/{API 名称}_{时间戳}.json`，方便二次分析）
- 不知道 apiId？先 `dianshu_apis` 列一下，两个 ID 都能用。

**已购数据文件（下载 + 本地解密）**

- 「把订单 TC2026… 的数据下载下来」→ `dianshu_download`
  - 文件默认落到 `{outputDir}/downloads/`（outputDir 默认
    `~/Downloads/dianshu-market`；传 `outputDir` 参数可指定别处）；
  - 首次下载若数据需链上授权，会自动发起并轮询（最长约 10 分钟）；
  - 解密全程流式在本机完成，落盘即明文。

## 3.5 数据安全柜组件 + 安全可控的数据使用

安全柜是独立组件行（三行模式，设置里可单独开关）。与主站**同一典枢
账户**：主站登录后安全柜 API 直接可用；命令服务器（跑 `dv` / `dianshu`
CLI 的 Linux 机器）走 SSH，需要一次性配置。

- 一次性配置：服务器地址**不进配置**——每次在会话里告诉助手命令服务器 IP
  （如 `203.0.113.10`，支持多台按次切换）。命令最终**以 root 运行**：默认
  root 直连；服务器只允许 ubuntu 等普通用户登录时传 `user` 参数（或 host
  写 `ubuntu@IP`），插件自动 sudo 提权。SSH 密码对话里说一声即由 `dsbox_config`
  按主机落库（绝不回显）；也可用环境变量 `DIANSHU_SSH_PASSWORD` 兜底。
- CLI 登录态自动校验：跑业务命令前先探 `dianshu whoami` / `dv auth
  whoami`，**过期**或**登录账户与当前典枢账户不一致**时自动发起重新登录
  并回授权链接，不带坏状态硬跑。
- 查账：`dsbox_account` 余额/欠费/资料；`dsbox_records` 计费流水（可给
  payCode 看支付详情）；`dsbox_bill 2026-11` 下载月度账单 PDF；
  `dsbox_order` 按订单号/申领号核验。
- 安全域与实例（`dsbox_dv`）：只读命令（`dv domain list`、`dv audit list`
  等）直接跑；写命令（create/start/import/approve…）会先把完整命令展示
  给你、需 confirm=true 二次确认。首次使用：`action="install"` 走 apt 装
  dv CLI，再 `action="login_start"` 两段式登录（浏览器授权→把页面显示的
  授权码发回）。
- 市场组件同步新增 `dianshu_secure_usage`：在你指定的服务器上跑官方
  `dianshu` CLI——已购列表、下载取数。注意交付语义：SL_PERMISSIVE 落
  `.enc` 密文（解密仍走网页），SL_SECURED 落 `.sealed` 需用 `dsbox_dv`
  导入安全域实例后才能使用。
- 安全边界：SSH 执行器带毁机命令黑名单（rm -rf /、mkfs、shutdown 等一律
  拒绝）；密码只进子进程环境/标准输入，不进命令行、日志与对话。
- 知识库组件现为**预留占位**：官方测试环境未定版，激活不注册任何工具；
  实现保留在仓库，站点转正后恢复。

## 3.7 发布数据（两段式：草案 → 确认）

发布**不可撤销**（真的建数据集、真的上链、真的开始收钱），所以插件不给「一次
调用直接发出去」的入口。任何一次发布都要走两步：

1. **出草案** `dianshu_publish_data`：只做只读体检（登录态、钱包、评估算法、
   安全域、封面、源文件统计），给人一份可读草案 + 一个 6 位确认码。
   这一步**不加密、不上传、不建集、不上链**。
2. **确认发布** `dianshu_publish_confirm(draftId, confirmCode)`：用户看过草案、
   明确说「发」之后才调用，这时才真正执行下面的链路。

> 模型可以自动读数据、写标题/描述/标签、挑封面，但**不能替你按下发布键**。
> 草案 30 分钟内有效、只能用一次；源数据在出草案后被改过会被拒绝
> （审过的必须就是发出去的那份）。

确认之后执行的链路：

| 步骤 | 做的事 |
| --- | --- |
| 1. 打包 | `source` 是目录时先打 zip（单文件直接用） |
| 2. 加密 | 用你钱包公钥逐块加密成 `.sealed`；明文**始终不出本机** |
| 2.5 自检 | 立刻用同一把私钥把 `.sealed` 反向解一遍，核对滚动哈希与字节数；不一致就中止（上传很贵，建集不可撤销） |
| 3. 元信息 | 生成同名 `.meta.json`（`data_hash` / `hash_sig` / `shu_public_key`） |
| 3.5 安全域（可选） | 安全可控交付时：查已有安全域，没有就现建一个（私钥先用 KMS 包成密文） |
| 4. 上传 | 两件都传 DOS（COS 直传，大文件分块），拿到 `dos://` 逻辑地址 |
| 5. 建集 | 调 `/dataset/new/save`，带上审计参数、封面、大小与 MD5 |
| 5.5 绑定域（可选） | 安全可控交付时把数据集绑到安全域（新建的域附带密文私钥） |
| 6. 上链 | `createStaticData` 交易（先 dry-run 估 gas），轮询到发布完成 |

草案参数（`dianshu_publish_data`）：

| 参数 | 必填 | 说明 |
| --- | --- | --- |
| `source` | 是 | 本地文件或目录的绝对路径 |
| `name` | 是 | 数据集名称（市场里展示的标题） |
| `price` | 是 | 售价，单位元，最低 0.1 |
| `cover` / `covers` | 是 | 封面：本地图片路径（自动上传）或 https 地址；服务端至少一张，多张用 `covers` |
| `description` / `tag` | 否 | 说明与标签（`descFormat` 支持 `html` / `markdown`）。标签多个用逗号或分号分隔，插件自动转成平台分号格式（如 `微博,社交媒体,情感分析` → `微博;社交媒体;情感分析`） |
| `controllable` | 否 | 安全可控交付（`SL_SECURED`）：自动准备/复用安全域并绑定；需要配置 `domainBackendUrl` / `dsboxManagerUrl` / `kmsUrl`（可跟随 `env`；测试环境暂无前两条） |
| `securityLevel` | 否 | 站点枚举写法：`SL_PERMISSIVE` / `SL_SECURED` / `SL_ADJUSTING`；传 `SL_SECURED` 等价于 `controllable: true` |
| `auditType` | 否 | `0` 平台托管算法审计（默认）；`1` 自有服务器审计 |
| `serverUrl` / `serverPublicKey` | 否 | `auditType=1` 必填：商家审计服务器地址与公钥（公钥同时作为审计 PKEY） |
| `algorithmId` / `estimateAlgorithmIds` | 否 | 指定评估算法（默认用该文件类型下第一个真实评估算法） |
| `pattern` | 否 | 文件类型（=文件后缀，如 `zip`/`csv`/`txt`），默认按源文件后缀自动推断；目录发布视为 `zip` |
| `rcrFromSeller` / `datasetChargeRatio` | 否 | 分佣比例 |

确认参数（`dianshu_publish_confirm`）：只有 `draftId` 与 `confirmCode` 两个。

注意事项：

- 发布要登录态 + 钱包已初始化（keystore 能用 KMS 口令解开）。
- 服务端**要求至少一张封面图**，没有会直接拒（这是站点侧限制，不是插件加的）。
- 上链要等网络确认，通常几十秒到几分钟；超时后数据集已建好，去网站上查看状态。
- 中间产物（`.sealed` / `.meta.json` / 临时 zip）发布结束就清理，不留垃圾。
- 安全可控交付是「域级授权」：换新域要重新发布；已有域会直接复用，
  发布结果里会写 `安全域 DM…（新建/复用）`，便于核对。
- 草案落在 `<outputDir>/publish-drafts/`（只存确认码哈希，不存明文），
  确认成功后自动删除。

一次完整对话：

> 我：「把 ~/data/客户画像.csv 发到典枢，叫『客户画像样本 10 万条』，卖 39，封面 ./cover.png」
> 插件：草案（名称/价格/封面/文件数/封装后大小/审计模式/评估算法）+ 确认码 `A7K2M9`
> 我：「就这样，发」
> 插件：`dianshu_publish_confirm(draftId=…, confirmCode=A7K2M9)` → 数据集 #1234 + 页面链接

### 发布之后：上架与下架

数据集发布后走的是「审核 → 上架」流程，之后卖家可以随时下架、再申请上架：

| 你说 | 助手调用 | 效果 |
| --- | --- | --- |
| 「把 ID 1234 下架」 | `dianshu_dataset_listing(datasetId=1234, action="offline")` | 立即生效，市场不可见 |
| 「再把它上架」 | `dianshu_dataset_listing(datasetId=1234, action="online")` | 提交审核，状态变「待审核」，通过后自动上架 |
| 「把 1234 删掉」 | `dianshu_dataset_listing(datasetId=1234, action="delete")` | **不可逆**，仅已下架/审核不通过的可删 |
| 「我发布的数据都是什么状态」 | `dianshu_search(scope="mine")` | 每条带「已上架 / 已下架 / 待审核 / 审核不通过」 |
| 「我下架了哪些」 | `dianshu_search(scope="mine", status=2)` | 按状态过滤（1 上架 / 2 下架 / 3 待审 / 4 被拒） |

注意两点：下架**立即生效**、不可撤销地停止售卖（可重新上架，但要再审核）；
上架**不是立即恢复**，审核通过才重新出现在市场。已上架或审核中的数据集重复提交上架会被直接拒绝。

### 编辑元数据（两段式：草案 → 确认）

改名称 / 价格 / 标签 / 说明 / 封面 / 卖方佣金走 `dianshu_dataset_edit`，与发布同款的两步闸门：

1. **出草案** `dianshu_dataset_edit(datasetId, ...要改的字段)`：只读取线上详情做基线，
   输出一份「哪个字段从什么改成什么」的差异清单和 6 位确认码，**不会提交任何改动**。
2. **确认后提交** `dianshu_dataset_edit_confirm(draftId, confirmCode)`：你（用户）看过
   草案并明确同意后才会真正保存。

要点：
- 没传的字段原样保留；封面 `imageUrls` 支持 https 地址或本地图片路径（本地文件在确认
  阶段自动上传图床），传了就整体替换现有封面。
- **数据文件与文件后缀（pattern）不可改**——需要换文件请重新发布；审核方式等高级选项
  编辑页也不开放。
- 提交后状态变「待审核」（实测确认），需再过一轮平台审核才恢复上架。
- 草案 30 分钟内有效且只能执行一次；生成草案后本地封面文件若被改动，提交会被拒绝。
## 3.9 配置项在哪改

设置页卡片只展示**登录**与**下载目录**两项（界面精简，其余
字段暂不上卡片）；全量字段按组件行分组，聊天里 `dianshu_config`
查看/修改。编辑区由插件自带（不依赖宿主的自动生成表单）：

- **入口**：设置 → 插件 → 典枢数据市场 → 详情页的登录卡 + 下载目录卡
  （主行行展开页同款）；全量配置走聊天 `dianshu_config`
  （action=get 按三行分组看清单；set 省略 component 时同名键**扇出**到
  所有声明它的行——如 outputDir 会同时改市场行与安全柜行）。
- **运行环境 `env`**：`production`（默认）/ `test`。改这一个字段，
  站点、主 API、DOS、KMS、数据 API、安全柜地址整套切换——各地址字段
  留空即跟随环境，需要混搭时再单独填。
- 数据市场其余字段：`apiUrl`、`requestTimeoutMs`、`outputDir`（支持 `~/`
  前缀）、`apiDataKeep`（调用结果留档开关）、`downloadPollTimeoutMs`
  （链上发布等待上限）、`helperPage`（登录协助页实验开关，默认关）、
  `dosUrl`（上传地址）、`domainBackendUrl` / `dsboxManagerUrl` / `kmsUrl`
  （安全可控发布的三条后端，公开交付用不到；测试环境暂无前两条）、
  `sentryDsn`（错误上报地址，默认公司 Sentry，**留空即关闭**；只上报
  脱敏后的异常，不发 token 与文件内容）、`sentryWarnings`（是否连 `warn`
  级日志一起上报，默认开；`error` 始终上报）。
- 全局日志：插件会把宿主 `logger.error`（以及开启时的 `logger.warn`）也发到
  同一个 Sentry 项目，事件带 `source=logger`。同一日志 1 分钟内只报一次、
  每分钟最多 20 条；market 与 safebox 共用同一个出口，不会重复上报。
- 数据安全柜 1 项：`dsboxApiUrl`（`outputDir` / `requestTimeoutMs` 与
  市场共用同一字段）。`dsboxCmdHost`/`dsboxCmdUser` 已退役：
  服务器与登录用户按次在会话里给（非 root 自动 sudo，命令仍以 root 运行）。
- 知识库 1 项：`libBaseUrl`（转正后指向正式站点即可）。
- 全部字段即时生效（volatile），无需重启；「恢复默认」清除自定义值。
- 写入走宿主官方配置通道（configEditor），与设置页同一条持久化链路，
  重启后保留。

升级注意：行信息在安装时写入 profile——**请先卸载再重装**本插件，
仅重启不会刷新行（为三行 `dianshu` / `dianshu-lib` /
`dianshu-safebox`，旧单行会被替换）。日常代码更新仍是符号链接直改直生效，重启 DSH 即可。

## 4. 分析：探查与 SQL

- 「看看这个文件长什么样」→ `dianshu_data_inspect`
  （格式、行列数、每列类型/空值/去重/示例、前几行预览）
- 「这批订单里金额最高的是哪笔？」→ `dianshu_data_analyze`
  插件把数据文件装进**内存 SQLite**，交给助手一条只读 SQL。
  表名 = 文件名（去扩展名），列名 = 表头；值是文本存储，
  数字比较用 `CAST(col AS REAL)`。
- 「之前下载过什么？」→ `dianshu_workspace(action="list")`
- 「典枢的配置项现在是什么 / 把输出目录改成 …」→ `dianshu_config`（get 看清单，set 修改；value=null 恢复默认，等价设置页卡片）

三个工具都只碰本机文件，不会上传任何数据。

## 5. 常见问题

**Q：绑定成功但 `status` 显示「接口未返回资料」？**
token 过期或网站侧登出。重新走一遍第 1 节即可。

**Q：所有工具都报「未登录」？**
凭据三层里没有任何 token。按第 1 节绑定，或检查 `DIANSHU_TOKEN`
是否注入到了 DSH 宿主进程。（未登录/过期一律按统一语义
抛错，不再返回软提示。）

**Q：能直接调用数据 API 取数 / 下载数据集吗？**
可以。`dianshu_call_api` 走加密通道直接取数；`dianshu_download`
把已购的密封文件下载到本地并解密。详见第 3、4 节。

**Q：token 安全吗？**
它存进 DSH 凭据体系（宿主加密存储位），不进插件配置文件、不进对话
日志，也不会被任何工具原样回显（`status` 只报来源与掩码）。

**Q：内网/测试环境？**
聊天里 `dianshu_config set env=test` 即可——站点、主 API、DOS、KMS、
数据 API、安全柜默认地址一次性切到测试域，热生效不用重启。只切某一项
时才需要单独填 `apiUrl` / `dosUrl` 等字段。测试环境目前没有安全域
（`domainBackendUrl`）与安全柜（`dsboxApiUrl`）地址：留空时相关工具会
明确报「未配置」，**不会**悄悄打回生产。

## 6. 已知边界

- 登录仅支持 token 绑定；微信扫码在 M3（受网站风控评估影响，时间待定）。
- `pageSize` 服务端与插件双侧受限（上限 100），翻页请小步走。
- 数据集市场搜索为**名称模糊匹配**，无语义检索；同义词多试几个效果更好。

## 7. 给开发者

- 仓库内跑测试：`npm test`（Node ≥ 20，无第三方依赖）。`pretest` 会自动
  准备 `node_modules/@deepseek-ai/` 测试替身：`dsh-tools` 用恒等 stub，
  `schemastery` 优先**软链本机 DSH profile 里的真包**（避免「替身什么都能
  调、宿主一装就崩」的 API 误用，如 `z.number().integer()` 这类）。
- 端点行为以线上协议为基准，改动请保持
  `test/format.test.mjs` 的逐字符断言可过。
- 宿主依赖全部走 optional peer：`@deepseek-ai/dsh-tools`、
  `dsh-credentials`、`schemastery` 由 DSH 运行时提供，npm 上装不到
  也不该装（版本陈旧/私有）。
