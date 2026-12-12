# AWS feature: Cloudflare Workers Free plan compatibility

Status: **COMPATIBLE**, measured 2026-12-12 against the Cloudflare documentation as returned by a
web search that day. Nothing was deployed and no plan change or spending is needed.

## 1. Limits (Workers Free)

| Limit | Value | Source |
| --- | --- | --- |
| Static asset files per Worker version | 20,000 | [Workers limits](https://developers.cloudflare.com/workers/platform/limits/), [changelog](https://developers.cloudflare.com/changelog/post/2025-09-02-increased-static-asset-limits/) (the 100,000 increase is for paid plans) |
| Size of one static asset file | 25 MiB | same |
| Worker script size | 3 MB compressed (gzip) on the limits page; a later changelog says the compressed check was removed and only 64 MiB uncompressed counts | [Workers limits](https://developers.cloudflare.com/workers/platform/limits/), [changelog](https://developers.cloudflare.com/changelog/post/2026-09-04-increased-worker-size-limit/) |

The two sources about script size disagree. The check below uses the stricter figure (3 MB
compressed), so it holds either way. The live pages were not opened in a browser, only reached
through search results, so re-check them before a deploy.

## 2. Measured sizes

| Item | Measured | Limit | Result |
| --- | --- | --- | --- |
| API Worker, `apps/worker/dist/index.js` | 619,722 B raw, 144,739 B gzip | 3 MB gzip (stricter reading) | about 5% of the limit |
| Static asset files in `apps/web/dist` | 36 files | 20,000 | well under |
| Largest static asset, `assets/app-*.js` | 1,401,164 B | 25 MiB | about 5% of the limit |
| Whole `apps/web/dist` | about 2.4 MB on disk | no total limit published for static assets | n/a |

The API Worker does not contain icon data. The icon SVG data (542 KB raw, 159 KB gzip) lives in the
static application bundle, which the Worker only serves. The Worker uses a 3 KB icon key index. The
bundle split is documented in `docs/audits/AWS_BUNDLE_SPLIT.md`.

The figures above were taken before the legend and PDF work was merged; re-measure with
`npm run web:build && npm run worker:build` after it lands. The legend adds no dependency and no
new static file beyond the application bundle.

## 3. Other free-plan points

- **Requests and CPU:** static assets are served without Worker invocations; only the three `/api/*`
  routes run the Worker. The AWS feature adds no API route and no server work except a longer
  prompt for AWS requests. The existing per-IP and site-wide rate limiting is unchanged.
- **No paid services:** no AWS infrastructure, paid API, paid dependency, storage, database or
  hosting is introduced. No new npm dependency was added by the AWS work.
- **Deployment:** not performed. `scripts/deploy-web.mjs` also refuses a real deploy while icon
  redistribution is unapproved (see `AWS_LICENSING_DECISION.md`).
