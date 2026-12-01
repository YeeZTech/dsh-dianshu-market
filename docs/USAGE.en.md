# User manual

This covers daily use after installation. See the root README to install.

## 1. First sign-in

> Since 0.5.0 sign-in is **fully automated**: no F12, no copy-paste.
> Manual binding stays as a fallback (offline, no Chrome/Edge installed).

### Option 0: the "Sign in with browser" button on the plugin page (recommended, since 0.5.0)

Settings → Plugins → **Dianshu Data Marketplace** — the embedded card's
primary button is **"Sign in with browser (recommended)"**:

1. Click it; the plugin opens a Dianshu window on your machine (your
   installed Chrome/Edge, a throwaway profile — your daily browser data
   is never read or touched).
2. Sign in normally in that window: WeChat QR or password.
3. The instant you are signed in, the plugin captures the credential
   from the page, closes the window, verifies and binds it; the card
   shows your nickname. **Nothing is copied, the token never passes
   through chat.**

Since 0.6.0 the capture trusts the **site session first**: the site
cookie token (what Dianshu's backend — KMS in particular — accepts),
then localStorage; the official SSO auth-code flow (OAuth2 + PKCE, same
as the official CLI) is only exchanged as a fallback when no site
credential arrived before timeout. All of this is transparent to you.

The wait budget is 5 minutes with a Cancel button. Without Chrome/Edge
installed the card says so — use Option 2 below instead.

### Option 1: just tell the assistant "sign me in to Dianshu"

The assistant calls `dianshu_login(action="browser")` — the same fully
automated pipeline: it opens a local browser window and waits for
you to sign in. (The experimental helper-page loopback flow is off by
default — the site is an SPA that serves HTTP 200 for every path, so
the probe cannot tell whether `/dsh-login` really exists; enable the
`helperPage` setting once the site ships it.) When a valid session already exists it just returns your
nickname without opening anything.

### Option 2: paste the token into chat (fallback)

1. Log in to https://dianshudata.com in a browser (WeChat QR or
   password — done on the website itself).
2. Press `F12` → **Application** tab → **Local Storage** →
   `https://dianshudata.com`. (Safari: enable the Develop menu first.)
3. Find the `token` row, copy the **entire** value. JWTs are long;
   a truncated copy fails verification.
4. Back in DSH, just say:

   > sign me in to Dianshu, token is eyJhbGciOi…(full value)

   The assistant calls `dianshu_login(action="bind")`, which stores the
   token, verifies it via getUserInfo, and rolls back on failure — a
   broken credential is never left behind. The card's "paste token
   manually" row does the same.

> Prefer not to paste the token into chat? Put it in the host credential
> reference `DIANSHU_TOKEN` (or DSH env injection). Lookup order:
> record `dianshu/token` → reference `DIANSHU_TOKEN` → process env.

## 2. What you can ask

| You say | Tool called |
| --- | --- |
| "Any XX datasets on Dianshu" | `dianshu_search(scope="market", keyword="XX")` |
| "What's on the homepage?" (no login) | `dianshu_search(scope="recommend")` |
| "Did my datasets pass review?" | `dianshu_search(scope="mine")` |
| "Show me dataset 1234" | `dianshu_dataset(datasetId=1234)` |
| "Balance and recent purchases" | `dianshu_account` |
| "Last month's spending" | `dianshu_transactions` |
| "Which of my purchases are downloadable?" | `dianshu_orders(downloadableOnly=true)` |
| "My orders" | `dianshu_orders` |
| "What data APIs do I own?" | `dianshu_apis` |
| "What params does API 7 need?" | `dianshu_apis(apiId=7)` |
| "Sign me in" | `dianshu_login(action="browser")` |
| "Sign me out" | `dianshu_login(action="logout")` |

Results include `📋 https://dianshudata.com/dataDetail/<id>` links —
same data as the website's detail page.

## 3. Fetching data: API calls and downloads

**Purchased data APIs (online)**

- "Call the ID-verification API I bought with name=…, idno=…"
  → `dianshu_call_api` (handshake automatic, full plaintext result back;
  also persisted to `{outputDir}/api-data/{api name}_{timestamp}.json`).
- Unsure about the id? `dianshu_apis` lists both numeric and unique ids.

**Purchased files (download + local decryption)**

- "Download order TC2026…" → `dianshu_download`
  - lands in `{outputDir}/downloads/` by default (`outputDir` defaults to
    `~/Downloads/dianshu-market`; pass `outputDir` to override);
  - first-time on-chain authorization is triggered and polled automatically
    (up to ~10 minutes);
  - decryption streams on your machine — the output file is plaintext.

## 3.5 Data safe-box component (v0.8.0) + secure controlled usage

The safe-box is its own component row (three rows since v0.9.7, individually
toggleable in Settings). It uses **the same Dianshu
account**: once signed in to the main site the dsbox API works directly; the
command server (running `dv` / `dianshu` CLIs) goes over SSH and needs a
one-time setup.

- One-time setup: the server address is NOT a config item — tell the
  assistant the command-server IP in chat each time (e.g. `203.0.113.10`;
  multiple servers supported). Commands always **end as root**: direct root
  login by default, or pass `user` (e.g. ubuntu, or `ubuntu@IP`) on servers
  that forbid root logins — the plugin auto-elevates via sudo.
  SSH passwords are stored per-host
  via `dsbox_config` (never echoed); `DIANSHU_SSH_PASSWORD` works as a
  fallback.
- CLI session guard: before real work the plugin probes `dianshu whoami` /
  `dv auth whoami`; when expired — or logged in as a different Dianshu
  account — it auto-starts the two-phase re-login instead of running on a
  dead session.
- Billing: `dsbox_account` balance/arrears/profile; `dsbox_records` paging
  billing records (payCode for payment detail); `dsbox_bill 2026-11` monthly
  bill PDF; `dsbox_order` verifies order/apply codes.
- Domains & instances (`dsbox_dv`): read-only commands (`dv domain list`,
  `dv audit list`, …) run directly; writes (create/start/import/approve…)
  show the full command first and require confirm=true. First use:
  `action="install"` puts the dv CLI on via apt, then `action="login_start"`
  runs the two-phase login (authorize in browser → paste the code back).
- The marketplace row also gained `dianshu_secure_usage`: the official
  `dianshu` CLI over the same SSH channel — purchased lists and downloads.
  Delivery semantics: SL_PERMISSIVE lands `.enc` ciphertext (decrypt still
  via the website), SL_SECURED lands `.sealed` which only becomes usable
  after `dsbox_dv` imports it into a security-domain instance.
- Safety: the SSH executor denies machine-destroying commands outright
  (rm -rf /, mkfs, shutdown, curl|sh, …); the password only ever enters the
  subprocess environment/stdin — never argv, logs or chat.
- The knowledge-base component is a **reserved placeholder**: the
  official test environment is not finalized; activation registers no tools.
  The implementation stays in the repo for a later restore.

## 3.9 Where to edit settings

Since v0.9.7 the settings card shows ONLY the sign-in block and the download
folder (the rest stay off the card by design); the full field list is grouped
by component row and editable in chat via `dianshu_config`. The editor is
plugin-owned (no reliance on the host's auto-generated form):

- **Entry**: Settings → Plugins → Dianshu Data Marketplace — the bundle
  detail page carries the settings card (same section on the row page);
  or in chat via `dianshu_config` (action=get lists everything, set
  changes one key; component defaults to the single row).
- Marketplace, 6 fields: `apiUrl`, `requestTimeoutMs`, `outputDir` (`~/`
  supported), `apiDataKeep`, `downloadPollTimeoutMs`, `helperPage`
  (experimental login helper page, off by default).
- Safe-box, 1 field: `dsboxApiUrl` (`dsboxCmdHost`/`dsboxCmdUser` retired
  in v0.9.9 — server supplied per call in chat; v0.9.10 adds an optional
  user param with auto-sudo for servers that reject root logins)
  (`outputDir` / `requestTimeoutMs` are shared with the marketplace).
- Knowledge base, 1 field: `libBaseUrl` (point it at the production site
  once the product ships).
- All fields are volatile: they apply immediately, no restart; "Reset"
  clears an override back to the default.
- Writes go through the host's official configEditor persistence path —
  the same channel the Settings page uses, durable across restarts.

Upgrade note: row info is written into the profile at install time —
**uninstall, then reinstall** this plugin once; a restart alone will not
refresh the rows (v0.9.7 reinstates three rows: `dianshu`, `dianshu-lib`,
`dianshu-safebox`). Day-to-day code edits still apply via the
symlinked checkout with just a DSH restart.

## 4. Analysis: profiling and SQL

- "What's inside this file?" → `dianshu_data_inspect`
  (format, row/column counts, per-column type/nulls/distinct/examples, preview)
- "Which order has the largest amount?" → `dianshu_data_analyze`
  files are loaded into an **in-memory SQLite**; give it one read-only SQL.
  Table name = file name (sans extension), columns = header row; values
  are stored as TEXT — compare numbers via `CAST(col AS REAL)`.
- "What did I download before?" → `dianshu_workspace(action="list")`
- "What are the Dianshu settings? / Change the output dir to …" → `dianshu_config` (get lists fields, set writes; value=null resets — chat parity of the settings card)

These three tools only touch local files; nothing is uploaded.

## 5. FAQ

**Bound OK but status says "no profile returned"?**
The token expired or the web session ended. Redo section 1.

**Every tool errors "not signed in"?**
No token in any of the three tiers. Bind one, or check that
`DIANSHU_TOKEN` reaches the DSH host process. (Since 0.6.0 auth
failures throw with uniform Chinese prefixes instead of soft replies.)

**Can I call data APIs or download datasets?**
Yes — `dianshu_call_api` fetches results over the encrypted channel;
`dianshu_download` pulls a purchased sealed file and decrypts it
locally. See sections 3 and 4.

**Is the token safe?**
It lives in the DSH credential store — never in plugin config, never in
chat logs, never echoed by any tool (status reports source + mask only).

**Staging environment?**
Set `apiUrl` in plugin settings; applies without restart.

## 6. Known limits

- Token binding is the only sign-in; WeChat QR lands in M3 (pending
  risk-control evaluation on the site side).
- `pageSize` is capped at 100 on our side regardless of server limits.
- Marketplace search is a name substring match — no semantic search.
  Try several synonyms before giving up.

## 7. For developers

- `npm test` prepares host stubs via `pretest`: `dsh-tools` is an identity
  stub, while `schemastery` is symlinked to the real package from the local
  DSH profile when available — this catches zod-style API misuse that a
  permissive Proxy stub would silently accept (e.g. `z.number().integer()`
  does not exist in schemastery; use `z.natural()`).

- Run tests: `npm test` (Node ≥ 20, zero third-party deps).
- Endpoint behaviour is anchored to the live site protocol;
  keep `test/format.test.mjs` green when touching `lib/format.js`.
- Host packages (`@deepseek-ai/dsh-tools`, `dsh-credentials`,
  `schemastery`) are optional peer deps resolved by the DSH runtime —
  do not add them as real dependencies.
