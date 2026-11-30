# Production LLM integration audit: "Convert to Instructions" on app.archflow-ai.workers.dev

Date: 2026-11-30. Mode: read-only. No code, workflow, configuration or secret was changed; no
commit, push or deployment was made. No API key value was read into this report: `.env.local`
was inspected for variable names only.

**Verdict: NO-GO today.** The deployed site cannot run the feature: production is an
assets-only Worker with no server code, so `POST /api/instructions` does not exist there. The
feature can be made to work with a small, additive change (a Worker entry point that reuses the
existing handler unchanged in behaviour). That change is **GO to implement**, once the owner
approves the work, sets three Worker secrets, and the Free plan CPU limit is confirmed to be
sufficient (or the account is on Workers Paid). See [Verdict](#8-verdict).

Legend used below: **[repo]** = proven from the repository or a live request made during this
audit; **[docs]** = Cloudflare or provider documentation; **[assumption]** = not verified, with
how to verify it.

> **Update 2026-11-30: implemented (not yet deployed).** The architecture below was approved
> and implemented. Sections 0.1-0.6 record what was built, how it was verified, and the exact
> deployment sequence. Sections 1-8 are the original audit, kept unchanged as the record of the
> starting point.

## 0. Implementation results

### 0.1 What changed

| File | Change |
|---|---|
| `apps/worker/src/worker.ts` (new) | `createWorker()`: routes non-`/api/*` requests to the `ASSETS` binding; `POST /api/instructions` runs the request checks and rate limits, then the shared `handleInstructionsRequest`. No LLM, prompt, schema or validation code of its own. |
| `apps/worker/src/index.ts` (new) | Worker entry point. The prompt library comes from the build (`__ARCHFLOW_PROMPT_LIBRARY__`). |
| `apps/worker/build.mjs` (new) | Loads and checks the prompt library in Node, refuses unrecorded prompt edits, and embeds the library. Bundles with esbuild (already a dependency) into `apps/worker/dist/index.js` (about 100 KB) and refuses `eval` and `new Function`. |
| `apps/worker/package.json` (new) | Workspace `@archflow/worker`, depending on `@archflow/llm-instructions`. The lockfile gains only the workspace link. |
| `apps/worker/test/worker.test.ts` (new) | 32 tests; see 0.3. |
| `packages/llm-instructions/src/prompts.ts` | `PROMPTS_DIR` no longer throws where modules have no file URL (Worker). Behaviour in Node is unchanged. |
| `wrangler.jsonc` | Adds `main`, `no_bundle`, `nodejs_compat`, `assets.binding`, `run_worker_first: ["/api/*"]`, `vars` and the two `ratelimits` bindings. Static asset settings are unchanged. |
| `scripts/deploy-web.mjs` | Always builds the Worker before `wrangler deploy`, including with `--skip-build`. |
| `.github/workflows/ci.yml` | New step in the engine job (ubuntu): `npm run deploy -- --skip-build --dry-run`. |
| `package.json` | Script `worker:build`. |
| `.gitignore` | `.dev.vars*` (local wrangler secrets). |
| `CLAUDE.md`, `WEB_APP.md`, `DEPLOYMENT.md`, `serve-web.mjs` comment | Describe the production endpoint. |

There are **no new npm dependencies**. Wrangler stays `npx wrangler@4.168.0`, as before.

### 0.2 Abuse protection (beyond Origin)

All of these run before any provider is called (`apps/worker/src/worker.ts`):

1. **Path and method:** only `POST /api/instructions`. Other `/api/*` paths return 404;
   `/api/instructions/stats` is local-only.
2. **Host and Origin:**
   - The request URL origin must equal `ARCHFLOW_ALLOWED_ORIGIN`, so other host names such as
     preview URLs are refused.
   - `Origin` is required and must match. A missing Origin is refused.
   - `Sec-Fetch-Site`, when sent, must be `same-origin`.
3. **`application/json` only.** Other sites' requests would need a CORS preflight, which is
   never answered (no CORS headers are ever sent).
4. **Rate limits** (Workers Rate Limiting bindings):
   - `AI_IP_LIMIT`: 5 requests per 60 s per `CF-Connecting-IP`.
   - `AI_GLOBAL_LIMIT`: 30 requests per 60 s for the whole site.

   Limited requests get 429 with `Retry-After: 60`. **The endpoint fails closed:** without
   either binding, it answers 503 and calls no provider.
5. **Body cap:** 4 KB, from `Content-Length` and enforced again while the stream is read.
   After that, the package's 3-300 character one-line rule applies.
6. **Cost ceiling:** the per-minute limits bound the worst case at 30 conversions per minute
   site-wide. Each conversion makes at most 3 provider calls, one per provider, with no retries.
   The **hard** ceiling is a spend or usage cap in each provider console (owner action, step 5
   in 0.5).

Limitation: the rate limit binding counts per Cloudflare location and is eventually consistent
[docs], so treat the limits as approximate. A determined scripted client can forge `Origin`;
the rate limits and the provider caps are what bound it.

### 0.3 Verification

| Check | Result |
|---|---|
| Worker unit tests (`apps/worker/test/worker.test.ts`) | **PASS 32/32** |
| Full suite `npm run ci` (typecheck, lint, unit + browser tests, licences) | **PASS**: 52 test files passed, 1 skipped (`eval-live.test.ts`, manual live evaluation, by design); 848 tests passed, 1 skipped; typecheck and lint clean; licences OK (287 packages); prompt manifest up to date (1.4.0) |
| `npm run deploy -- --skip-build --dry-run` (wrangler 4.168.0) | **PASS**: 31 asset files, Worker 100 KiB (28 KiB gzip), bindings `AI_IP_LIMIT`, `AI_GLOBAL_LIMIT`, `ASSETS`, 7 vars; nothing published |
| Real Workers runtime (`wrangler dev`, workerd, local; `.env*` loading disabled, no keys) | **PASS**, see below |

Real-runtime probes (`wrangler dev`, local, no provider keys, so no provider could be called):

| Request | Result |
|---|---|
| `GET /` | 200, `index.html` from static assets, with the `_headers` CSP |
| `GET /assets/app-*.js` | 200, `Cache-Control: public, max-age=31536000, immutable` (static) |
| `GET /nope` | 404, the site's `404.html` (static) |
| `GET /api/instructions` | 405 JSON |
| `GET /api/instructions/stats` | 404 JSON |
| `POST` without `Origin` / with another `Origin` / `Sec-Fetch-Site: cross-site` | 403 |
| `POST` with `text/plain` | 415 |
| `POST` with 5 KB body | 413 |
| `POST {}` | 400 `input.invalid` |
| `POST` valid line, no keys | 503 `llm.not_configured`, with the public message |
| 6th request within a minute from one IP | 429 `llm.rate_limited` |

This shows that the bundled module loads in workerd (`node:*` imports under `nodejs_compat`,
the embedded library), and that normal frontend routes are still served by Static Assets.

The Worker tests cover the following. Every provider call is mocked through an injected or
stubbed `fetch`; no test calls a real provider.

- **Routing:** non-API paths go to `ASSETS` untouched; unknown `/api/*` returns 404;
  POST only; API security headers.
- **Validation:** 10 refusal cases (Origin, Sec-Fetch-Site, host, type, size, JSON, extra
  field, too short, too long), each with zero provider calls; a streamed body without
  `Content-Length` is capped; a missing allowed origin returns 503.
- **Rate limits:** the 6th request from an IP returns 429 while another IP passes; the
  site-wide cap; a limited request makes no provider call and sends `Retry-After`; fails
  closed without either binding.
- **Mocked conversions:**
  - success, with the key only in the `Authorization` header and absent from the body,
    headers and logs, and the prompt absent from the log;
  - failover gemini (500) → groq (429) → nvidia (ok), in order;
  - a missing key skips that provider;
  - all providers failing returns 502;
  - a hung provider returns 504;
  - no keys returns 503 with no setup hints;
  - an invalid reply is rejected by the shared schema, and the next provider is used.
- **Prompt version integrity:**
  - The embedded library equals the manifest: same file list, each SHA-256 equal to the
    manifest and to the file on disk, `promptVersion` equal, no modified files.
  - The build refuses an unrecorded prompt edit.
  - The bundle contains no `eval`, no `new Function` and no key-shaped strings.
  - The built bundle runs end to end (mocked fetch), and the reply's `promptVersion` equals
    the embedded one.
- **Config:** `wrangler.jsonc` points at the bundle, routes only `/api/*` to it, sets
  `nodejs_compat`, and contains no `*_API_KEY`.

### 0.4 Exact Cloudflare configuration

**Secrets.** The owner sets these in the Cloudflare account `cd9e6a7f…`, Worker `app`. They
must never go in Git, GitHub secrets or CI.

| Secret | Needed | Command (prompts for the value; never paste it in chat) |
|---|---|---|
| `GEMINI_API_KEY` | at least one of the three; first in failover | `npx wrangler@4.168.0 secret put GEMINI_API_KEY` |
| `GROQ_API_KEY` | recommended (fallback 1) | `npx wrangler@4.168.0 secret put GROQ_API_KEY` |
| `NVIDIA_API_KEY` | recommended (fallback 2) | `npx wrangler@4.168.0 secret put NVIDIA_API_KEY` |

Alternative: Dashboard → Workers & Pages → `app` → Settings → Variables and Secrets → Add →
type **Secret**.

**Non-secret configuration** is already in `wrangler.jsonc` and versioned. Every deploy
overwrites dashboard edits of these, so change them only in Git.

| Name | Value |
|---|---|
| `ARCHFLOW_ALLOWED_ORIGIN` | `https://app.archflow-ai.workers.dev` |
| `LLM_PROVIDER` | `failover` |
| `LLM_PROVIDER_ORDER` | `gemini,groq,nvidia` |
| `GEMINI_MODEL` | `gemini-3.6-flash` |
| `GROQ_MODEL` | `openai/gpt-oss-120b` |
| `NVIDIA_MODEL` | `nvidia/nemotron-3.5-lightning-30b-a3b` |
| `ARCHFLOW_LLM_TIMEOUT_MS` | `25000` |
| Binding `AI_IP_LIMIT` | Rate limit, namespace 7101, 5 per 60 s |
| Binding `AI_GLOBAL_LIMIT` | Rate limit, namespace 7102, 30 per 60 s |
| Binding `ASSETS` | Static assets (`apps/web/dist`) |
| Flag | `nodejs_compat` |

The model values are the same as the local `.env.local`. The deploy token needs no change: the
current Workers token covers the script, vars, secrets and bindings. [assumption] Verify this on
the first deploy; a permission error would name the missing permission.

### 0.5 First deployment and secret sequence

Secrets can only be added to a Worker that already has a script, so the order is:

1. **Commit and push** (owner OK). CI runs all tests and the new dry-run step.
2. **Approve the Deploy job** in GitHub (environment `production`). This uploads the site and
   the Worker.
   - The site works exactly as before.
   - "Convert to Instructions" answers 503 "not configured", because no keys are set yet.
   - The live smoke test passes; it never calls the API with a valid prompt.
3. **Set the secrets** from a PC logged in to the ArchFlow account (`npx wrangler login`, then
   `npx wrangler whoami` shows `cd9e6a7f…`):
   ```bash
   npx wrangler@4.168.0 secret put GEMINI_API_KEY
   npx wrangler@4.168.0 secret put GROQ_API_KEY
   npx wrangler@4.168.0 secret put NVIDIA_API_KEY
   ```
   - Each command prompts for the value and creates a new Worker version at once. No redeploy
     is needed.
   - Do not create a `.dev.vars` with real keys.
4. **Check once by hand** on https://app.archflow-ai.workers.dev:
   - Type a line, then click Convert to Instructions.
   - The status names the provider, the model and the prompt version (`prompt 1.4.0`).
   - This is the only real provider call in the whole process.
5. **Set provider spend or usage caps** in the Gemini, Groq and NVIDIA consoles.
6. **Check CPU time** in Workers & Pages → `app` → Metrics after a few conversions. If the
   requests exceed the Free plan's 10 ms CPU limit (error 1102), move to Workers Paid. The
   library is pre-parsed at build time to keep CPU low.

Rollback: Workers & Pages → `app` → Deployments → roll back to the previous version. To switch
the AI off without a rollback, delete the three secrets: the endpoint then answers 503 and the
site keeps working.

### 0.6 Limitations

- **The real-provider path is not exercised in production until step 4.** By design no test
  calls a paid API. The provider request format is unchanged and already in use locally.
- **CPU time on the Free plan** is not measured yet (step 6).
- **Gemini location restrictions** may produce HTTP 400 for some users' Cloudflare locations.
  Failover to Groq and NVIDIA handles it; it shows in the attempts as `gemini: HTTP error`.
- **The rate limits are approximate:** per location and eventually consistent.
- **`request.signal` client-abort propagation** depends on the Workers runtime. If it is not
  propagated, an abandoned conversion runs to its timeout, which is still bounded at
  3 × 25 s.
- **`wrangler dev` reads `.env` and `.env.local` by default.** For a local Worker run without
  real keys, set `CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV=false`, as this verification did.

---

## 1. Current local vs production architecture

### Local (`npm run web:serve`) - works

```
browser (apps/web, CSP connect-src 'self')
  └─ POST /api/instructions  {"prompt": "..."}       same origin, credentials: "omit"
       scripts/serve-web.mjs (Node http server, 127.0.0.1 only)
         ├─ host / origin / content-type / 4 KB body / 1-at-a-time / 30 per 10 min checks
         ├─ readLlmConfig(.env.local + process.env)
         └─ handleInstructionsRequest()          packages/llm-instructions/src/handler.ts
              ├─ readPrompt (3-300 chars, one line)
              ├─ composePrompt(defaultPromptLibrary())   prompts read from disk with node:fs
              └─ convertToInstructions()          failover gemini → groq → nvidia, fetch()
                   └─ validateScenario (zod/mini) → renderInstructions
```

- [repo] `scripts/serve-web.mjs` serves `apps/web/dist`, applies `dist/_headers` itself, and
  routes `/api/instructions` and `/api/instructions/stats` to `apiHandler`.
- [repo] `.env.local` (git-ignored, confirmed with `git check-ignore`) defines only these names:
  `LLM_PROVIDER`, `LLM_PROVIDER_ORDER`, `GEMINI_API_KEY`, `GEMINI_MODEL`, `GROQ_API_KEY`,
  `GROQ_MODEL`, `NVIDIA_API_KEY`, `NVIDIA_MODEL`. `ARCHFLOW_LLM_TIMEOUT_MS` is optional and unset.
- [repo] Failover (`client.ts`): one attempt per provider in order, per-attempt timeout
  (default 30 s, `AbortController`), first reply that passes `validateScenario` wins. Outcomes
  are classified (`rate_limited`, `auth_rejected`, `timeout`, ...). Keys are redacted from every
  message, and the browser receives an allow-listed body only.

### Production (`app.archflow-ai.workers.dev`) - does not work

```
browser ── GET  /            → Workers Static Assets (apps/web/dist)       200
        └─ POST /api/instructions → no Worker script, no matching asset   405
```

- [repo] `wrangler.jsonc` has `name`, `account_id`, `compatibility_date` and `assets` only: no
  `main`, no `compatibility_flags`, no `vars`, no bindings. Its own comment says "No Worker
  script: every request is served from apps/web/dist".
- [repo, live] Measured during this audit: `POST /api/instructions` → **405**,
  `GET /api/instructions` → **404**.
- [repo] The browser already handles this: `apps/web/src/ai.ts` maps 404/405/501 to the message
  "AI conversion is not available on this site: it needs the local server...".

## 2. Exact reason production does not work

1. **There is no server code in production.** [repo] Only `scripts/serve-web.mjs` (a Node HTTP
   server) mounts the handler, and it is not deployed. Cloudflare Static Assets without a Worker
   script answer a non-asset `POST` with 405. [docs]
2. **The provider keys are not in production.** [repo] They exist only in the local
   `.env.local`. No Worker secrets exist (none are configured or referenced anywhere).
3. **The LLM package cannot be bundled into a Worker unchanged.** [repo]
   `packages/llm-instructions/src/prompts.ts` does two things that need adapting:
   - `PROMPTS_DIR = fileURLToPath(new URL("../prompts/", import.meta.url))` runs when the module
     loads.
   - `loadPromptLibrary()` reads the 14 prompt files (about 68 KB) with `readFileSync`.

   A Worker has no project files on disk, so the prompt library must be embedded into the
   bundle at build time.
4. **`node:crypto` needs a flag.** [repo] `createHash` is used by `promptHash` and
   `scenarioId`. Workers provide `node:crypto` only with the `nodejs_compat` compatibility flag.
   [docs]

Nothing else blocks it:

- [repo] The provider calls are plain `fetch` with JSON bodies, `AbortController` and
  `setTimeout`, all of which exist in Workers.
- [repo] `zod/mini` works in Workers. Zod's eval probe already skips itself when `navigator.userAgent` contains
  "Cloudflare" (`node_modules/zod/v4/core/util.js`).

## 3. Gemini, Groq and NVIDIA compatibility with Cloudflare Workers

| Provider | Endpoint (from `config.ts`) | Workers compatible | Notes |
|---|---|---|---|
| Gemini | `https://generativelanguage.googleapis.com/v1beta/openai/chat/completions` | Yes, HTTPS `fetch` + Bearer | **Risk:** the Gemini API refuses some caller locations ("User location is not supported", HTTP 400). Worker requests leave from the Cloudflare location nearest the user, so some users may hit this. [assumption] The existing failover classifies it as `http_error` and moves on to Groq, so it degrades rather than breaks. |
| Groq | `https://api.groq.com/openai/v1/chat/completions` | Yes | None known. |
| NVIDIA | `https://integrate.api.nvidia.com/v1/chat/completions` | Yes | None known. |

- [docs] Subrequests: at most 3 provider calls per request, far below the per-request
  subrequest limit (50 on Free).
- [docs] Waiting on `fetch` does not count as CPU time. The 3 × 30 s worst case (90 s wall time)
  is allowed while the client stays connected.

## 4. Recommended minimal-change architecture

Keep the static site exactly as it is. Add one small Worker script that answers only `/api/*`,
and reuse `readLlmConfig`, `handleInstructionsRequest`, `convertToInstructions`, the prompt
library and the schema unchanged.

```
browser ── GET  /, /assets/*  → Static Assets (unchanged, free, _headers apply)
        └─ POST /api/instructions → Worker apps/worker/src/index.ts (new, ~100 lines)
              ├─ same checks as serve-web.mjs: method, content-type, 4 KB body, Host and
              │   Origin = https://app.archflow-ai.workers.dev, rate limit
              ├─ readLlmConfig(env)                       ← Worker secrets + vars
              └─ handleInstructionsRequest(body, {config, signal: request.signal,
                                                   library: embeddedPromptLibrary})
```

### Changes (all additive or small)

1. **Make the prompt library loadable without a file system** (`prompts.ts`).
   - Split `loadPromptLibrary(root)` into a pure `buildPromptLibrary(read: (path) => string)`
     and the existing Node wrapper, which keeps the same behaviour.
   - Compute `PROMPTS_DIR` lazily inside the Node wrapper.
   - For the Worker, `build.mjs` (esbuild, already a dependency) embeds the 14 files as a
     `{path: text}` map and passes it to `buildPromptLibrary`. The manifest version and hash
     checks still run, so the deployed prompt version is traceable exactly as it is locally.
2. **Worker entry** `apps/worker/src/index.ts`.
   - It is the `fetch` handler, a port of `apiHandler` from `scripts/serve-web.mjs`.
   - It sets the response headers itself: `Content-Type: application/json`,
     `Cache-Control: no-store`, `X-Content-Type-Options: nosniff`, and
     `Content-Security-Policy: default-src 'none'; frame-ancestors 'none'`. `_headers` applies
     to asset responses only. [docs]
   - It drops or protects `/api/instructions/stats`. The counts are per isolate in Workers, so
     they are of little use, and it should not be public.
3. **`wrangler.jsonc`**:
   ```jsonc
   "main": "apps/worker/dist/index.js",
   "compatibility_flags": ["nodejs_compat"],
   "assets": { "directory": "./apps/web/dist", "run_worker_first": ["/api/*"], ... },
   "vars": { "LLM_PROVIDER": "failover", "LLM_PROVIDER_ORDER": "gemini,groq,nvidia",
             "GEMINI_MODEL": "...", "GROQ_MODEL": "...", "NVIDIA_MODEL": "..." },
   "ratelimits": [{ "name": "AI_LIMIT", "namespace_id": "1001",
                    "simple": { "limit": 5, "period": 60 } }]
   ```
   - `run_worker_first: ["/api/*"]` keeps every other request on free static serving, so the
     Worker is invoked, and billed, only for AI calls. [docs]
   - Set the model `vars` to the same model names as `.env.local`. These names are not secret.
4. **Rate limiting.** The `busy` flag and 30-per-10-min counter in `serve-web.mjs` live in one
   process. In Workers each isolate has its own memory, so they would not hold.
   - Use the Workers Rate Limiting binding (`AI_LIMIT`), keyed by client IP, e.g.
     `CF-Connecting-IP`. [docs]
   - Also cap the total with a per-provider spending limit in each provider console. This is
     the only hard cost ceiling.
5. **Deploy scripts.**
   - `scripts/deploy-web.mjs` also builds the Worker bundle (or CI uploads it as an artifact
     next to `archflow-web-dist`).
   - Its URL check stays the same.
6. **Docs.** Update `CLAUDE.md`, `DEPLOYMENT.md` and `WEB_APP.md`. They currently state that
   the production build has no endpoint.

Not needed: no new npm dependency, no change to the browser bundle or to the CSP (`connect-src
'self'` already allows the call), and no change to the reply schema, prompts or failover.

### Rejected alternatives

| Alternative | Why not |
|---|---|
| Call providers from the browser | Exposes keys; violates the server-side-key rule. |
| Separate API Worker on another hostname | Needs CORS and a CSP change; same-origin is simpler and safer. |
| Cloudflare Pages Functions | The site is already on Workers Static Assets; moving platforms is a redesign. |
| `node:fs` in Workers | Workers' `node:fs` does not see project files; build-time embedding is deterministic. |

## 5. Cloudflare secrets and non-secret variables

The names are exactly those that `readLlmConfig` already reads, so no code change is needed for
configuration.

### Worker secrets (encrypted; set by the owner, never in Git or CI logs)

| Name | Required | Set with |
|---|---|---|
| `GEMINI_API_KEY` | yes (first in failover) | `npx wrangler@4.168.0 secret put GEMINI_API_KEY` (prompts for the value) |
| `GROQ_API_KEY` | recommended (fallback) | same, `GROQ_API_KEY` |
| `NVIDIA_API_KEY` | recommended (fallback) | same, `NVIDIA_API_KEY` |

- A provider whose key or model is missing is skipped. [repo] At least one provider is
  required, or the endpoint answers `503 llm.not_configured`.
- Secrets survive `wrangler deploy`, so CI never needs the provider keys. [docs]
- Do not add them as GitHub secrets.
- **Order matters:** secrets can only be put on an existing Worker script. Run `secret put`
  after the first deploy that contains `main`. Until then the endpoint answers 503 with a clear
  message.

### Non-secret variables (`vars` in `wrangler.jsonc`, versioned in Git)

| Name | Value |
|---|---|
| `LLM_PROVIDER` | `failover` |
| `LLM_PROVIDER_ORDER` | `gemini,groq,nvidia` |
| `GEMINI_MODEL`, `GROQ_MODEL`, `NVIDIA_MODEL` | same model names as `.env.local` |
| `ARCHFLOW_LLM_TIMEOUT_MS` | optional; suggest `25000` |

- Values in `wrangler.jsonc` overwrite dashboard edits on every deploy. [docs] So keep them in
  Git only.

### Deploy token

- [docs] The current Workers Admin or Editor token already covers uploading a script, its vars
  and its secrets.
- [assumption] The Rate Limiting binding needs no extra token permission. Verify it on the first
  deploy; a permission error would name it.

## 6. Security considerations

- **Keys stay server-side.**
  - The keys live as Worker secrets and travel only in the `Authorization` header of the
    provider request (`client.ts`).
  - The existing `redact()` and the allow-listed response body stay in place.
  - The rule "never import `@archflow/llm-instructions` from `apps/web/src`" still holds: the
    Worker is a separate bundle.
- **Abuse and cost.** A public endpoint spends the owner's provider quota. Required controls:
  - the IP rate limit (binding);
  - same-origin checks: `Origin` must equal `https://app.archflow-ai.workers.dev` when present,
    and `Content-Type: application/json` forces a CORS preflight that is never answered;
  - the 4 KB body limit and the existing 3-300 character prompt limit;
  - provider-side spend or usage caps (owner action, the only true ceiling).

  [assumption] The Origin check does not stop scripted clients. Accept this, or add Cloudflare
  Turnstile later (out of scope; it would need a CSP change).
- **Prompt injection.** Unchanged and already handled: the user line is sent as quoted data, and
  the reply is validated by the closed schema, then by the canonical validator, before it
  reaches the engine.
- **Logging.**
  - Keep the `serve-web.mjs` policy of one line with outcome and timing, never the prompt, reply
    or keys.
  - Do not enable Workers Logs with request bodies.
- **No-network rule.** CLAUDE.md allows only the user-clicked same-origin `POST
  /api/instructions` after page load. That stays true.
- **Tests never call paid APIs.** The provider is mocked everywhere. The live smoke test sends
  only requests that are rejected before any provider call: 400, 403, 405 and 415.

## 7. Implementation plan and tests

| Step | Work | Test (all without paid API calls) |
|---|---|---|
| 1 | `buildPromptLibrary(read)` + Node wrapper in `prompts.ts` | Existing `prompts.test.ts` and `prompt-manifest --check` pass unchanged; new unit test: embedded map gives the same `composePrompt` output and `promptVersion` as the disk loader |
| 2 | `apps/worker/src/index.ts` + `build.mjs` (esbuild, ESM, `platform: neutral`, prompts embedded; refuses `eval`/`new Function` like the web build) | Unit tests call the exported `fetch(request, env)` with a mock provider `fetch`: 200 reply, 400/405/413/415, 403 bad Origin, 429 from a fake limiter, 503 without keys, and no key in any response body or header |
| 3 | `wrangler.jsonc`: `main`, `nodejs_compat`, `run_worker_first`, `vars`, `ratelimits` | `npx wrangler@4.168.0 deploy --dry-run` in CI (no upload); local `wrangler dev` with mocked keys (manual) |
| 4 | Deploy script / CI artifact for the Worker bundle | Existing deploy URL check; `smoke:live` still passes (static site unchanged) |
| 5 | Live smoke extension in `app.browser.test.ts` (or a new `api.live.test.ts`) | POST `{}` gives 400 JSON with `no-store`; GET gives 405; bad Origin gives 403. None reaches a provider |
| 6 | Owner: `wrangler secret put` × 3, provider spend caps | Manual, once: one real conversion on the live site; the result shows provider, model and prompt version |
| 7 | Docs (`CLAUDE.md`, `DEPLOYMENT.md`, `WEB_APP.md`, this file) | `npm run lint` |

Size: about 150 to 250 lines of new code and tests, plus a small refactor in `prompts.ts`. There
is no change to `apps/web/src`, because `ai.ts` already handles success and every error shape.

## 8. Verdict

**NO-GO for production today.** [repo, live] The endpoint returns 405, there is no Worker
script, and there are no secrets.

**GO to implement the plan above,** subject to:

1. Owner approval of the code change and the later deploy (deploy rule).
2. **Plan CPU limit.** [assumption, highest risk]
   - The Free plan allows 10 ms of CPU per request. [docs]
   - The cold start per isolate (parse and hash the 68 KB prompt library) plus zod validation of
     a 4000-token reply may exceed that.
   - Mitigation: precompute the library, with its hashes, at build time, so the Worker does no
     hashing at runtime.
   - Verify by measuring CPU time in the Workers dashboard after the first live conversion.
   - If it is exceeded, move to Workers Paid (30 s default CPU).
3. The owner sets at least `GEMINI_API_KEY` or another provider key as a Worker secret, and sets
   provider spend caps.
4. Accept the Gemini location risk. Failover to Groq and NVIDIA covers it.

## References

- [Workers Static Assets: routing and `run_worker_first`](https://developers.cloudflare.com/workers/static-assets/routing/)
- [Static Assets `_headers` (assets only)](https://developers.cloudflare.com/workers/static-assets/headers/)
- [Workers secrets](https://developers.cloudflare.com/workers/configuration/secrets/)
- [Environment variables (`vars`)](https://developers.cloudflare.com/workers/configuration/environment-variables/)
- [Node.js compatibility (`nodejs_compat`)](https://developers.cloudflare.com/workers/runtime-apis/nodejs/)
- [Rate Limiting binding](https://developers.cloudflare.com/workers/runtime-apis/bindings/rate-limit/)
- [Workers limits (CPU time, subrequests)](https://developers.cloudflare.com/workers/platform/limits/)
- [Gemini API available regions](https://ai.google.dev/gemini-api/docs/available-regions)
