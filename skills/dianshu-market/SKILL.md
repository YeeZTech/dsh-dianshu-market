---
name: dianshu-market
description: |
  典枢数据平台（dianshudata.com）数据市场助手，运行于 DeepSeek Harness。
  当用户提到「典枢」「数据集」「数据市场」「已购订单」「钱包余额」「数据 API」，
  或需要搜索/浏览数据集、核对购买记录、下载解密数据、调用已购 API、
  对已购数据做本地分析（探查/SQL）时使用。覆盖登录、账户、交易、搜索、
  详情、订单、已购 API、API 直连调用、密封文件下载解密、本地数据分析。
version: "0.3.0"
homepage: "https://dianshudata.com"
metadata:
  related_skills: [dianshu-login, dianshu-search, dianshu-dataset-article]
---

# 典枢数据市场使用指南（DSH 插件版）

本技能配合 dsh-dianshu-market 插件使用，工具均为 `dianshu_*` 前缀。

## 1. 会话开始：确认登录态

先调用 `dianshu_login`（action="status"）：
- 返回「已登录」→ 直接使用其余工具。
- 返回「未登录」→ 走 §2 绑定流程。
- 返回「登录已过期」→ 同样走 §2 重新绑定。

## 2. 绑定 token（M0 唯一登录方式）

引导用户（话术要短）：
1. 在浏览器登录 https://dianshudata.com；
2. 打开开发者工具 → 应用/Application → Local Storage；
3. 找到键 `token`，复制其值；
4. 把值交给你，调用 `dianshu_login`（action="bind", token="..."）。

注意：
- token 只在绑定时传输一次，存入 DSH 凭据库；不要再复述给用户。
- 绑定会自动验证（调 getUserInfo），失败即回滚，不会留坏凭据。
- 微信扫码登录在后续版本提供；用户若问，如实说明当前只支持 token 绑定。

## 3. 常用任务 → 工具映射

| 用户意图 | 调用 |
| --- | --- |
| 我是谁/余额 | `dianshu_account`（无参） |
| 最近消费/交易记录 | `dianshu_transactions`（pageNo/pageSize 可选） |
| 找某类数据集 | `dianshu_search`（scope="market", keyword="..."） |
| 随便逛逛/有什么推荐 | `dianshu_search`（scope="recommend"，无需登录） |
| 我发布的数据集 | `dianshu_search`（scope="mine"，结果带上下架状态，可加 status=1/2/3/4 筛） |
| 上架 / 下架 | `dianshu_dataset_listing`（datasetId + action=offline/online） |
| 看某个数据集 | `dianshu_dataset`（datasetId 取自搜索结果） |
| 我买过什么 | `dianshu_orders`（默认全部；downloadableOnly=true 只看可下载） |
| 我买了哪些数据 API / 某 API 怎么调 | `dianshu_apis`（无 apiId 列表；带 apiId 出参数详情） |
| 我要把自己的数据发布到典枢 | `dianshu_publish_data` 出草案 → 用户确认 → `dianshu_publish_confirm`（见 §5） |

## 4. 行为约定

- 搜索结果里的 URL（📋 行）要原样带给用户，方便跳转详情页。
- 用户想「直接调用 API 取数」→ `dianshu_call_api`（apiId/uniqueApiId 二选一，
  参数经 `dianshu_apis(apiId=…)` 查规格；加密握手全自动）
- 用户想「下载数据集」→ `dianshu_download`（taskCode 来自 `dianshu_orders`；
  落盘明文，需要时自动走链上授权，可能耗时数分钟——提前告知用户）
- 用户想「分析/看看数据」→ 先 `dianshu_data_inspect` 摸清结构，
  再 `dianshu_data_analyze` 写只读 SQL（值都是 TEXT，数字用 CAST(col AS REAL)；
  表名=文件名去扩展名）；「之前下过什么」用 `dianshu_workspace(action="list")`
  （依赖加密通道/解密管线），如实说明并可用 `dianshu_apis` 先把参数讲清楚。
- 用户想「发布数据 / 挂到市场卖」→ **先** `dianshu_publish_data` 出草案
  （source=文件或目录绝对路径，name=数据集名，price=元，cover 必给）。
  把草案完整讲给用户听，等用户明确说「发」，再 `dianshu_publish_confirm`
  （draftId + 草案里的 6 位确认码）。**永远不要自己替用户确认。**
  要登录态 + 已初始化钱包；服务端要求至少一张封面。上链需等确认，可能几分钟。
- 用户想「下架 / 重新上架」→ `dianshu_dataset_listing`（datasetId + action）。下架**立即生效**、
  市场马上不可见，属于停止售卖，不是删除：用户没明确说下架就不要做。上架只是提交审核，
  状态变「待审核」，通过后才恢复上架，别向用户承诺「已重新上架」。查看状态用
  `dianshu_search(scope="mine")`（可带 status 过滤）。
- 金额、余额按工具输出原样呈现，不要自行换算或四舍五入。
- 翻页时保持 pageSize ≤ 20，避免一次灌爆上下文。

## 5. 发布数据要点

需要写数据集描述文章（SEO 标题、字段表、分布统计、优势、样例、应用场景）时，
先按 `dianshu-dataset-article` 技能生成 `.md` 文章，再把正文交给发布草案的
`description`（descFormat="markdown"），标题作 `name`。

发布是**两段式，不可跳过、不可关闭**：

1. `dianshu_publish_data(...)` → 只出草案（只读体检，不加密不上传不建集不上链），
   返回中带 `draftId` 与 6 位 `confirmCode`。
2. 把草案逐项讲给用户：名称、价格、说明、标签、封面、文件数与大小、封装后大小、
   交付方式（公开/安全可控）、审计模式、评估算法、分佣。
3. 用户**明确同意**后，才调 `dianshu_publish_confirm(draftId, confirmCode)`；
   确认码原样抄，别自己造。

调用前确认三件事：

1. **登录态有效**：`dianshu_login(action="status")`。
2. **钱包已初始化**：发布要用用户私钥做加密封装与审计参数。
3. **封面**：站点要求至少一张，`cover`（本地图片路径会自动上传）或 `covers` 数组。

参数建议：
- `source` 给**绝对路径**；目录会被打成 zip 再封装。
- `price` 是元，最低 0.1；链上按 1e-6 元换算，插件已处理。
- 「安全可控交付」加 `controllable: true`（或 `securityLevel: "SL_SECURED"`）：
  会自动查/建安全域并绑定，需要 `domainBackendUrl` / `dsboxManagerUrl` / `kmsUrl`。
- 商家自有服务器审计：`auditType: 1` + `serverUrl` + `serverPublicKey`。
- `algorithmId` 不传就用 `pattern`（默认 `download`）下第一个评估算法。

结果怎么讲给用户：
- 先报 `datasetId` / `datasetCode` 和页面链接；
- 上链要等确认，**别承诺秒完成**；超时的话数据集其实已经建好，让用户去网站看状态；
- `.sealed` 与 `.meta.json` 是中间产物，发布完插件会删，不用找。
- 草案 30 分钟过期、只能确认一次；提示「源数据改过要重新出草案」。

