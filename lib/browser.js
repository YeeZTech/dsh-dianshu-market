/**
 * dsh-dianshu-market — 浏览器侧 bundle（客户端插件）
 * Browser-side client bundle for the plugin sign-in card.
 *
 * 形态说明：DSH 的客户端插件不是 ESM import，而是宿主模块加载器的
 * 注册调用 `window.__ModuleLoader__.load({ id, factory(require) })`
 * ——先例 dsh-free-search/lib/client.js（4480 行实测结构）。宿主在
 * 插件详情页渲染前加载本文件，factory 返回 { apply, inject }。
 * Form: DSH client bundles register via window.__ModuleLoader__.load
 * (precedent: dsh-free-search/lib/client.js). The host calls apply(ctx)
 * with a browser-side context; `require` resolves host-provided modules
 * (react, react/jsx-runtime, ...).
 *
 * 本文件【只在浏览器里跑】，node --test 通过替身 window 只验证结构
 * （见 test/browser.test.mjs），不渲染真实 DOM。
 * Browser-only; tests load it against a stub loader without rendering.
 *
 * 挂载点（slot）：
 *  - plugins.bundle.config：插件详情页（描述与组件列表之间），key=包名
 *  - plugins.row.config   ：旧版行配置入口，key=包名#patch 行 id
 * 两个都注册（free-search #101 的双保险策略）。
 * Seats: bundle detail page + legacy row config, both claimed.
 */
/**
 * 单 id 注册（v0.9.6）：宿主 dsh-client-modules 的 exactPackageSpecifier
 * 只认裸包名——v0.9.0~0.9.5 的多 id/子路径行名方案里，行 name 带斜杠
 * 的行在客户端解析阶段就被【静默跳过】（返回 void 0，不报错），
 * 根 id 那份客户端脚本因不再有 id=dianshu 的行引用包根而无人加载。
 * 现在唯一一行 name=包名，宿主按 `<包名>/client` 取脚本 → 命中本文件
 * 登记的包根 id，配对成功。
 * Single id since v0.9.6: the host only accepts bare package names as row
 * specifiers, so the multi-id/subpath scheme never loaded this bundle.
 * One row, one id — the package name — and the pairing succeeds.
 */
const factory = (require) => {
    var module = { exports: {} };
    var exports = module.exports;

    // 加载信标：只要本文件被渲染端成功 import，就落一条 localStorage。
    // 用于远程诊断「客户端包到底有没有被宿主加载」——宿主吞掉加载失败时
    // 界面无任何痕迹，信标是唯一证据。写失败（隐私模式等）静默忽略。
    // Load beacon: proves the renderer imported this bundle at all. Host
    // swallows client load failures silently, so localStorage is the only
    // observable evidence. Never throws.
    try {
      window.localStorage.setItem("dianshu-client-boot", JSON.stringify({ v: "0.9.8", t: Date.now() }));
    } catch {}

    const react = require("react");
    const jsxRuntime = require("react/jsx-runtime");
    // 真 React 的 jsx(type, props, key) 会丢弃多余的位置参数——本文件按
    // createElement 习惯传了可变 children，这里显式收拢进 props.children。
    // Real jsx() ignores variadic children args (3rd param is `key`); this
    // file calls h() createElement-style, so fold extras into props.children.
    const h = (type, props, ...children) =>
      children.length === 0
        ? jsxRuntime.jsx(type, props)
        : jsxRuntime.jsx(type, { ...props, children: children.length === 1 ? children[0] : children });

    // ── bridge 地址解析（对齐 free-search：按页面 base 拼，兼容子路径部署）──
    // Two bridges: main-site market login + knowledge-base login.
    const BRIDGE_PATH_MARKET = "api/dianshu-bridge";
    const BRIDGE_PATH_LIB = "api/dianshu-lib-bridge";
    const bridgeUrl = (base, endpoint) => {
      try {
        return new URL(`${base}/${endpoint}`, document.baseURI).toString();
      } catch {
        return `/${base}/${endpoint}`;
      }
    };

    /**
     * POST 调桥 / call the bridge with POST + JSON.
     * @param {string} base 桥前缀 / bridge base path
     * @param {"status"|"bind"|"logout"|"browser-login"} endpoint
     * @param {object} [body]
     * @returns {Promise<{ok:boolean,value?:any,code?:string,message?:string}>}
     */
    async function call(base, endpoint, body) {
      const res = await fetch(bridgeUrl(base, endpoint), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body ?? {}),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return res.json();
    }

    // ── 界面文案（zh/en 两份；按浏览器语言选择）──────────────────
    // UI strings; language picked from navigator.
    const I18N = {
      zh: {
        title: "典枢登录",
        notLoggedIn: "未登录",
        loading: "检查登录状态…",
        loggedIn: (n) => `已登录：${n}`,
        tokenChip: "已保存的 token（脱敏回显）",
        stale: "token 已失效，请重新登录",
        browserBtn: "浏览器登录（推荐）",
        browserRunning: "等待浏览器登录完成…",
        browserCancel: "取消",
        okBrowser: "登录成功",
        errBrowserFail: "浏览器登录失败",
        advanced: "备用：手动粘贴 token",
        tokenPh: "粘贴网站 token（备用方式）",
        bind: "绑定",
        binding: "绑定中…",
        logout: "退出登录",
        loggingOut: "退出中…",
        openSite: "打开典枢网站 ↗",
        hint: "点「浏览器登录」会打开典枢网站窗口，正常登录即可，插件自动取回凭证。token 只保存在 DSH 凭据库，不进对话日志。",
        errNetwork: "无法连接本地插件服务（稍后重试）",
        okBind: "绑定成功",
        libTitle: "知识库登录",
        libHint: "点「浏览器登录」会打开知识库（test-lib）窗口，正常登录后插件自动取回会话 token。它与典枢主站是两套独立凭据。",
        libTokenPh: "粘贴 knowhere_session_token（备用方式）",
        openLib: "打开知识库 ↗",
        cfgTitleAll: "下载目录",
        cfgHint: "解密后的数据文件保存在这里的 downloads 子目录；改动立即生效，无需重启。",
        cfgEdit: "修改",
        cfgSave: "保存",
        cfgSaving: "保存中…",
        cfgCancel: "取消",
        cfgReset: "恢复默认",
        cfgDefault: "默认",
        cfgBadNumber: "请输入有效数字",
        cfgMissing: "未找到该组件的配置行（服务端行未激活？）",
        cfgPathHint: "留空并保存即恢复默认（~ 会展开为主目录）。",
        loginLabel: "登录",
      },
      en: {
        title: "Dianshu sign-in",
        notLoggedIn: "Signed out",
        loading: "Checking sign-in state…",
        loggedIn: (n) => `Signed in: ${n}`,
        tokenChip: "stored token (masked preview)",
        stale: "Token expired — sign in again",
        browserBtn: "Sign in with browser (recommended)",
        browserRunning: "Waiting for browser sign-in…",
        browserCancel: "Cancel",
        okBrowser: "Signed in",
        errBrowserFail: "Browser sign-in failed",
        advanced: "Fallback: paste token manually",
        tokenPh: "Paste the site token (fallback)",
        bind: "Bind",
        binding: "Binding…",
        logout: "Sign out",
        loggingOut: "Signing out…",
        openSite: "Open Dianshu ↗",
        hint: "“Sign in with browser” opens a Dianshu window; sign in normally and the plugin picks the credential up automatically. It is stored only in the DSH credential store, never in chat logs.",
        errNetwork: "Cannot reach the local plugin service (retry later)",
        okBind: "Bound",
        libTitle: "Knowledge base sign-in",
        libHint: "\u201cSign in with browser\u201d opens the knowledge-base (test-lib) window; the session token is picked up automatically. It is a separate credential from the main site.",
        libTokenPh: "Paste knowhere_session_token (fallback)",
        openLib: "Open knowledge base ↗",
        cfgTitleAll: "Download folder",
        cfgHint: "Decrypted data files land in its downloads/ subfolder; changes apply immediately, no restart.",
        cfgEdit: "Edit",
        cfgSave: "Save",
        cfgSaving: "Saving…",
        cfgCancel: "Cancel",
        cfgReset: "Reset",
        cfgDefault: "default",
        cfgBadNumber: "Please enter a valid number",
        cfgMissing: "No config row found on the server (row inactive?)",
        cfgPathHint: "Save an empty value to restore the default (~ expands to your home dir).",
        loginLabel: "Sign-in",
      },
    };
    const uiLang = () => ((navigator.language || "en").toLowerCase().startsWith("zh") ? "zh" : "en");
    const t = () => I18N[uiLang()];

    // ── 一次性注入卡片样式（scoped：全部挂在 .ds-card 下）───────
    // One-time style injection, everything scoped under .ds-card.
    let styleInjected = false;
    function injectStyle() {
      if (styleInjected || typeof document === "undefined") return;
      styleInjected = true;
      const css = [
        ".ds-card{border:1px solid rgba(128,138,158,.3);border-radius:14px;padding:16px 18px;margin:12px 0;display:flex;flex-direction:column;gap:12px;background:linear-gradient(180deg,rgba(128,138,158,.08),rgba(128,138,158,.04));box-shadow:0 1px 4px rgba(0,0,0,.08)}",
        ".ds-head{display:flex;align-items:center;gap:10px;flex-wrap:wrap}",
        ".ds-title{font-weight:650;font-size:14px;letter-spacing:.02em}",
        ".ds-badge{font-size:12px;padding:2px 10px;border-radius:999px;border:1px solid rgba(128,138,158,.4);opacity:.9;display:inline-flex;align-items:center;gap:6px}",
        ".ds-badge::before{content:\"\";width:7px;height:7px;border-radius:50%;background:rgba(148,158,178,.65)}",
        ".ds-badge-ok{color:#2f9e6e;border-color:rgba(47,158,110,.45);background:rgba(47,158,110,.08)}",
        ".ds-badge-ok::before{background:#2f9e6e}",
        ".ds-badge-warn{color:#d97706;border-color:rgba(217,119,6,.45);background:rgba(217,119,6,.08)}",
        ".ds-badge-warn::before{background:#d97706}",
        ".ds-tokenchip{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:11.5px;color:rgba(128,138,158,.95);background:rgba(128,138,158,.1);border:1px solid rgba(128,138,158,.28);border-radius:6px;padding:2px 8px}",
        ".ds-label{font-size:11px;font-weight:600;letter-spacing:.1em;color:rgba(148,158,178,.9);margin-bottom:-6px}",
        ".ds-sep{height:1px;background:rgba(128,138,158,.2);margin:2px 0}",
        ".ds-row{display:flex;gap:8px;flex-wrap:wrap;align-items:center}",
        ".ds-input{flex:1;min-width:220px;padding:7px 11px;border-radius:8px;border:1px solid rgba(128,138,158,.45);background:rgba(20,26,38,.18);color:inherit;font:inherit;outline:none;transition:border-color .15s,box-shadow .15s}",
        ".ds-input:focus{border-color:rgba(66,133,244,.7);box-shadow:0 0 0 3px rgba(66,133,244,.18)}",
        ".ds-btn{padding:7px 14px;border-radius:8px;border:1px solid rgba(128,138,158,.45);background:rgba(128,138,158,.12);color:inherit;cursor:pointer;font:inherit;font-weight:550;transition:background .15s,transform .05s}",
        ".ds-btn:hover:not(:disabled){background:rgba(128,138,158,.22)}",
        ".ds-btn:active:not(:disabled){transform:translateY(1px)}",
        ".ds-btn-primary{background:#2f6fed;border-color:#2f6fed;color:#fff;box-shadow:0 1px 5px rgba(47,111,237,.35)}",
        ".ds-btn-primary:hover:not(:disabled){background:#3d7bff;border-color:#3d7bff}",
        ".ds-btn:disabled{opacity:.55;cursor:default}",
        ".ds-msg{font-size:12.5px;opacity:.9;min-height:16px;padding:4px 8px;border-radius:8px;background:rgba(47,158,110,.08)}",
        ".ds-err{color:#d33;background:rgba(221,51,51,.08)}",
        ".ds-hint{font-size:12px;opacity:.7;line-height:1.55}",
        ".ds-link{font-size:12.5px;color:#2f6fed;text-decoration:none}",
        ".ds-link:hover{text-decoration:underline}",
        ".ds-summary{font-size:13px;opacity:.85}",
        ".ds-page{display:flex;flex-direction:column;gap:4px}",
        ".ds-fields{display:flex;flex-direction:column;gap:10px}",
        ".ds-field{display:flex;flex-direction:column;gap:6px;padding:8px 0;border-top:1px solid rgba(128,138,158,.18)}",
        ".ds-field-head{display:flex;gap:10px;align-items:baseline;flex-wrap:wrap}",
        ".ds-field-label{font-size:13px;font-weight:550}",
        ".ds-field-value{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12.5px;opacity:.8;word-break:break-all}",
        ".ds-path{display:flex;align-items:center;gap:8px;padding:7px 10px;border-radius:8px;background:rgba(20,26,38,.16);border:1px solid rgba(128,138,158,.22);min-width:0;max-width:100%}",
        ".ds-path-val{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12.5px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;color:inherit}",
        ".ds-path-tag{font-size:10.5px;padding:1px 8px;border-radius:999px;background:rgba(128,138,158,.18);opacity:.85;flex:none}",
        ".ds-input-sm{flex:0 1 340px;min-width:160px;padding:5px 9px;font-size:13px}",
      ].join("\n");
      const tag = document.createElement("style");
      tag.textContent = css;
      document.head.appendChild(tag);
    }

    /**
     * 登录卡片组件工厂：主站与知识库共用骨架，只差桥前缀/文案/链接。
     * Card factory: market & KB share one skeleton (bridge base, copy, link).
     * @param {{base:string, titleKey:"title"|"libTitle", hintKey:"hint"|"libHint",
     *          tokenPhKey:"tokenPh"|"libTokenPh", linkKey:"openSite"|"openLib",
     *          href:string}} cfg
     */
    function makeLoginCard(cfg) {
    /**
     * 登录卡片主组件。
     * The sign-in card.
     * @param {{page?:boolean}} props page=详情页整页模式（默认展开）
     */
    return function LoginCard(props) {
      injectStyle();
      const tr = t();
      const title = tr[cfg.titleKey];
      const hint = tr[cfg.hintKey];
      const tokenPh = tr[cfg.tokenPhKey];
      const linkText = tr[cfg.linkKey];
      // state: {kind:"loading"|"out"|"in"|"stale"|"error", nickname?, mask?, message?}
      // mask：已保存 token 的脱敏回显（前4…后4），服务端 tokens.mask 生成。
      const [state, setState] = react.useState({ kind: "loading" });
      const [token, setToken] = react.useState("");
      const [busy, setBusy] = react.useState(false);
      const [msg, setMsg] = react.useState("");
      // 浏览器登录流程态：idle | running（后台单例，见 web-api）。
      // Browser-login flow state; the singleton flow lives server-side.
      const [flow, setFlow] = react.useState("idle");
      const alive = react.useRef(true);
      const pollRef = react.useRef(null);

      /** 拉一次登录态进 state / pull current sign-in state into the card. */
      const refresh = async () => {
        try {
          const r = await call(cfg.base, "status");
          if (!alive.current) return;
          if (!r?.ok) return setState({ kind: "error", message: tr.errNetwork });
          const v = r.value;
          if (!v?.configured) return setState({ kind: "out" });
          if (v.stale) return setState({ kind: "stale", mask: v.tokenMask || "" });
          return setState({
            kind: "in",
            nickname: v.nickname || v.userNo || "?",
            mask: v.tokenMask || "",
          });
        } catch {
          if (alive.current) setState({ kind: "error", message: tr.errNetwork });
        }
      };

      react.useEffect(() => {
        alive.current = true;
        refresh();
        return () => {
          alive.current = false;
          if (pollRef.current) clearInterval(pollRef.current);
        };
      }, []);

      /** 启动/轮询全自动浏览器登录 / start + poll the automated flow. */
      const startBrowserLogin = async () => {
        if (flow === "running" || busy) return;
        setMsg("");
        try {
          const r = await call(cfg.base, "browser-login", { action: "start" });
          if (!r?.ok) {
            setMsg(r?.message || tr.errBrowserFail);
            return;
          }
          setFlow("running");
          if (pollRef.current) clearInterval(pollRef.current);
          pollRef.current = setInterval(async () => {
            let s;
            try {
              s = await call(cfg.base, "browser-login", { action: "status" });
            } catch {
              s = { state: "failed", message: tr.errNetwork };
            }
            if (!alive.current) return;
            if (s?.state === "running") return; // 还在等用户 / still waiting on the user
            if (pollRef.current) { clearInterval(pollRef.current); pollRef.current = null; }
            setFlow("idle");
            if (s?.state === "done") {
              setMsg(tr.okBrowser);
              await refresh();
            } else if (s?.state === "failed") {
              setMsg(s.message || tr.errBrowserFail);
            }
          }, 1500);
        } catch {
          setMsg(tr.errNetwork);
        }
      };

      /** 取消后台流程（关不掉已开窗口，但插件停止等待）/ cancel the flow. */
      const cancelBrowserLogin = async () => {
        try {
          await call(cfg.base, "browser-login", { action: "cancel" });
        } catch {
          /* best effort */
        }
        if (pollRef.current) { clearInterval(pollRef.current); pollRef.current = null; }
        setFlow("idle");
      };

      const onBind = async () => {
        if (!token.trim() || busy) return;
        setBusy(true);
        setMsg("");
        try {
          const r = await call(cfg.base, "bind", { token: token.trim() });
          if (r?.ok) {
            setToken("");
            setMsg(tr.okBind);
            // 绑定成功后走一次 status 刷新，顺带拿到脱敏 token 回显。
            // Refresh via status so the masked token chip appears right away.
            await refresh();
          } else {
            setMsg(r?.message || tr.errNetwork);
          }
        } catch {
          setMsg(tr.errNetwork);
        } finally {
          setBusy(false);
        }
      };

      const onLogout = async () => {
        if (busy) return;
        setBusy(true);
        try {
          await call(cfg.base, "logout", {});
          setState({ kind: "out" });
          setMsg("");
        } catch {
          setMsg(tr.errNetwork);
        } finally {
          setBusy(false);
        }
      };

      const badge =
        state.kind === "in"
          ? h("span", { className: "ds-badge ds-badge-ok", children: tr.loggedIn(state.nickname) })
          : state.kind === "stale"
            ? h("span", { className: "ds-badge ds-badge-warn", children: tr.stale })
            : state.kind === "loading"
              ? h("span", { className: "ds-badge", children: tr.loading })
              : h("span", { className: "ds-badge", children: tr.notLoggedIn });

      return h(
        "div",
        { className: "ds-card" },
        h("div", { className: "ds-head", children: [
          h("span", { className: "ds-title", children: title }),
          badge,
          // token 回显芯片：脱敏值（前4…后4），点击不复制、纯展示。 Masked token chip.
          (state.kind === "in" || state.kind === "stale") && state.mask
            ? h("span", { className: "ds-tokenchip", title: tr.tokenChip, children: state.mask })
            : null,
          state.kind === "in" || state.kind === "stale"
            ? h("button", {
                className: "ds-btn",
                disabled: busy,
                onClick: onLogout,
                children: busy ? tr.loggingOut : tr.logout,
              })
            : null,
        ] }),
        h("div", { className: "ds-label", children: tr.loginLabel }),
        // 主路径：一键全自动浏览器登录。 Primary: one-click automated sign-in.
        h(
          "div",
          { className: "ds-row" },
          flow === "running"
            ? h("button", { className: "ds-btn ds-btn-primary", disabled: true, children: tr.browserRunning })
            : h("button", {
                className: "ds-btn ds-btn-primary",
                disabled: busy,
                onClick: startBrowserLogin,
                children: tr.browserBtn,
              }),
          flow === "running"
            ? h("button", { className: "ds-btn", onClick: cancelBrowserLogin, children: tr.browserCancel })
            : null,
        ),
        // 备用路径：手动粘贴 token（老手/断网环境兜底）。 Fallback: manual paste.
        h(
          "div",
          { className: "ds-row" },
          h("span", { className: "ds-hint", children: tr.advanced }),
          h("input", {
            className: "ds-input",
            type: "password",
            placeholder: tokenPh,
            value: token,
            disabled: busy || flow === "running",
            onChange: (e) => setToken(e?.target?.value ?? ""),
          }),
          h("button", {
            className: "ds-btn",
            disabled: busy || flow === "running" || !token.trim(),
            onClick: onBind,
            children: busy ? tr.binding : tr.bind,
          }),
        ),
        h("div", { className: "ds-sep" }),
        msg ? h("div", { className: "ds-msg ds-err", children: msg }) : null,
        h(
          "div",
          { className: "ds-hint", children: [
            hint,
            " ",
            h("a", { className: "ds-link", href: cfg.href, target: "_blank", rel: "noopener noreferrer", children: linkText }),
          ] },
        ),
      );
    };
    }

    // v0.9.7 三行模式：客户端只随【裸包名主行】加载（宿主
    // exactPackageSpecifier 规则），登录卡+下载目录卡都挂在这里；
    // kb/safe 两行是纯宿主组件，无界面是设计而非事故。
    // Three rows; only the bare-name main row loads this client, so all UI
    // lives here. kb/safe rows are headless components by design.
    const LoginCard = makeLoginCard({
      base: BRIDGE_PATH_MARKET, titleKey: "title", hintKey: "hint",
      tokenPhKey: "tokenPh", linkKey: "openSite", href: "https://dianshudata.com",
    });

    /**
     * 折叠态一行（view==="summary"）：只报登录态，不展开表单。
     * Summary row factory for the collapsed view.
     * @param {{base:string, titleKey:string}} cfg
     */
    function makeLoginSummary(cfg) {
    return function LoginSummary() {
      const tr = t();
      const [text, setText] = react.useState(tr.loading);
      react.useEffect(() => {
        let alive = true;
        call(cfg.base, "status")
          .then((r) => {
            if (!alive) return;
            const v = r?.value;
            if (!r?.ok || !v) return setText(tr.errNetwork);
            if (!v.configured) return setText(`${tr[cfg.titleKey]} · ${tr.notLoggedIn}`);
            if (v.stale) return setText(`${tr[cfg.titleKey]} · ${tr.stale}`);
            return setText(`${tr[cfg.titleKey]} · ${tr.loggedIn(v.nickname || v.userNo || "?")}`);
          })
          .catch(() => alive && setText(tr.errNetwork));
        return () => {
          alive = false;
        };
      }, []);
      return h("span", { className: "ds-summary", children: text });
    };
    }

    const LoginSummary = makeLoginSummary({ base: BRIDGE_PATH_MARKET, titleKey: "title" });

    // ── 组件配置区：字段元数据来自服务端配置桥（各行自己的 Config schema）──
    // Component config section: field metadata comes from the server-side
    // config bridge (each row's own Config schema). The host's auto-generated
    // settings form does not render for subpath rows, so the plugin ships
    // its own editor UI (mnemon-style explicit registration, extended).
    /**
     * 配置区组件工厂 / config section factory.
     * @param {{rowId:string, titleKey:"cfgTitleAll", fields?:string[]}} cfg
     *   fields = UI 白名单（v0.9.7：市场卡只展示下载目录，其余字段走
     *   聊天工具 dianshu_config）。 / UI allowlist; other fields chat-only.
     */
    function makeConfigSection(cfg) {
      const allow = Array.isArray(cfg.fields) && cfg.fields.length > 0 ? cfg.fields : null;
      return function ConfigSection() {
        injectStyle();
        const tr = t();
        const [row, setRow] = react.useState(null);
        const [error, setError] = react.useState("");
        const [editing, setEditing] = react.useState(null); // {key,type,value}
        const [busy, setBusy] = react.useState(false);

        async function load() {
          try {
            const r = await call(BRIDGE_PATH_MARKET, "config", { action: "get" });
            if (!r || r.ok !== true) { setError(r?.message || tr.errNetwork); return; }
            const found = (r.rows ?? []).find((x) => x.rowId === cfg.rowId) ?? null;
            if (found && allow) found.fields = (found.fields ?? []).filter((f) => allow.includes(f.key));
            setRow(found);
            setError(found ? "" : tr.cfgMissing);
          } catch (err) {
            setError(String(err?.message ?? err));
          }
        }
        react.useEffect(() => { load(); }, []);

        // 编辑值 → 提交值：空串清除自定义（回落默认），数字转型，布尔取选。
        // Edit value → submit value: empty string clears the override (schema
        // default re-asserts), numbers coerce, booleans come from the select.
        function submitValue(e) {
          if (e.type === "boolean") return e.value === "true";
          const s = String(e.value ?? "");
          if (s === "") return null;
          if (e.type === "integer" || e.type === "number") {
            const n = Number(s);
            if (!Number.isFinite(n)) return { __bad: true };
            return n;
          }
          return s;
        }

        async function save(field) {
          const value = submitValue(editing);
          if (value && value.__bad) { setError(tr.cfgBadNumber); return; }
          setBusy(true);
          try {
            const r = await call(BRIDGE_PATH_MARKET, "config", {
              action: "set", rowId: cfg.rowId, key: field.key, value,
            });
            if (r?.ok === true) { setEditing(null); setError(""); await load(); }
            else setError(r?.message ?? tr.errNetwork);
          } catch (err) {
            setError(String(err?.message ?? err));
          } finally {
            setBusy(false);
          }
        }

        function renderField(field) {
          const isEditing = editing?.key === field.key;
          const shown = field.current === null || field.current === undefined ? "(default)" : String(field.current);
          const isPath = field.key === "outputDir";
          const control = isEditing
            ? field.type === "boolean"
              ? h("select", {
                  className: "ds-input ds-input-sm",
                  value: String(editing.value),
                  onChange: (e) => setEditing({ ...editing, value: e?.target?.value ?? "" }),
                  children: [
                    h("option", { value: "true", children: "true" }),
                    h("option", { value: "false", children: "false" }),
                  ],
                })
              : h("input", {
                  className: "ds-input ds-input-sm",
                  type: field.type === "integer" || field.type === "number" ? "number" : "text",
                  value: editing.value ?? "",
                  placeholder: `${tr.cfgDefault}: ${shown}`,
                  onInput: (e) => setEditing({ ...editing, value: e?.target?.value ?? "" }),
                  onChange: (e) => setEditing({ ...editing, value: e?.target?.value ?? "" }),
                })
            : null;
          return h("div", { className: "ds-field", key: field.key, children: [
            h("div", { className: "ds-field-head", children: [
              h("span", { className: "ds-field-label", title: field.description ?? "", children: field.label ?? field.key }),
              isEditing
                ? null
                : isPath
                  ? h("span", { className: "ds-path", children: [
                      h("span", { className: "ds-path-val", title: shown, children: shown }),
                      field.current == null || String(field.current) === String(field.default)
                        ? h("span", { className: "ds-path-tag", children: tr.cfgDefault })
                        : null,
                    ] })
                  : h("span", { className: "ds-field-value", children: shown }),
            ] }),
            isPath && !isEditing ? h("div", { className: "ds-hint", children: tr.cfgPathHint }) : null,
            h("div", { className: "ds-row", children: [
              isEditing
                ? h("span", { className: "ds-row", children: [
                    control,
                    h("button", {
                      className: "ds-btn ds-btn-primary", disabled: busy,
                      onClick: () => save(field), children: busy ? tr.cfgSaving : tr.cfgSave,
                    }),
                    h("button", {
                      className: "ds-btn", disabled: busy,
                      onClick: () => setEditing(null), children: tr.cfgCancel,
                    }),
                  ] })
                : h("span", { className: "ds-row", children: [
                    h("button", {
                      className: "ds-btn",
                      onClick: () => setEditing({
                        key: field.key, type: field.type,
                        value: field.type === "boolean" ? String(Boolean(field.current)) : (field.current == null ? "" : String(field.current)),
                      }),
                      children: tr.cfgEdit,
                    }),
                    field.current !== null && field.current !== undefined && String(field.current) !== String(field.default)
                      ? h("button", {
                          className: "ds-btn", disabled: busy,
                          onClick: () => {
                            setBusy(true);
                            call(BRIDGE_PATH_MARKET, "config", { action: "set", rowId: cfg.rowId, key: field.key, value: null })
                              .then((r) => { if (r?.ok !== true) setError(r?.message ?? tr.errNetwork); return load(); })
                              .catch((err) => setError(String(err?.message ?? err)))
                              .finally(() => setBusy(false));
                          },
                          children: tr.cfgReset,
                        })
                      : null,
                  ] }),
            ] }),
          ] });
        }

        return h("div", { className: "ds-card", children: [
          h("div", { className: "ds-head", children: h("span", { className: "ds-title", children: tr[cfg.titleKey] }) }),
          row === null
            ? h("div", { className: "ds-msg", children: error || tr.loading })
            : h("div", { className: "ds-fields", children: (row.fields ?? []).map(renderField) }),
          error ? h("div", { className: "ds-msg ds-err", children: error }) : null,
          h("div", { className: "ds-hint", children: tr.cfgHint }),
        ] });
      };
    }

    // v0.9.7：市场卡配置区只渲染【下载目录】（用户要求 UI 精简）；
    // apiUrl/超时等其余字段仍可通过聊天工具 dianshu_config 修改。
    // The card shows ONLY the download folder; the rest stay chat-editable.
    const DianshuConfigSection = makeConfigSection({ rowId: "dianshu", titleKey: "cfgTitleAll", fields: ["outputDir"] });

    // 客户端 ctx 需要的缝（老 Cordis 同样要求先声明）。
    // Browser-side seams this bundle uses.
    const inject = ["slots"];

    /**
     * 客户端装配：把卡片挂到插件详情页与行配置页两个 slot。
     * Wire the card into both plugin-page seats.
     * @param {{slots:{inject:(name:string,cb:()=>any)=>any,register:(meta:any,comp:any)=>any}}} ctx
     */
    function apply(ctx) {
      // 装配信标：记录 apply 是否被调用、slots 缝是否存在。
      // Apply beacon: whether apply ran and what the ctx shape looked like.
      try {
        window.localStorage.setItem("dianshu-client-apply", JSON.stringify({
          slots: typeof (ctx && ctx.slots && ctx.slots.inject),
          keys: ctx ? Object.keys(ctx).slice(0, 12) : [],
          t: Date.now(),
        }));
      } catch {}
      // 守卫：ctx.slots 由宿主 renderer/slots 模块提供（见 package.json dsh.client.inject）。
      // 缺失时说明宿主 UI 未就绪——安静退出并在控制台留痕，绝不抛穿宿主。
      // Guard: the slots seam comes from the host renderer module declared in
      // dsh.client.inject. When absent (headless/older host), log and exit
      // quietly instead of throwing through the host's activation path.
      if (!ctx || !ctx.slots || typeof ctx.slots.inject !== "function") {
        console.error("[dsh-dianshu-market] ctx.slots unavailable; login card skipped");
        return;
      }
      // 详情页/行页整页：登录卡 + 配置区 叠放在一张页里。组件实例必须
      // 在装配期创建一次（渲染期新建函数型组件会让 React 每次重挂载，
      // 子组件 state 全丢）。
      // Full page = sign-in card stacked above the config section. Component
      // types are created ONCE at apply time: building them during render
      // would remount children every frame and wipe their state.
      // 全局只上一次：同一 factory 被多个 id 实例化时，先到先得，后来者
      // 返回空清理函数，绝不重复注册座位。
      // Global once-guard: later instantiations no-op instead of double-seating.
      try {
        if (window.__dianshuClientBooted) return () => {};
        window.__dianshuClientBooted = true;
      } catch {}
      const page = (Card, Section) => () =>
        h("div", { className: "ds-page" },
          Card ? h(Card, { page: true }) : null,
          Section ? h(Section, {}) : null,
        );
      // 单行模式：详情页与行配置页显示同一张「登录卡 + 全量配置」页。
      // One page shared by the bundle detail seat and the single row seat.
      const DianshuPage = page(LoginCard, DianshuConfigSection);
      const register = (seatName, key, Page, Summ) =>
        ctx.slots.register({ name: seatName, key }, (slotProps) =>
          slotProps && slotProps.view === "summary" ? h(Summ, {}) : h(Page, {}));
      const disposers = [];
      const push = (d) => disposers.push(d);
      // bundle 详情页（当前宿主主入口，key=包名）：登录卡 + union 配置区。
      // Bundle detail page seat (keyed by package name).
      push(ctx.slots.inject("plugins.bundle.config", () =>
        register("plugins.bundle.config", "dsh-dianshu-market", DianshuPage, LoginSummary)));
      // 行配置页（key=包名#patch 行 id）：v0.9.7 只有主行 dianshu 有界面。
      // Row seat: the single component row.
      push(ctx.slots.inject("plugins.row.config", () =>
        register("plugins.row.config", "dsh-dianshu-market#dianshu", DianshuPage, LoginSummary)));
      try {
        window.localStorage.setItem("dianshu-client-seated", String(disposers.length));
      } catch {}
      return () => {
        for (const d of disposers) {
          try { typeof d === "function" ? d() : d?.dispose?.(); } catch {}
        }
      };
    }

    exports.apply = apply;
    exports.inject = inject;
    return module.exports;
};

// v0.9.7：仍只登记包根 id——宿主按【裸包名主行】name 与本 id 配对加载；
// kb/safe 子路径行不导出 client，天然无界面。
// Root id only: the bare-name main row pairs with it; subpath rows have no
// client export, hence no UI by design.
window.__ModuleLoader__.load({ id: "dsh-dianshu-market", factory });
