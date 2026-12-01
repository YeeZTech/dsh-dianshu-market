---
name: dianshu-market
description: |
  典枢数据平台（dianshudata.com）数据市场助手，运行于 DeepSeek Harness。
  当用户提到「典枢」「数据集」「数据市场」「已购订单」「钱包余额」「数据 API」，
  或需要搜索/浏览数据集、核对购买记录、下载解密数据、调用已购 API、
  对已购数据做本地分析（探查/SQL）时使用。覆盖登录、账户、交易、搜索、
  详情、订单、已购 API、API 直连调用、密封文件下载解密、本地数据分析。
version: "0.2.0"
homepage: "https://dianshudata.com"
metadata:
  related_skills: [dianshu-login, dianshu-search]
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
| 我发布的数据集 | `dianshu_search`（scope="mine"） |
| 看某个数据集 | `dianshu_dataset`（datasetId 取自搜索结果） |
| 我买过什么 | `dianshu_orders`（默认全部；downloadableOnly=true 只看可下载） |
| 我买了哪些数据 API / 某 API 怎么调 | `dianshu_apis`（无 apiId 列表；带 apiId 出参数详情） |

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
- 金额、余额按工具输出原样呈现，不要自行换算或四舍五入。
- 翻页时保持 pageSize ≤ 20，避免一次灌爆上下文。
