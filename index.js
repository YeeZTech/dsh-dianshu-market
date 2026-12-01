/**
 * dsh-dianshu-market — 典枢数据平台 DSH 插件·包根入口（v0.9.7 三行模式）
 * Dianshu platform plugin for DeepSeek Harness — package ROOT entry.
 *
 * 三行分工（宿主规则：客户端加载器 exactPackageSpecifier 只认【裸包名】
 * 行 name，子路径行的客户端会被静默跳过）：
 *   ① 本行 id=dianshu、name=裸包名——典枢数据市场，唯一带界面卡片的组件
 *      （登录卡 + 下载目录配置）；
 *   ② dsh-dianshu-market/kb——知识库（预留占位，无界面）；
 *   ③ dsh-dianshu-market/safe——数据安全柜（纯工具集，无界面，配置走
 *      聊天工具 dianshu_config）。
 * 后两行是宿主侧组件：没有客户端卡片是【设计如此】。
 * Three rows since v0.9.7. Only THIS row (bare package name) can carry
 * client UI (login card + download-folder setting); the kb and safe rows
 * are headless tool sets by design — the host silently skips client
 * loading for subpath-named rows, which is fine for components with no UI.
 *
 * 入口模块是仅有的允许 import 宿主包的文件；lib/* 零宿主依赖。
 * Only entry modules import host packages; lib/* stays host-free.
 */

import { apply, Config, inject } from "./rows/market/index.js";

/** 市场行所需宿主缝 / host seams the marketplace row requires. */
export { inject, Config, apply };
