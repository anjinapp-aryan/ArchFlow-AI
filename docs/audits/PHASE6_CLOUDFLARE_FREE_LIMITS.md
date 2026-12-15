# Phase 6: Cloudflare Free plan limits and current artefact sizes

**Date:** 2026-12-15
**Status:** read-only audit (Agent 1). No code, configuration, binding or account setting was changed. Nothing was deployed.
**Method:** official Cloudflare documentation fetched with WebFetch on 2026-12-15 (pages listed per row); artefacts built locally with `npm run worker:build` and `npm run web:build` at HEAD `726f5a6` plus the uncommitted Phase 6 working tree; sizes measured with `stat` and `gzip -9`.

## 1. Summary

- **Phase 6 local-first persistence adds zero Worker requests, zero bindings and zero bytes to the Worker.** IndexedDB lives in the browser; `packages/workspace` is not imported by `apps/worker` (its only dependency is `@archflow/llm-instructions`). The Worker build after Phase 6 is byte-identical in size to the AWS final report (618,797 B).
- Every measured artefact is far below the Free plan limits (largest ratio: Worker script at about 0.9% of 64 MiB).
- **The earlier Worker size conflict is resolved:** the current limits page states 64 MiB uncompressed and "There is no compressed size limit." The 3 MB compressed figure used as the "stricter reading" in `docs/audits/AWS_CLOUDFLARE_FREE_COMPATIBILITY.md`, `AWS_BUNDLE_SPLIT.md` and `docs/research/DEPLOYMENT_FEASIBILITY.md` is obsolete. Even against the old 3 MB figure the Worker (143,602 B gzip) used under 5%.
- A future server-side store (D1 or SQLite-backed Durable Objects) fits the Free plan for a small user base, but **every sync call would be a Worker invocation** and would share the 100,000 requests/day budget with the three AI endpoints. KV's 1,000 writes/day makes it unsuitable as a project store.

## 2. Workers Free plan (official, retrieved 2026-12-15)

Source: <https://developers.cloudflare.com/workers/platform/limits/>

| Limit                                 | Free plan                                                                  |
| ------------------------------------- | -------------------------------------------------------------------------- |
| Requests                              | 100,000 per day, reset at midnight UTC; over the limit returns Error 1027  |
| CPU time per HTTP request             | 10 ms                                                                      |
| Memory per isolate                    | 128 MB                                                                     |
| Subrequests per invocation            | 50                                                                         |
| Worker script size                    | 64 MiB uncompressed; "There is no compressed size limit."                  |
| Workers per account                   | 100                                                                        |
| Static asset files per Worker version | 20,000 (Wrangler 4.34.0 or later needed for the raised file-count limit)   |
| Individual static asset file size     | 25 MiB                                                                     |
| Environment variables per Worker      | 64 (secrets and text), each up to 5 KB                                     |

Source: <https://developers.cloudflare.com/workers/static-assets/billing-and-limitations/>

- "Requests to static assets are free and unlimited."
- Requests that invoke the Worker script are billed under Workers pricing. With `run_worker_first`, matching requests "will always invoke your Worker script"; on Free, over the request limit they "receive a 429 (Too Many Requests) response instead of falling back to static asset serving." ArchFlow routes only `/api/*` to the script (`wrangler.jsonc`), so the site keeps serving when the daily request budget is spent; only AI features fail.

## 3. Storage products (for a future server store; nothing provisioned)

### D1 (SQLite)

Sources: <https://developers.cloudflare.com/d1/platform/limits/>, <https://developers.cloudflare.com/d1/platform/pricing/>

| Limit                              | Free plan                                                    |
| ---------------------------------- | ------------------------------------------------------------ |
| Databases per account              | 10                                                           |
| Maximum database size              | 500 MB                                                       |
| Storage per account                | 5 GB total                                                   |
| Rows read                          | 5 million / day                                              |
| Rows written                       | 100,000 / day                                                |
| Queries per Worker invocation      | 50                                                           |
| Maximum string, BLOB or row size   | 2 MB (2,000,000 bytes)                                       |
| Time Travel (point-in-time restore) | 7 days                                                      |
| When a daily limit is exceeded     | queries fail with "daily limits have been exceeded" until 00:00 UTC |

The 2 MB row cap matters: a canonical document plus its scenario is usually tens of KB, but the 50-version history would have to be stored one row per version (as the Phase 6 contract already models it), never as one row per document.

### Durable Objects

Source: <https://developers.cloudflare.com/durable-objects/platform/pricing/>

| Limit               | Free plan                                                  |
| ------------------- | ---------------------------------------------------------- |
| Requests            | 100,000 / day                                              |
| Duration            | 13,000 GB-s / day                                          |
| SQLite rows read    | 5 million / day                                            |
| SQLite rows written | 100,000 / day                                              |
| SQLite stored data  | 5 GB total                                                 |
| Storage backend     | SQLite-backed only; KV-backed Durable Objects are Paid only |

### Workers KV

Source: <https://developers.cloudflare.com/kv/platform/limits/>

| Limit                    | Free plan       |
| ------------------------ | --------------- |
| Reads                    | 100,000 / day   |
| Writes to different keys | 1,000 / day     |
| Writes to the same key   | 1 per second    |
| Storage per account      | 1 GB            |
| Value size               | 25 MiB          |
| Key size                 | 512 bytes       |

1,000 writes/day is a few minutes of autosave for one active user (one write every 1.2 s debounce window). KV is rejected as a project store.

### Authentication (Cloudflare Access / Zero Trust)

Sources: <https://www.cloudflare.com/plans/zero-trust-services/>, <https://developers.cloudflare.com/workers/configuration/cloudflare-access/>

- Zero Trust Free: "$0 forever", "50 user limit", identity-provider login, customizable access policies, token authentication. mTLS is not included.
- Access can be enabled on a Worker's `workers.dev` URL and previews from the dashboard (Settings, Domains & Routes) or attached to the Worker itself. Zero Trust must be set up on the account first. This is an owner action on the production account and was not done.

## 4. Measured artefacts (2026-12-15)

Commands: `npm run worker:build`, `npm run web:build` (both succeeded; no deploy, no `--dry-run` upload).

| Artefact                                              | Measured                                        | Free limit           | Use of limit |
| ----------------------------------------------------- | ----------------------------------------------- | -------------------- | ------------ |
| API Worker `apps/worker/dist/index.js`                | 618,797 B raw (build log "604 KB"), 143,602 B gzip | 64 MiB uncompressed | about 0.9%   |
| Static asset files in `apps/web/dist`                 | 36 files, 2,355,489 B total                     | 20,000 files         | 0.18%        |
| Largest asset `assets/app-7a6e69f2a6.js`              | 1,420,365 B raw, 448,964 B gzip                 | 25 MiB per file      | about 5.4%   |
| Next largest: `engine-*.js` / `chunk-3YLZRSAI.js`     | 375,849 B / 266,803 B                           | 25 MiB per file      | under 1.5%   |
| `index.html`                                          | 64,125 B                                        | 25 MiB per file      | negligible   |

Worker build log: prompt library 1.7.0, sha256 prefix `e32fb96d7b71`. The `app-*.js` hash will change once the Phase 6 UI (`apps/web/src/workspace-*.ts`) is wired into `main.ts`; the workspace package is small (about 800 source lines today) and cannot approach the 25 MiB file limit. The Lead should re-measure after integration and record the delta.

## 5. Request budget impact of Phase 6

| Phase 6 feature                                   | Worker requests | Bindings | Spend |
| ------------------------------------------------- | --------------- | -------- | ----- |
| Projects, documents, versions, artifacts (IndexedDB) | 0            | none     | 0     |
| Autosave, recovery snapshots                      | 0               | none     | 0     |
| Cross-tab `BroadcastChannel`                      | 0 (in-browser)  | none     | 0     |
| Project bundle export/import (file download/upload) | 0             | none     | 0     |
| Static assets for the new UI                      | free, unlimited | none     | 0     |

A hypothetical D1-backed sync (contract section 8, not implemented) would cost at least one Worker request per save. With a 1,200 ms debounce, one continuously editing user could issue up to 3,000 saves/hour, so a server store would need much coarser sync (explicit save, or a minutes-long interval) and its own rate-limit binding to stay inside 100,000 requests/day shared with `/api/instructions`, `/api/explain` and `/api/assistant`.

## 6. Caveats

- Limits are quoted as the documentation stated them on 2026-12-15; Cloudflare changes them. Re-check before any provisioning.
- Deployment is currently blocked by the AWS icon redistribution gate (`scripts/deploy-web.mjs`, `docs/audits/AWS_LICENSING_DECISION.md`), independent of these limits.
- Zero spending policy: none of the storage or auth products above may be enabled without the owner's explicit approval, even on the Free plan, because enabling them changes the production account.
