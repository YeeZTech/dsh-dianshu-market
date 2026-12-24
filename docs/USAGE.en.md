# User manual

This covers daily use after installation. See the root README to install.

## 1. First sign-in

> Sign-in is **fully automated**: no F12, no copy-paste.
> Manual binding stays as a fallback (offline, no Chrome/Edge installed).

### Option 0: the "Sign in with browser" button on the plugin page (recommended)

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

The capture trusts the **site session first**: the site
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
| "Did my datasets pass review?" | `dianshu_search(scope="mine")` (shows listing status) |
| "Take dataset 1234 offline / put it back / delete it" | `dianshu_dataset_listing(datasetId=1234, action="offline"/"online"/"delete")` |
| "Rename / reprice / re-describe dataset 1234" | `dianshu_dataset_edit(...)` → `dianshu_dataset_edit_confirm(draftId, confirmCode)` |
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

## 3.5 Data safe-box component + secure controlled usage

The safe-box is its own component row (three rows, individually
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

## 3.7 Publishing data (two-step: draft → confirm)

Publishing is **irreversible** (it creates a real dataset, sends a real on-chain
transaction, and starts charging money), so there is no single-call "just publish"
path. Every publish takes two steps:

1. **Draft** `dianshu_publish_data`: read-only preflight (sign-in, wallet, evaluation
   algorithms, security domain, covers, source stats) and returns a human-readable
   draft plus a 6-character confirmation code. This step performs **no sealing, no
   upload, no dataset creation, no on-chain transaction**.
2. **Confirm** `dianshu_publish_confirm(draftId, confirmCode)`: runs the pipeline
   below, and only after the user has seen the draft and explicitly approved it.

> The model may read your data, write the title/description/tags and pick a cover,
> but it cannot press the publish button for you. Drafts expire in 30 minutes, can
> be redeemed only once, and are rejected if the source data changed after the
> draft was generated.

Pipeline executed on confirm:

| Step | What happens |
| --- | --- |
| 1. Pack | zip the directory if `source` is a folder (single files are used as-is) |
| 2. Seal | chunk-encrypt with your wallet public key into `.sealed`; plaintext never leaves the machine |
| 2.5 Self-check | immediately unseal the fresh `.sealed` with the same key and verify the rolling hash + byte count; abort on mismatch (uploads are expensive and dataset creation is irreversible) |
| 3. Meta | write `.meta.json` (`data_hash` / `hash_sig` / `shu_public_key`) |
| 3.5 Domain (optional) | secure-controlled: reuse the existing security domain or create one (private key wrapped by KMS) |
| 4. Upload | both files to DOS (COS direct upload, multipart for large files) |
| 5. Dataset | `POST /dataset/new/save` with audit params, covers, sizes and MD5 |
| 5.5 Bind (optional) | bind the dataset to the security domain (new domains carry the wrapped key) |
| 6. On-chain | `createStaticData` transaction (dry-run first), poll until published |

Draft parameters (`dianshu_publish_data`):

| Parameter | Required | Notes |
| --- | --- | --- |
| `source` | yes | absolute path of a local file or directory |
| `name` | yes | dataset title shown on the marketplace |
| `price` | yes | price in CNY, minimum 0.1 |
| `cover` / `covers` | yes | cover image: local path (uploaded automatically) or https URL; at least one is required, use `covers` for several |
| `description` / `tag` | no | description and tags (`descFormat`: `html` or `markdown`). Separate multiple tags with commas or semicolons; the plugin converts them to the platform format (`微博,社交媒体` → `微博;社交媒体`) |
| `controllable` | no | secure-controlled delivery (`SL_SECURED`); needs `domainBackendUrl` / `dsboxManagerUrl` / `kmsUrl` |
| `securityLevel` | no | site enum: `SL_PERMISSIVE` / `SL_SECURED` / `SL_ADJUSTING` |
| `auditType` | no | `0` platform audit (default), `1` seller-side audit server |
| `serverUrl` / `serverPublicKey` | no | required when `auditType=1` |
| `algorithmId` / `estimateAlgorithmIds` | no | pick evaluation algorithms (default: first real one for the file type) |
| `pattern` | no | file type (= suffix such as `zip`/`csv`/`txt`), inferred from the source by default; directories count as `zip` |
| `rcrFromSeller` / `datasetChargeRatio` | no | commission ratios |

Confirm parameters (`dianshu_publish_confirm`): only `draftId` and `confirmCode`.

Notes:

- Publishing needs a valid session and an initialized wallet (keystore decryptable
  with the KMS password).
- The server requires at least one cover image.
- On-chain confirmation can take from tens of seconds to a few minutes; if it times
  out the dataset is already created, check its status on the website.
- Intermediate files (`.sealed` / `.meta.json` / temporary zip) are cleaned up.
- Drafts live under `<outputDir>/publish-drafts/` (only the code hash is stored,
  never the plaintext code) and are deleted after a successful confirm.

### Editing metadata (two-step: draft → confirm)

Name / price / tags / description / covers / seller commission go through
`dianshu_dataset_edit`, with the same two-step gate as publishing:

1. **Draft** `dianshu_dataset_edit(datasetId, ...fields to change)`: read-only
   baseline from the live detail, returns a field-by-field diff and a 6-char
   confirm code — nothing is submitted.
2. **Confirm** `dianshu_dataset_edit_confirm(draftId, confirmCode)`: only after
   the user reviews the draft and explicitly agrees does the edit get submitted.

Notes:

- Fields you omit keep their live values. `imageUrls` (https URLs or local image
  paths; local files are uploaded to the image host at confirm time) fully
  replaces the current covers.
- **Data files and the file type (`pattern`) cannot be changed** — republish for
  that. Advanced options (audit server etc.) are not editable either.
- Submitting moves the dataset back to `pending review` (verified against the
  test environment).
- Drafts expire after 30 minutes and can run once; if a local cover file changes
  after the draft was made, the confirm is rejected.
- `action="delete"` permanently removes an offline/rejected dataset (irreversible;
  already-purchased orders are unaffected).
## 3.9 Where to edit settings

The settings card shows ONLY the sign-in block and the download
folder (the rest stay off the card by design); the full field list is grouped
by component row and editable in chat via `dianshu_config`. The editor is
plugin-owned (no reliance on the host's auto-generated form):

- **Entry**: Settings → Plugins → Dianshu Data Marketplace — the bundle
  detail page carries the settings card (same section on the row page);
  or in chat via `dianshu_config` (action=get lists everything, set
  changes one key; component defaults to the single row).
- **Runtime environment `env`**: `production` (default) / `test`. This one
  field moves the site, main API, DOS, KMS, data-API and safe-box hosts
  together — leave the individual URL fields empty to follow it, or fill one
  to mix endpoints.
- Marketplace, remaining fields: `apiUrl`, `requestTimeoutMs`, `outputDir`
  (`~/` supported), `apiDataKeep`, `downloadPollTimeoutMs`, `helperPage`
  (experimental login helper page, off by default), `dosUrl` (upload base),
  plus `domainBackendUrl` / `dsboxManagerUrl` / `kmsUrl` for secure-controlled
  publishing (not needed for public delivery; the test environment has no
  domain hosts yet).
- Safe-box, 1 field: `dsboxApiUrl` (`dsboxCmdHost`/`dsboxCmdUser` are retired
  — server supplied per call in chat; an optional user param with auto-sudo
  is accepted for servers that reject root logins)
  (`outputDir` / `requestTimeoutMs` are shared with the marketplace).
- Knowledge base, 1 field: `libBaseUrl` (point it at the production site
  once the product ships).
- All fields are volatile: they apply immediately, no restart; "Reset"
  clears an override back to the default.
- Writes go through the host's official configEditor persistence path —
  the same channel the Settings page uses, durable across restarts.

Upgrade note: row info is written into the profile at install time —
**uninstall, then reinstall** this plugin once; a restart alone will not
refresh the rows (three rows: `dianshu`, `dianshu-lib`,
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
`DIANSHU_TOKEN` reaches the DSH host process. (Auth
failures throw with uniform Chinese prefixes instead of soft replies.)

**Can I call data APIs or download datasets?**
Yes — `dianshu_call_api` fetches results over the encrypted channel;
`dianshu_download` pulls a purchased sealed file and decrypts it
locally. See sections 3 and 4.

**Is the token safe?**
It lives in the DSH credential store — never in plugin config, never in
chat logs, never echoed by any tool (status reports source + mask only).

**Staging environment?**
Run `dianshu_config set env=test` in chat — the site, main API, DOS, KMS,
data-API and safe-box defaults all move to the test hosts at once, no restart.
The test environment currently has no security-domain (`domainBackendUrl`) or
safe-box (`dsboxApiUrl`) host: with those unset the related tools fail loudly
and never fall back to production.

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
