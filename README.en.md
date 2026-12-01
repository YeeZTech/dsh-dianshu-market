# dsh-dianshu-market

> [中文](./README.md) | English

A DeepSeek Harness (DSH) plugin for the **Dianshu data platform**
(dianshudata.com) — browse and search datasets, review orders and wallet,
download and **locally decrypt** sealed data files, call purchased data
APIs end-to-end, and profile/analyze data with a built-in read-only SQLite;
plus a **Data Safe-box** component (dsbox billing, bills, dv security
domains) and secure controlled usage (orchestrating the official data-usage CLI
on your own server).

A pure Node host plugin: no extra services, no MCP config, no Python.
Install, sign in, talk. The crypto pipeline is byte-for-byte verified with
real fixtures for exact wire compatibility with the live site.

## Highlights

- **Zero-copy sign-in**: a browser button on the plugin page (or just say
  "log into Dianshu") opens your local browser; the credential comes back
  automatically via cookie → localStorage → Casdoor auth-code (PKCE)
  fallbacks, verified before saving, rolled back on failure.
- **Local decryption**: sealed files (ECDH + AES-CMAC KDF + AES-GCM blocks)
  stream-decrypt on your machine; on-chain publish status is polled
  automatically.
- **Data API calls**: encrypted params, signing and response decryption are
  fully automatic; full results are returned and archived under `api-data/`.
- **Analysis trio**: file profiling → in-memory SQLite (read-only SQL) →
  download ledger.
- **Server orchestration with guardrails**: the SSH password only ever
  enters the subprocess environment/stdin (askpass), never argv, logs or
  chat; machine-destroying commands are denied; dv writes need explicit
  confirmation.

## Requirements

- DeepSeek Harness ≥ 0.2 (desktop or web)
- Node.js ≥ 20
- Optional: Google Chrome or Microsoft Edge (for automated sign-in)

## Quick start

1. **Install** — search "Dianshu Data Marketplace" in the DSH plugin
   market (once published); or install from this checkout via Settings → Plugins →
   install from local directory; or from source: `git clone`, run
   `npm install` (pulls the single runtime dependency playwright-core,
   which only launches your installed browser — no browser binaries are
   downloaded), then install from the local directory.
2. **Sign in** — fully automated since 0.5.0, nothing to copy:
   - **Plugin page card**: Settings → Plugins → Dianshu Data
     Marketplace → "Sign in with browser (recommended)". A Dianshu
     window opens; sign in there (WeChat QR or password) and the
     credential is captured, verified and bound automatically.
   - Or just tell the assistant "sign me in"
     (`dianshu_login action="browser"` — same pipeline: local browser
     window, credential captured automatically).
   - Fallback: log in to https://dianshudata.com, copy the `token`
     from DevTools → Local Storage and say "sign me in to Dianshu,
     token is …" (store-then-verify, auto-rollback on failure).
3. **Use it** — just ask:
   - "Any medical imaging datasets on Dianshu?" → `dianshu_search`
   - "My balance and recent spending" → `dianshu_account` + `dianshu_transactions`
   - "Which data APIs did I buy? How do I call the third?" → `dianshu_apis`
   - "Call this API for me" → `dianshu_call_api`; "download & decrypt order TC…" → `dianshu_download`
   - "Profile this file / which column has the most nulls?" → `dianshu_data_inspect` + `dianshu_data_analyze`

Full manual: [docs/USAGE.en.md](./docs/USAGE.en.md) ([中文](./docs/USAGE.md)).

## Tools

| Tool | Purpose | Login |
| --- | --- | --- |
| `dianshu_login` | automated browser sign-in / bind token / check status / sign out | action |
| `dianshu_account` | profile + wallet balance | required |
| `dianshu_transactions` | wallet history (paged) | required |
| `dianshu_search` | market search / homepage picks / my datasets | picks are public |
| `dianshu_dataset` | dataset detail (seller, price, format, URL) | required |
| `dianshu_orders` | orders; `downloadableOnly` for products | required |
| `dianshu_apis` | purchased data APIs, list or parameter detail | required |
| `dianshu_call_api` | call a purchased data API (encrypted channel, automatic) | required |
| `dianshu_download` | download & decrypt a purchased dataset file | required |
| `dianshu_data_inspect` | profile a local data file (format/columns/preview) | no |
| `dianshu_data_analyze` | run read-only SQL over local files (in-memory SQLite) | no |
| `dianshu_workspace` | download ledger and workspace management | no |
| `dianshu_secure_usage` | secure controlled usage: orchestrate the official dianshu CLI on your server (health/install/login/orders/download) | yes (SSH) |

### Data safe-box component `dianshu-safebox` (v0.8.0)

| Tool | What it does | Login |
| --- | --- | --- |
| `dsbox_account` | safe-box balance / arrears / profile summary | yes (shared main-site token) |
| `dsbox_records` | billing records paging + payment detail | yes |
| `dsbox_order` | order check / apply-file listing | yes |
| `dsbox_bill` | monthly bill PDF saved locally | yes |
| `dsbox_dv` | dv domains/instances/audits on the command server (writes need confirm; two-phase login; apt install) | SSH password |
| `dsbox_config` | channel readiness / store the SSH password (never echoed) | — |

`dianshu-lib` (knowledge base) is a reserved row: the official test
environment is not finalized; activation registers nothing, safe to disable.

## Configuration (Settings → Plugins → this plugin)

| Field | Default | Notes |
| --- | --- | --- |
| `apiUrl` | `https://api.dianshudata.com` | API base (staging override) |
| `outputDir` | `~/Downloads/dianshu-market` | default folder for downloads & data files |
| `requestTimeoutMs` | `30000` | per-request timeout |
| `helperPage` | `false` | experimental helper-page loopback login |
| `apiDataKeep` | `true` | archive call_api results under `<outputDir>/api-data/` |
| `downloadPollTimeoutMs` | `600000` | max wait for the on-chain sealed key |
| `libBaseUrl` | `https://test-lib.dianshudata.com` | knowledge-base site (reserved) |
| `dsboxApiUrl` | `https://dsbox-api.dianshudata.com` | safe-box API base |
| `dsboxCmdHost` | (empty) | SSH target for the command server, e.g. `ubuntu@10.10.10.52` |
| `dsboxCmdUser` | `ubuntu` | login user when `dsboxCmdHost` has no `user@` |

All fields are volatile — changes apply instantly without a plugin restart.
Tokens never enter config: they live in the DSH credential store as separate
records (`dianshu/token`, `dianshu/sshPassword`) and are never echoed in
logs or chat.

## Project layout

```text
index.js              entry; the only file importing host packages
lib/                  pure Node, zero host imports, standalone-testable
  client.js format.js             main-site API + wire-faithful formatters
  crypto.js sealed.js keystore.js crypto core (byte-level fixtures)
  pipeline.js chain.js kms.js     download pipeline / chain / OpenBao KMS
  sdk.js                          encrypted data-API SDK
  tools.js                        13 marketplace tools
  dsbox-client.js dsbox-tools.js  safe-box API + 6 tools
  secure-usage.js ssh-exec.js     SSH channel for the official CLIs
  analysis.js workspace.js        profiling / SQLite analysis / ledger
  token-store.js oauth.js         credential records / Casdoor PKCE
  browser.js web-api.js skills.js sign-in card / local bridge / skills
skills/  locale/  docs/  test/  scripts/
cordis.patch.yml      one package = three rows (dianshu-data /
                      dianshu-safebox / dianshu-lib)
```

## Security & privacy

- Tokens and the SSH password live in the DSH credential store as separate
  records (`dianshu/token`, `dianshu/sshPassword`); logs, chat and tool
  output only ever show a masked form (`eyJh…sUd0`).
- Downloads, decryption, profiling and SQL all run on your machine; the
  plugin uploads no data content.
- Server-side commands go through a read-only allow-list with a
  deny-list backstop; writes require explicit confirmation.

## Development

```bash
npm install
npm test        # 289 unit tests, zero third-party test deps (node:test)
```

Crypto/sealed/signing paths are diff-tested against real byte fixtures
byte fixtures (`test/fixtures/vectors.json`);
everything else is stub-driven (fake fetch/spawn/React) and never touches
the network. `scripts/test-host-setup.mjs` stubs the host packages so the
suite runs on machines without DSH installed.

## Versioning

See [CHANGELOG.md](./CHANGELOG.md) (Keep a Changelog + SemVer). Manual:
[docs/USAGE.en.md](./docs/USAGE.en.md).

## Related

- [Dianshu Data Platform](https://dianshudata.com): the marketplace site
  this plugin connects to.
- [DeepSeek Harness](https://dsh.so): the host runtime.

## License

MIT — see [LICENSE](./LICENSE).
