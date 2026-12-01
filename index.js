/**
 * dsh-dianshu-market — 典枢数据平台 DSH 插件·包根入口
 * Dianshu platform plugin for DeepSeek Harness — package ROOT entry.
 *
 * v0.9.0 组件化：三个组件行在 cordis.patch.yml 里改用【子路径 name】
 * （dsh-dianshu-market/market、/kb、/safe），组件身份由导入的模块
 * 决定；本根入口仅为兼容 "." 引用而转发到市场组件。
 * Since v0.9.0 the three component rows point at subpath entries
 * (/market, /kb, /safe) — identity is the imported module. This root
 * re-exports the marketplace row for "." compatibility only.
 *
 * 兼容说明：旧 profile（v0.8.x 及更早）的行仍指向本根入口；重装前
 * 三行都会落市场组件、后两行注册撞名被跳过（registerTools 兜底告警，
 * 不会崩激活）。重装后行名刷新，各归各位。
 * Legacy profiles keep rows bound to this root until reinstall: all
 * three rows then load the marketplace, and duplicate registrations
 * are skipped with a warning (never an activation crash). Reinstalling
 * refreshes the rows to their subpath entries.
 */

export { apply, inject, Config } from "./rows/market/index.js";
