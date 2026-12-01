---
name: dianshu-usage
description: >
  安全可控的数据使用：在买家指定 Linux 服务器上用官方 dianshu CLI 取用已购
  数据产品（登录、已购列表、下载），以及把 SL_SECURED 数据导入安全域实例的
  衔接流程。用户提到「服务器取数」「dianshu 命令」「密文交付」「.sealed」
  「导入安全域」时使用。
  Secure data usage: official dianshu CLI on the buyer server.
---

# 安全可控的数据使用 / Secure Usage

工具：`dianshu_secure_usage`（注册在「典枢数据市场」组件行）。服务器地址
每次调用由会话传入（host 参数，如 203.0.113.10，支持多台）。命令最终
**以 root 运行**：默认 root 直连；服务器不支持 root 登录时传 user 参数
（如 ubuntu，或 host 写成 ubuntu@IP），插件自动 sudo 提权（免密或密码
均支持）。SSH 密码按主机经 `dsbox_config`（安全柜行）落库，或环境变量
DIANSHU_SSH_PASSWORD 兜底。业务动作前自动
校验 CLI 登录态：过期或账户与主站不一致会先发起重新登录并回授权链接。

## 标准流程

1. `action="status"` 体检：dianshu/dv 是否安装、是否已登录。
2. 未安装 → `action="install"`（apt 写源 + 装 `dianshu-cmd-cli`；
   软件源 `deb [trusted=yes] https://repo.yeez.tech stable main`；
   **dianshu 包目前仅 amd64**，arm64 机器装了 dv 也装不了 dianshu，如实告知）。
3. 未登录 → `action="login_start"` 把浏览器链接原样发给用户；用户在
   典枢网页完成登录后页面显示「授权码」→ 用户粘回 →
   `action="login_submit", sessionId=…, code=…`。
4. `action="orders"` 看已购（含数据安全级别标注）。
5. `action="download", dataset="…"` 取数。

## 交付语义（实测，务必如实转述）

- **SL_PERMISSIVE**：落地 `<名>.<pattern>.enc` 密文——CLI 只搬运不解密，
  解密/使用仍走典枢网页端流程。
- **SL_SECURED**：落地 `.sealed`——必须导入安全域实例才能用：
  `dianshu_secure_usage(action="run", command="dv instance import <实例ID> -f <文件>")`
  或切到「数据安全柜」组件用 `dsbox_dv`（域/实例管理见 dianshu-safe 技能）。
- 下载依赖 dv 时退出码 3 = dv 未登录；7 = 目标实例未启动。

## run 透传规则

- 只接受 `dianshu` / `dv` 开头的命令；拼参前先 `-h` 或查本技能，**禁止编造参数**。
- 输出首行是退出码；3/7 的处置见上。
- `--format json` 优先（dianshu my-orders 支持）。

## 红线

- 全程远端执行，绝不在本机安装/运行买家侧组件。
- 危险命令由 ssh-exec 黑名单兜底（rm -rf /、mkfs、dd of=/dev/… 等），被拒时
  如实告诉用户被安全策略拦截，不要尝试绕过写法。
- 金额、订单号、文件路径原样转述。
