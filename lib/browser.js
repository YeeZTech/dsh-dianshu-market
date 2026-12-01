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
window.__ModuleLoader__.load({
  id: "dsh-dianshu-market",
  factory: (require) => {
    var module = { exports: {} };
    var exports = module.exports;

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
      },
      en: {
        title: "Dianshu sign-in",
        notLoggedIn: "Signed out",
        loading: "Checking sign-in state…",
        loggedIn: (n) => `Signed in: ${n}`,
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
        ".ds-card{border:1px solid rgba(128,138,158,.35);border-radius:12px;padding:14px 16px;margin:12px 0;display:flex;flex-direction:column;gap:10px;background:rgba(128,138,158,.06)}",
        ".ds-head{display:flex;align-items:center;gap:10px;flex-wrap:wrap}",
        ".ds-title{font-weight:600}",
        ".ds-badge{font-size:12px;padding:2px 8px;border-radius:999px;border:1px solid rgba(128,138,158,.4);opacity:.85}",
        ".ds-badge-ok{color:#2f9e6e;border-color:rgba(47,158,110,.5)}",
        ".ds-badge-warn{color:#d97706;border-color:rgba(217,119,6,.5)}",
        ".ds-row{display:flex;gap:8px;flex-wrap:wrap;align-items:center}",
        ".ds-input{flex:1;min-width:220px;padding:7px 10px;border-radius:8px;border:1px solid rgba(128,138,158,.45);background:transparent;color:inherit;font:inherit}",
        ".ds-btn{padding:7px 14px;border-radius:8px;border:1px solid rgba(128,138,158,.45);background:rgba(128,138,158,.12);color:inherit;cursor:pointer;font:inherit}",
        ".ds-btn-primary{background:#2f6fed;border-color:#2f6fed;color:#fff}",
        ".ds-btn:disabled{opacity:.55;cursor:default}",
        ".ds-msg{font-size:12.5px;opacity:.85;min-height:16px}",
        ".ds-err{color:#d33}",
        ".ds-hint{font-size:12px;opacity:.65;line-height:1.5}",
        ".ds-link{font-size:12.5px;color:#2f6fed;text-decoration:none}",
        ".ds-summary{font-size:13px;opacity:.8}",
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
      // state: {kind:"loading"|"out"|"in"|"stale"|"error", nickname?, message?}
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
          if (v.stale) return setState({ kind: "stale" });
          return setState({ kind: "in", nickname: v.nickname || v.userNo || "?" });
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
            setState({ kind: "in", nickname: r.value?.nickname || r.value?.userNo || "?" });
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
        h("div", { className: "ds-head", children: [h("span", { className: "ds-title", children: title }), badge] }),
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
          state.kind === "in" || state.kind === "stale"
            ? h("button", {
                className: "ds-btn",
                disabled: busy,
                onClick: onLogout,
                children: busy ? tr.loggingOut : tr.logout,
              })
            : null,
        ),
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

    // 两个实例：主站市场卡 + 知识库卡。 Two card instances.
    const LoginCard = makeLoginCard({
      base: BRIDGE_PATH_MARKET, titleKey: "title", hintKey: "hint",
      tokenPhKey: "tokenPh", linkKey: "openSite", href: "https://dianshudata.com",
    });
    const LibLoginCard = makeLoginCard({
      base: BRIDGE_PATH_LIB, titleKey: "libTitle", hintKey: "libHint",
      tokenPhKey: "libTokenPh", linkKey: "openLib", href: "https://test-lib.dianshudata.com",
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
    const LibLoginSummary = makeLoginSummary({ base: BRIDGE_PATH_LIB, titleKey: "libTitle" });

    // 客户端 ctx 需要的缝（老 Cordis 同样要求先声明）。
    // Browser-side seams this bundle uses.
    const inject = ["slots"];

    /**
     * 客户端装配：把卡片挂到插件详情页与行配置页两个 slot。
     * Wire the card into both plugin-page seats.
     * @param {{slots:{inject:(name:string,cb:()=>any)=>any,register:(meta:any,comp:any)=>any}}} ctx
     */
    function apply(ctx) {
      // 守卫：ctx.slots 由宿主 renderer/slots 模块提供（见 package.json dsh.client.inject）。
      // 缺失时说明宿主 UI 未就绪——安静退出并在控制台留痕，绝不抛穿宿主。
      // Guard: the slots seam comes from the host renderer module declared in
      // dsh.client.inject. When absent (headless/older host), log and exit
      // quietly instead of throwing through the host's activation path.
      if (!ctx || !ctx.slots || typeof ctx.slots.inject !== "function") {
        console.error("[dsh-dianshu-market] ctx.slots unavailable; login card skipped");
        return;
      }
      const seat = (Card, Summary) => (slotProps) =>
        slotProps && slotProps.view === "summary"
          ? h(Summary, {})
          : h(Card, { page: true });
      // bundle 详情页（当前宿主主入口，key=包名）。
      // Bundle detail page seat (keyed by package name).
      ctx.slots.inject("plugins.bundle.config", () =>
        ctx.slots.register({ name: "plugins.bundle.config", key: "dsh-dianshu-market" }, seat(LoginCard, LoginSummary)),
      );
      // 行配置页（旧入口，key=包名#patch 行 id，双保险）。
      // Legacy row-config seat: <package>#<patch row id>.
      ctx.slots.inject("plugins.row.config", () => {
        const d1 = ctx.slots.register({ name: "plugins.row.config", key: "dsh-dianshu-market#dianshu-data" }, seat(LoginCard, LoginSummary));
        // 知识库行暂不挂卡（组件留口子，见 index.js lib 分支注释）。
        // The KB row intentionally has no card while the component is a stub.
        const d2 = () => {};
        return () => {
          try { typeof d1 === "function" ? d1() : d1?.dispose?.(); } catch {}
          try { typeof d2 === "function" ? d2() : d2?.dispose?.(); } catch {}
        };
      });
    }

    exports.apply = apply;
    exports.inject = inject;
    return module.exports;
  },
});
