---
name: dianshu-kb
description: |
  典枢知识库（knowhere / test-lib.dianshudata.com）词元检索助手，运行于 DeepSeek Harness。
  当用户提到「知识库」「词元」「原子词元」「检索计费」「命中计费」「test-lib」，
  或需要在某个知识库里做问答式检索、查看库列表/文档列表/用量与计费流水时使用。
  覆盖登录（全自动或 token 绑定）、库浏览、检索（命中才计费）、文档/切片浏览、
  用量统计、MCP 接入配置生成。
version: "0.1.0"
homepage: "https://test-lib.dianshudata.com"
metadata:
  related_skills: [dianshu-market, dianshu-login]
---

# 典枢知识库检索 / Dianshu KB Retrieval

知识库把非结构化文档切成「原子词元」，Agent 直接检索、**命中才计费**。
The KB slices documents into atomic tokens; agents retrieve them and only
billed hits count.

## 与主站的关系 / Relation to the marketplace

- 独立凭据：知识库登录态与 dianshudata.com 主站 token 是两套，互不影响。
  Separate credential from the main-site token.
- 独立组件：设置里 `dianshu-lib` 行可单独禁用，不影响数据市场工具。
  Separate component row; disabling it keeps marketplace tools intact.

## 使用套路 / Playbook

1. 没登录先 `dianshu_lib_login(action="browser")`；备用 bind 粘贴
   该站 localStorage 的 `knowhere_session_token`。
   Prefer automated browser login; bind is the manual fallback.
2. 不知道库名先 `dianshu_lib_namespaces(scope="public")` 或 `mine`。
   Find namespaces before searching — never guess one.
3. 检索 `dianshu_lib_search(query=..., namespace=..., topK=5)`：
   回答时引用命中的「文档 #词元ID」，计费以命中词元为准。
   Cite `doc #chunk` from results; billing follows hit tokens.
4. 成本敏感时用 `dianshu_lib_usage(namespace=...)` 看统计与流水。
   Check usage/billing history when cost matters.
5. 用户想把库接进别的 Agent：`dianshu_lib_mcp_config(namespace=...)`
   生成 mcpServers JSON 与 curl 示例——提醒地址自带凭据，勿外传。
   The minted MCP URL embeds credentials; warn against sharing.

## 注意 / Cautions

- 上游是测试环境，响应结构未官方承诺；工具对未知字段做防御式降级，
  看到精简 JSON 回显属正常，不要当成错误。
  Test environment: unknown shapes degrade to compact JSON echoes — that
  is by design, not an error.
- 检索会真实计费（命中词元数 × 单价），大 topK 前先想清楚。
  Each hit costs money; keep topK modest unless needed.
