---
name: dianshu-login
description: |
  典枢登录细节：token 绑定的获取路径、验证语义、排错。
  当用户不知道去哪拿 token、绑定失败、或想切换账号时使用。
---

# 登录与凭据管理

## 优先路径：浏览器跳转登录

用户说「登录典枢」时先调 `dianshu_login(action="browser")`：自动开浏览器走
站点协助页回环授权，token 不经过聊天。返回软文案时按含义处理：

- 「协助页还没上线」→ 转下面的手动路径向用户要 token；
- 「打开浏览器失败」→ 让用户手动访问 dianshudata.com 登录后走 bind；
- 「超时或已取消」→ 问用户是否重试一次，再退手动。

## token 获取路径（发给用户的样子）

> 浏览器打开并登录 https://dianshudata.com → F12 开发者工具 →
> 应用(Application) → Local Storage → https://dianshudata.com →
> 键名 `token` 的值，整串复制。

Safari 需在 设置→高级 里先启用开发菜单。找不到 Local Storage 时，
也可在 网络/Network 面板任选一个 api.dianshudata.com 请求，
复制请求头 `token:` 后面的值——两处等价。

## 绑定语义

`dianshu_login`（action="bind"，browser 路径同样走它收尾）三步：存储 → 调 getUserInfo 验证 → 失败回滚。
- 成功返回带昵称，说明凭据可用；
- 失败返回原因：常见是 token 复制不完整（JWT 很长，别截断）、
  或网站会话已登出（让用户重新登录网站再取）。

## 状态与退出

- `status`：只读探测，报告凭据来源（record=插件内绑定 / reference=宿主引用 / env=环境变量）。
- `logout`：删除本地凭据（记录+引用两层都清），不影响网站账号。

## 排错清单

| 现象 | 处理 |
| --- | --- |
| 401/403 过期提示 | 让用户去网站重新登录拿新 token |
| 「凭据存在但接口未返回资料」 | 多为 token 过期，重新绑定 |
| 宿主无凭据存储（开发态） | 设环境变量 DIANSHU_TOKEN 亦可被读到 |
