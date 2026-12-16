# 安装手册

---

## 方法一：在插件页粘贴包名安装

1. 点击 DeepSeek Harness 左侧的「插件」。
2. 点击「插件」页面右上角的「＋」。
3. 在输入框里填写下面任意一项：

```
dsh-dianshu-market@0.11.1
```

```
git+https://gitee.com/YeeZTech/dsh-dianshu-market.git
```

```
github:YeeZTech/dsh-dianshu-market
```

4. 按回车，等待安装完成。
5. 安装完成后，退出 DeepSeek Harness，再重新打开。

---

## 方法二：跟 AI 说一句话

打开 DeepSeek Harness 的对话框，把下面这句发给 AI：

```text
帮我安装 dsh-dianshu-market 插件，用这个地址：
git+https://gitee.com/YeeZTech/dsh-dianshu-market.git
```

DSH 会自己帮你装好。

---

## 方法三：在 dsh-market 插件市场里安装

1. 先安装 dsh-market（插件市场）插件。
2. 在 dsh-market 插件市场里搜索 **dsh-dianshu-market**。
3. 找到「典枢数据平台」，点安装。

也可以在 dsh-market 的终端里执行：

```
dsh plugin --profile desktop add dsh-dianshu-market@0.11.1 --registry https://registry.npmmirror.com
```

安装完成后，退出 DeepSeek Harness，再重新打开。

---

## 方法四：从代码仓库下载安装

在终端里执行下面任意一条命令：

**Gitee 仓库（国内推荐）**

```
dsh plugin --profile desktop add "git+https://gitee.com/YeeZTech/dsh-dianshu-market.git"
```

**GitHub 仓库**

```
dsh plugin --profile desktop add "github:YeeZTech/dsh-dianshu-market"
```

安装完成后，退出 DeepSeek Harness，再重新打开。

---

## 安装完成后要做什么

1. 打开 DeepSeek Harness，点击左侧的「插件」。
2. 在「插件」页面里能看到「典枢数据市场 / 典枢数据安全柜 / 典枢知识库」三行，并且开关处于打开状态，说明安装成功。
3. 点击「典枢数据平台」卡片上的「浏览器登录」，在弹出的窗口里登录你的典枢账户。
4. 回到对话框，输入「我的典枢账户余额是多少」，能返回金额，说明安装和登录都已完成。

---

## 装不上时怎么办

| 现象 | 怎么处理 |
| --- | --- |
| 报 `ERR_PNPM_TARBALL_EXTRACT` | Gitee 仓库地址前面要补上 `git+` |
| 卡住两分多钟后失败 | 命令里用了 GitHub 地址，请换成方法二或方法四里的 Gitee 地址 |
| 终端提示 `dsh: command not found` | 改用在插件页安装（方法一） |
| 安装完成后，「插件」页面里没有典枢 | 退出 DeepSeek Harness，再重新打开 |
| 插件页面显示安装失败 | 把报错信息发给 AI，请它帮你看 |
| 升级后还是旧功能 | 先卸载，再重新安装 |
| 报 `~/.npm` 权限错误 | 在命令末尾加 `--cache /tmp/npm-cache` |
