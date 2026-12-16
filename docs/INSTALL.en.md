# Installation guide

---

## Option 1: Paste the package name on the Plugins page

1. Click **Plugins** in the left sidebar of DeepSeek Harness.
2. Click the **＋** button at the top right of the Plugins page.
3. In the input box, enter any one of these:

```
dsh-dianshu-market@0.11.1
```

```
git+https://gitee.com/YeeZTech/dsh-dianshu-market.git
```

```
github:YeeZTech/dsh-dianshu-market
```

4. Press Enter and wait for the installation to finish.
5. When it is done, quit DeepSeek Harness and open it again.

---

## Option 2: Ask the AI

Open the DeepSeek Harness chat window and send this line to the AI:

```text
帮我安装 dsh-dianshu-market 插件
```

DSH will install it for you.

---

## Option 3: Install from the dsh-market plugin market

1. Install the dsh-market (plugin market) plugin first.
2. In dsh-market, search for **dsh-dianshu-market**.
3. Open the "Dianshu data marketplace" entry and click install.

You can also run this in a terminal:

```
dsh plugin --profile desktop add dsh-dianshu-market@0.11.1 --registry https://registry.npmmirror.com
```

When it is done, quit DeepSeek Harness and open it again.

---

## Option 4: Install from a code repository

Run any one of these commands in a terminal:

**Gitee repository (recommended in mainland China)**

```
dsh plugin --profile desktop add "git+https://gitee.com/YeeZTech/dsh-dianshu-market.git"
```

**Gitee packaged release (no git clone needed)**

```
dsh plugin --profile desktop add "https://gitee.com/YeeZTech/dsh-dianshu-market/repository/archive/v0.11.1.tar.gz#1b1cc3990a209b815e75cff4d3fefc3e39df46eac1bf24f9e171db5ba7761ee39d0538034eebf30bc82f360ed55467cd315242970e5b14542f515d406e03bfab"
```

**GitHub repository**

```
dsh plugin --profile desktop add "github:YeeZTech/dsh-dianshu-market"
```

When it is done, quit DeepSeek Harness and open it again.

---

## After installation

1. Open DeepSeek Harness and click **Plugins** in the left sidebar.
2. You should see three rows — Dianshu data marketplace / Dianshu
   safebox / Dianshu knowledge base — with their switches turned on.
3. On the Dianshu data marketplace card, click **Browser sign-in** and
   log in to your Dianshu account in the window that opens.
4. Back in the chat, ask "What is my Dianshu account balance?" — if it
   returns an amount, installation and sign-in both worked.

---

## Troubleshooting

| Symptom | What to do |
| --- | --- |
| `ERR_PNPM_TARBALL_EXTRACT` | A Gitee repo address needs the `git+` prefix |
| Hangs for two-plus minutes, then fails | The command used a GitHub address; switch to the Gitee form in Option 4 |
| `dsh: command not found` | Install from the Plugins page instead (Option 1) |
| No Dianshu rows on the Plugins page after install | Quit DeepSeek Harness and open it again |
| The Plugins page shows the install failed | Send the error to the AI and ask it to take a look |
| Old behaviour after upgrading | Uninstall, then reinstall |
| `~/.npm` permission error | Append `--cache /tmp/npm-cache` to the command |
