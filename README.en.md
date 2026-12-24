# dsh-dianshu-market

> [中文](./README.md) | English

![Dianshu platform component pack](docs/preview.svg)

**A native DeepSeek Harness plugin pack for the Dianshu data platform
(dianshudata.com).** Chat directly with it: browse the dataset
marketplace, check details and recommendations, review orders and
wallet, download and **locally decrypt** sealed data files, call
purchased data APIs end-to-end, and inspect/analyze data with the
built-in SQLite engine — plus the **Data Safe-box** component (DSBox
billing, bill PDFs, security-domain orchestration and secure data
pulls via the official dianshu CLI on your own server).

A pure-Node host plugin: no extra server, no MCP configuration, no
Python environment — install, sign in, chat. The crypto pipeline is
regression-tested against **real byte-level fixtures** and is
wire-compatible with the production protocol.

## Three components, one install

After installation Settings → Plugins shows **three component rows, each
with its own toggle**. UI cards live on the bare-name main row
only — the host's client loader accepts bare package names; the kb and
safe rows are headless tool components configured via `dianshu_config`:

| Component | Capabilities | Tools |
| --- | --- | --- |
| Dianshu Marketplace | browse / account / download & decrypt / direct API calls / local analysis / sign-in / settings | 13 |
| Dianshu Data Safe-box | DSBox billing & bill PDFs / dv domains & instances / server-side dianshu CLI pulls | 7 |
| Dianshu Knowledge Base | **reserved**: the official test environment is not finalized; activation registers nothing | 0 |

## Highlights

- **Fully automated sign-in, zero copy-paste**: click the card button
  or just say "sign me in to Dianshu" — the plugin opens your local
  browser window, waits for you to log in (QR or password), then
  captures the credential automatically (cookie → localStorage →
  Casdoor auth-code PKCE, three-tier fallback). Store-then-verify with
  automatic rollback on failure.
- **Download-and-decrypt, fully local**: sealed files (ECDH + AES-CMAC
  derivation + AES-GCM chunks) are decrypted as a stream on your
  machine; on-chain publish status is polled automatically. Plaintext
  never touches third parties.
- **Direct data-API calls**: encrypted params, signing and response
  decryption are fully automated; full results are returned and
  archived under `api-data/`.
- **Analysis trio**: file inspection (format / column profiling /
  preview) → read-only SQL on an in-memory SQLite → downloads ledger;
  nothing pollutes your workspace.
- **Safe server orchestration**: the SSH password only ever enters the
  child process environment/stdin (askpass) — never command lines,
  logs or chat; a deny-list backstop blocks destructive commands; dv
  writes require explicit confirm.
- **Host-friendly**: tool registration is collision-guarded, a failing
  row never drags other plugins down, and all config is hot-reloaded.

## Requirements

- DeepSeek Harness ≥ 0.2 (desktop or web)
- Node.js ≥ 20 (loaded by the host on local-directory install; no
  separate process)
- Optional: Google Chrome or Microsoft Edge (for automated sign-in)

## Quick start

1. **Install**: full steps are in the [installation guide](./docs/INSTALL.en.md).
   Ways to install: paste the package name on the Plugins page / ask the AI
   in one sentence / the dsh-market plugin market / Gitee or GitHub repo
   addresses.
   - ⚠️ To upgrade: **uninstall, then reinstall**. Component rows are written
     into the profile at install time — a restart alone will not
     refresh them.
2. **Sign in** (fully automated, nothing to copy):
   - **Plugin page card**: Settings → Plugins → the Dianshu Marketplace
     row → click "Browser sign-in (recommended)"; log in normally in
     the window that opens and the credential is captured and bound
     for you; or
   - just ask the assistant to "sign me in to Dianshu"
     (`dianshu_login action="browser"` — same automated chain); or
   - fallback: after logging in to dianshudata.com in your browser,
     copy the `token` from DevTools → Local Storage and paste it via
     `action="bind"` (store-then-verify with rollback).
3. **Use it** — just ask, e.g.:
   - "Any medical imaging datasets on Dianshu?" → `dianshu_search`
   - "My balance and recent spending" → `dianshu_account` + `dianshu_transactions`
   - "Which data APIs did I buy? How do I call the third one?" → `dianshu_apis`
   - "Call this API for me" → `dianshu_call_api`; "download and decrypt the file from my order" → `dianshu_download`
   - "Analyze this file — which column has the most nulls?" → `dianshu_data_inspect` + `dianshu_data_analyze`
   - "What did the safe-box bill me this month?" → `dsbox_account` + `dsbox_bill`
   - "Pull my purchased data onto the command server" → `dianshu_secure_usage` + `dsbox_dv`

The full manual lives in [docs/USAGE.en.md](./docs/USAGE.en.md)
([中文](./docs/USAGE.md)).

## Marketplace component: 15 tools

| Tool | Purpose | Login |
| --- | --- | --- |
| `dianshu_login` | automated browser sign-in / bind token / status / logout | by action |
| `dianshu_account` | profile + wallet overview | yes |
| `dianshu_transactions` | wallet transaction history (paged) | yes |
| `dianshu_search` | market search / homepage picks / my datasets (with listing status, filterable) | recommend is public |
| `dianshu_dataset` | dataset detail (seller / price / format / URL) | yes |
| `dianshu_dataset_listing` | take your own dataset offline, re-submit it for review, or delete it permanently | yes |
| `dianshu_orders` | orders; `downloadableOnly` for downloadable products | yes |
| `dianshu_apis` | purchased API list & parameter detail | yes |
| `dianshu_call_api` | direct purchased-API call (encrypted channel) | yes |
| `dianshu_download` | download & decrypt purchased data files | yes |
| `dianshu_data_inspect` | local file inspection (format / columns / preview) | no |
| `dianshu_data_analyze` | read-only SQL on in-memory SQLite | no |
| `dianshu_workspace` | downloads ledger & workspace management | no |
| `dianshu_publish_data` | publish step 1: draft only (parameter preflight + confirmation code), no sealing/upload/on-chain | yes |
| `dianshu_publish_confirm` | publish step 2: run the approved draft (seal → upload → dataset → on-chain) | yes |
| `dianshu_dataset_edit` | edit step 1: metadata changes as a read-only diff draft + confirm code (name / price / tags / description / covers / commission) | yes |
| `dianshu_dataset_edit_confirm` | edit step 2: submit the approved draft (dataset goes back to review; files and pattern stay untouched) | yes |
| `dianshu_config` | View/change component settings in chat (parity of the settings card) | No |

## Safe-box component: 7 tools

| Tool | Purpose | Login |
| --- | --- | --- |
| `dsbox_account` | balance / arrears / profile summary | yes (same token as main site) |
| `dsbox_records` | billing records (paged) + single-payment detail | yes |
| `dsbox_order` | order lookup / approval-file status | yes |
| `dsbox_bill` | monthly bill PDF to disk | yes |
| `dsbox_dv` | dv domains / instances / audit on the command server (writes need confirm; two-phase login; apt install) | SSH password |
| `dsbox_config` | channel readiness / store the SSH password (never echoed) | — |
| `dianshu_secure_usage` | secure controlled usage: orchestrate the official dianshu CLI on your server (health / install / login / orders / download) | yes (SSH) |

## Configuration (per component row, all hot-reloaded)

Each row exposes only the fields it actually uses; the editor is
plugin-owned — a config card on the detail page plus
each row's expanded page, applied instantly through the host's official
persistence channel (no reliance on the host's auto-generated form):

**Marketplace fields**

| Field | Default | Notes |
| --- | --- | --- |
| `env` | `production` | runtime environment: `production` / `test`. Switching moves the site, main API, DOS, KMS, data-API **and** safe-box hosts together; unknown values fall back to production |
| `apiUrl` | empty (follows `env`) | main API base; leave empty to follow the environment |
| `requestTimeoutMs` | `30000` | per-request timeout |
| `outputDir` | `~/Downloads/dianshu-market` | downloads → `<dir>/downloads/`, API results → `<dir>/api-data/` |
| `apiDataKeep` | `true` | archive call_api results under api-data/ |
| `downloadPollTimeoutMs` | `600000` | on-chain publish wait budget during downloads |
| `helperPage` | `false` | experimental loopback login (requires the site helper page) |
| `dosUrl` | empty (follows `env`) | DOS object storage used when publishing |

**Safe-box fields**

| Field | Default | Notes |
| --- | --- | --- |
| `dsboxApiUrl` | empty (follows `env`; unset in test) | DSBox API base; when the environment has none the tools fail loudly instead of falling back to production |
| `outputDir` | `~/Downloads/dianshu-market` | bill PDFs → `<dir>/dsbox-bills/` |
| `requestTimeoutMs` | `30000` | per-request timeout |

**Knowledge-base field (reserved)**: only `libBaseUrl`
(effective once the component ships).

The command-server address is NOT a config item — supply the IP in chat
per call (multiple servers supported); the SSH login user is always
root by default; servers that reject root logins accept an optional `user`
(e.g. ubuntu) with automatic sudo — commands always end as root.
Tokens never live in config either — they
are stored in the DSH credential system (`dianshu/token`, plus SSH
passwords per host under `dianshu/ssh/<host>`) and only ever shown
masked (`eyJh…sUd0`).

## Project layout

```text
index.js              package root entry (marketplace main row; kb/safe are their own rows)
rows/                 component modules (no longer profile-row entries)
  market/             marketplace: 15 tools + skills + login-card bridge
  safe/               safe-box: 7 tools (per-host SSH passwords)
  kb/                 knowledge base: reserved placeholder (registers nothing)
lib/                  pure Node implementation, zero host imports, unit-testable standalone
  client.js           main-site API client (envelope & error prefixes match the wire protocol)
  crypto.js sealed.js keystore.js   crypto trio (byte-fixture verified)
  pipeline.js chain.js kms.js       download pipeline / on-chain publish / OpenBao KMS
  sdk.js              encrypted data-API call SDK
  format.js           output formatting (character-identical to the official client)
  tools.js            13 marketplace tool definitions
  dsbox-client.js dsbox-tools.js    DSBox API & 6 tools
  secure-usage.js ssh-exec.js cli-session.js  SSH orchestration (root direct or auto-sudo) + CLI session guard
  analysis.js workspace.js          inspection / SQLite analysis / ledger
  token-store.js oauth.js           credential records / Casdoor PKCE
  lib-client.js lib-tools.js        KB client & tools (dormant until the component ships)
  browser.js web-api.js skills.js   login-card bundle / local bridge / skill provider
skills/               bundled skills (market/login/search/safe/usage/article)
locale/  rows/*/locale/  copy (package-level + per-row)
docs/  test/  scripts/  manuals & hero art / 289 unit tests / host stubs
cordis.patch.yml      three rows (dianshu=d market UI, dianshu-lib, dianshu-safebox)
```

## Security & privacy

- The main-site token and per-host SSH passwords live in the DSH
  credential system (`dianshu/token`, `dianshu/ssh/<host>`). Logs, chat
  and tool output only ever show masks (`eyJh…sUd0`).
- Downloads, decryption, inspection and SQL analysis run entirely on
  your machine; the plugin uploads no data content.
- Server-side commands go through an allow-list with a destructive-command
  deny-list backstop; writes require explicit confirm.
- Sign-in credentials only ever move between the local loopback and
  official domains — no third-party relay.

## Development

```bash
npm install
npm test        # 289 tests, zero third-party test framework (node:test)
```

Testing philosophy: crypto / sealing / signing paths are regression-
tested against **real byte fixtures** (`test/fixtures/vectors.json`);
everything else is stub-driven behavior testing (fake fetch / spawn /
React) that never touches the real network. `scripts/test-host-setup.mjs`
provides host package stubs so the repo tests fully on machines without
DSH installed. Endpoint behavior is verified against the production
protocol one by one.

## Versioning

See [CHANGELOG.md](./CHANGELOG.md) (Keep a Changelog + SemVer).
Manual: [docs/USAGE.en.md](./docs/USAGE.en.md) ([中文](./docs/USAGE.md)).

## Related

- [Dianshu data platform](https://dianshudata.com) — the marketplace site this plugin targets (top nav includes the Data Safe-box and Data Tokens entries).
- [DeepSeek Harness](https://dsh.so) — the host runtime.

## License

MIT — see [LICENSE](./LICENSE).
