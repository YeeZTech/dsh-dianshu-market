---
name: dianshu-safe
description: >
  数据安全柜（DSBox）操作手册：账户/流水/账单 API 与买家服务器 dv CLI
  （安全域、实例、白名单、审计、导入导出）。当用户提到「安全柜」「安全域」
  「实例」「dv」「欠费/账单」「白名单」「审计审批」时使用。
  Playbook for the Dianshu safe-box: billing API + dv CLI on the buyer server.
---

# 数据安全柜 / DSBox

三条通路，按问题选工具（工具都注册在「典枢数据安全柜」组件行）：

1. **账户与计费（API）** — `dsbox_account`（余额/欠费/信用/服务状态）、
   `dsbox_records`（流水分页；`payCode` 查单笔）、`dsbox_order`
   （`orderCode` 订单 / `applyCode` 审批文件）、`dsbox_bill`
   （月度账单 PDF，落盘 `<outputDir>/dsbox-bills/`）。
   鉴权 = 典枢主站同一 token：未登录时先在数据市场组件登录。
2. **安全域/实例等（dv CLI）** — `dsbox_dv(action="run", command="dv …")`。
   只读子命令直接跑；**写操作必须先把完整命令展示给用户并传 `confirm=true`**。
3. **通道配置** — `dsbox_config(action="status")` 看就绪状态；
   SSH 密码用 `set_ssh_password` 保存（用户口述后落本机凭据库，绝不回显）。

## dv 命令速查（dv 1.1.5 实测，参数禁止编造，拿不准先 `dv <组> <子命令> -h`）

- 登录两段式：`dsbox_dv(action="login_start")` → 把链接给用户 → 用户粘回
  「授权码」→ `dsbox_dv(action="login_submit", sessionId=…, code=…)`。
- 安全域：`dv domain list|show|create|update|close|delete|archive|add-user|remove-user|encrypt`
  - create 需 `-n 名称(2-32字)` `--payer 创建者|使用者`，可 `--desc` `--users`。
- 实例：`dv instance list|show|start|create|delete|add-whitelist|remove-whitelist|import|resolve|export|monitor`
  - create 需 `-d 域 -n 名`，二选一：`--disk <块设备>`（**会格式化，务必用户确认**）
    或 `--path <已存在目录>`；可 `--expire-date YYYY-MM-DD`（UTC+8，默认 60 天）。
  - `import <实例ID> -f 文件`：`.sealed` 自动用域密钥解密。
  - `resolve` 退出码：0 运行中 / 3 dv 未登录 / 5 实例不存在 / 7 未启动 / 8 路径无效。
- 传输：`dv transfer recv <6位码> [-o 目录] [--import 实例]`（WebRTC P2P，码 1 小时一次性）。
- 审计：`dv audit list|instance|instance-detail|whitelist|whitelist-detail|export|export-detail`；
  审批 `--action approve|reject --reason …`（写操作，需确认）。
- 全局：`--format json` 优先；`--env test|prod`（优先级 --env > DV_ENV > config use > prod）。

## 退出码语义（run 返回首行「退出码 N」）

- 3 = dv 未登录 → 走 login_start/login_submit。
- 7 = 目标实例未启动 → `dv instance start <域>` 后重试。

## 红线

- `--disk` 会清空块设备；任何 delete/close/格式化类命令执行前必须让用户复述确认。
- 远程服务器只读优先；黑名单命令（rm -rf /、mkfs、dd of=/dev/… 等）会被直接拒绝，不要绕。
- 账单/流水金额原样转述，不要自行换算或四舍五入到「大约」。
