# Cloudflare deployment token: permission audit

**Scope:** the API token that the GitHub Actions `deploy` job uses to publish ArchFlow AI to `https://app.archflow-ai.workers.dev` in the dedicated Cloudflare account `cd9e6a7f8d05ccfc5de8d27f3e33c53b`.

**Method:** read-only. I read the repository files and the GitHub environment settings (names only, never secret values), and checked the current Cloudflare documentation on 2026-11-30. I created no tokens or Cloudflare resources and made no deployment.

**Evidence labels:**

- **[repo]** proven by a file in this repository or by the GitHub settings.
- **[docs]** stated in Cloudflare's official documentation (links in section 4).
- **[assumption]** not proven by either. Each has a symptom and a fix in section 7.

## Summary

- The deploy is a single `wrangler deploy` of static assets: no Worker script, no routes, no storage, no secrets. **[repo]**
- The Worker `app` does not exist yet, so the first deploy **creates** it. Creating a Worker needs **Admin at the Workers product scope**; Editor cannot create Workers. **[docs]**
- After the first deploy, **Workers Editor** on the Worker `app` is enough. **[docs]**
- No zone, DNS, KV, R2, D1, Pages, Builds, Tail, Observability, Containers, user or membership permission is needed. **[repo]** + **[docs]**
- The token must be an **account-owned** API token, restricted to the dedicated account. **[docs]**
- **Current verdict: NO-GO.** No token secret is stored in the GitHub `production` environment. Everything else is ready: the CI run `46331573330` passed all four test jobs, and its deploy job is waiting for approval.

## 1. Deployment architecture

### What the repository does

| Question | Answer | Evidence |
| --- | --- | --- |
| Deployment command | `npm run deploy -- --skip-build`, which runs `node scripts/deploy-web.mjs`. That script runs `npx --yes wrangler@4.168.0 deploy` | [repo] `.github/workflows/ci.yml` (job `deploy`), `package.json`, `scripts/deploy-web.mjs` |
| Wrangler version | `4.168.0`, pinned in the script. Not an npm dependency, so absent from `package-lock.json` | [repo] `scripts/deploy-web.mjs` (`WRANGLER`) |
| Worker exists? | **No.** `wrangler.jsonc` names it `app`. The dashboard of the dedicated account shows only a Worker called `archflow-ai` (from the Git import). The first deploy creates `app` | [repo] `wrangler.jsonc`; owner's dashboard report |
| Static assets | Yes, through **Workers Static Assets** (`assets.directory: ./apps/web/dist`). There is no `main` script, so the Worker is assets-only | [repo] `wrangler.jsonc` |
| Routes or custom domains | **None.** No `routes`, `route` or custom domain in `wrangler.jsonc`. The site is served on workers.dev only | [repo] `wrangler.jsonc` |
| KV, R2, D1 or other resources | **None.** No bindings of any kind | [repo] `wrangler.jsonc` |
| Secrets or account settings | **None.** The deploy does not run `wrangler secret`. The workers.dev subdomain `archflow-ai` is a manual dashboard step, not done by the deploy | [repo] `scripts/deploy-web.mjs`, `docs/architecture/DEPLOYMENT.md` |
| Direct Cloudflare API calls in workflows | **None.** The only Cloudflare access is through wrangler | [repo] `grep CLOUDFLARE` over `.github`, `scripts`, `package.json` |
| Workers Builds APIs | **Not used.** The workflow builds and deploys itself. Workers Builds is documented as unusable here | [repo] `ci.yml` comment, `scripts/deploy-web.mjs` header |
| First vs later deploys | First deploy **creates** `app` and turns on its workers.dev URL. Later deploys **update** it | [repo] + [docs] |

### The job, in order

1. The `deploy` job runs only on a push to `main` (`if: github.event_name == 'push' && github.ref == 'refs/heads/main'`). **[repo]**
2. It runs only after `check` and `engine` pass (`needs: [check, engine]`). Both have ubuntu and Windows jobs. **[repo]**
3. It uses the GitHub environment `production`. **[repo]** The environment has these settings:
   - required reviewer `anjinapp-aryan`;
   - deployments allowed from branch `main` only;
   - `prevent_self_review: false`, so you can approve your own pushes.
4. It downloads the `apps/web/dist` that the ubuntu engine job built and tested (artifact `archflow-web-dist`). **[repo]**
5. It deploys with the environment variable `CLOUDFLARE_API_TOKEN: ${{ secrets.CLOUDFLARE_API_TOKEN }}`. If the secret is empty, it stops with an error. **[repo]**
6. The guard in `scripts/deploy-web.mjs` checks the config before deploying, and the URL after:
   - It refuses unless `name` is `app` and `account_id` is a 32-hex ID that is not the shared account `1cbccc56…`.
   - After the deploy, it exits with code 2 unless wrangler reports `https://app.archflow-ai.workers.dev`.

   **[repo]**
7. `npm run smoke:live` runs the full browser suite against `ARCHFLOW_BASE_URL=https://app.archflow-ai.workers.dev`. It makes no Cloudflare API calls. **[repo]**

### What `wrangler deploy` does for this config

These are the documented Workers API operations for an assets-only Worker with no routes:

1. **Asset upload.** Wrangler starts an asset upload session for the Worker, then uploads files with a short-lived upload JWT.
2. **Worker upload.** Wrangler uploads the Worker's settings. This **creates** the Worker if it does not exist.
3. **workers.dev.** Wrangler enables the Worker on the account's workers.dev subdomain. The `workers_dev` default is on when no routes are set.

The exact REST calls are wrangler internals. I did not trace them in its source, so this list is an **[assumption]**. It is consistent with the Cloudflare Workers API reference.

**Account ID:** the account ID comes from `account_id` in `wrangler.jsonc`, so wrangler does not need to look up the token's accounts. `CLOUDFLARE_ACCOUNT_ID` is therefore not needed. **[repo]** That wrangler skips the account lookup in this case is an **[assumption]**; see risk R3.

## 2. First-deployment permission matrix

| Permission | Required? | Exact reason | Workflow step |
| --- | --- | --- | --- |
| **Workers: Admin** (Workers product scope, dedicated account) | **Yes** | Creating a new Worker needs product-level Admin; `wrangler deploy` of a Worker that does not exist is listed as needing it. **[docs]** `app` does not exist yet. **[repo]** | Deploy (`npm run deploy`) |
| Workers Scripts: Edit (legacy name) | Not with Admin | Legacy permission, mapped to Workers **Editor**, which "cannot create or delete Workers". **[docs]** Whether the legacy permission still creates Workers is not stated: **[assumption]** (R1) | Deploy |
| Workers Routes (zone) | **No** | Needed only when a deploy adds, changes or removes routes or custom domains; this config has none. **[repo]** + **[docs]** | none |
| Account Settings | **No** | No account settings are read or written by the deploy. **[repo]** (R3 covers the unproven wrangler side) | none |
| Workers KV Storage | **No** | No KV bindings; deploying never needs permissions on bound resources anyway. **[repo]** + **[docs]** | none |
| Workers R2 Storage | **No** | No R2 bindings. **[repo]** | none |
| Workers Builds Configuration | **No** | Workers Builds is not used; the Builds API is for Cloudflare-side builds. **[repo]** + **[docs]** | none |
| Workers Observability | **No** | Legacy permission, replaced by Metadata Read-Only / Editor; nothing in the job reads telemetry. **[docs]** + **[repo]** | none |
| Workers Tail | **No** | Only for `wrangler tail`; the job never tails. **[repo]** + **[docs]** | none |
| Cloudflare Pages | **No** | The site is a Worker with static assets, not a Pages project. **[repo]** | none |
| Containers | **No** | No containers in the config. **[repo]** | none |
| User Details | **No** | No user lookup in the job. **[repo]** (R3) | none |
| Memberships | **No** | Account ID is pinned in `wrangler.jsonc`; no account discovery needed. **[repo]** (R3) | none |
| DNS, Zone, SSL, Firewall, Zero Trust, Billing | **No** | workers.dev needs no zone; nothing in the job touches them. **[repo]** | none |

## 3. Subsequent-deployment permission matrix

After the first deploy has created `app`:

| Permission | Required? | Exact reason | Workflow step |
| --- | --- | --- | --- |
| **Workers: Editor**, scoped to the Worker `app` (or to the Workers product in the dedicated account) | **Yes** | Deploying an existing Worker, including new versions and rollbacks, needs Editor for that Worker. **[docs]** | Deploy |
| Workers: Admin | **No** (remove) | Needed only to create or delete Workers. **[docs]** | none |
| Everything else in section 2 | **No** | Unchanged reasons. | none |

**Assumption:** each deploy re-enables the workers.dev URL. That this is covered by Editor on the Worker is an **[assumption]**; see R2.

## 4. Official Cloudflare documentation

Checked on 2026-11-30:

- Workers roles and permissions (Admin, Editor, creating Workers, routes, legacy mapping): <https://developers.cloudflare.com/workers/authorization/workers/>
- Workers roles overview (account-owned tokens for granular Wrangler permissions; OAuth login has no granular support): <https://developers.cloudflare.com/workers/authorization/>
- API token permissions reference (Workers Scripts, Workers Tail, Account Settings, User Details, Memberships): <https://developers.cloudflare.com/fundamentals/api/reference/permissions/>
- GitHub Actions with Wrangler (`CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`, never store the token in the repository): <https://developers.cloudflare.com/workers/ci-cd/external-cicd/github-actions/>
- Workers Builds API (Workers Builds Configuration permission, not used here): <https://developers.cloudflare.com/workers/ci-cd/builds/api-reference/>

**What the docs say on the key points:**

- "Creating new Workers requires product-level `Admin` access."
- `Editor` "Cannot create or delete Workers."
- Legacy permissions "continue to work", and "Workers Scripts Edit" maps to Editor at the Workers product scope.
- Admin at the Workers product scope does not grant other Developer Platform products.

**Where the docs fall short:**

- The GitHub Actions page still suggests the broad **"Edit Cloudflare Workers"** template. It does not say what the template contains. The template grants much more than this deploy needs (KV, R2, routes, tail and more), so this audit does not recommend it.
- I have not confirmed the exact dashboard dropdown labels for the role-based Workers permissions against a live dashboard. Section 5 gives the labels the docs use.

## 5. Exact Cloudflare dashboard selections

### Token name

**Token name:** in Cloudflare, call the token **`CLOUDFLARE_ARCHFLOW_API_TOKEN`**, as you asked. The Cloudflare token name is only a label, so it has no effect on the deploy.

### Token A: first deploy

1. Sign in, open the dedicated account (`cd9e6a7f…`), then **Manage Account → Account API Tokens → Create Token → Custom token (Create Custom Token)**.
   - Use an **account-owned** token, not one from *My Profile → API Tokens*. Granular Wrangler permissions need an account-owned token. **[docs]**
2. **Token name:** `CLOUDFLARE_ARCHFLOW_API_TOKEN`
3. **Permissions:** exactly one row: **Workers → Admin**, with the dedicated account as the resource.
   - If the dashboard offers only the legacy names, choose **Account → Workers Scripts → Edit** instead (see R1).
4. **Account resources:** *Include → the ArchFlow account* (`cd9e6a7f…`) only.
5. **Zone resources:** none. Add no zone permissions.
6. **Client IP filtering:** leave empty. GitHub-hosted runners have changing addresses.
7. **TTL:** optional. Set a short end date if you plan to replace token A with token B.
8. Copy the value once and store it as a GitHub secret (section 6). Never paste it in chat, the repository, or a terminal log.

### Token B: later deploys

After the first successful deploy:

1. Create a second token with **Workers → Editor**, scoped to the Worker **`app`**, or to the Workers product if per-Worker scoping is not offered.
2. Use the same account restriction as token A: dedicated account only, no zones.
3. Replace the GitHub secret value with token B, then delete token A.

### Storing the token in GitHub

The workflow reads `secrets.CLOUDFLARE_API_TOKEN` (`.github/workflows/ci.yml`, step "Deploy"). **[repo]** There are two ways to store it:

- **Option 1, no code change (recommended).** Name the Cloudflare token `CLOUDFLARE_ARCHFLOW_API_TOKEN`, and store its value in GitHub under the secret name **`CLOUDFLARE_API_TOKEN`**:
  - **Settings → Environments → production → Add environment secret**;
  - or run `gh secret set CLOUDFLARE_API_TOKEN --env production -R anjinapp-aryan/ArchFlow-AI`, which prompts for the value.
- **Option 2, GitHub secret also named `CLOUDFLARE_ARCHFLOW_API_TOKEN`.** This needs a one-line workflow change, which this read-only audit did not make:

  ```yaml
  env:
    CLOUDFLARE_API_TOKEN: ${{ secrets.CLOUDFLARE_ARCHFLOW_API_TOKEN }}
  ```

  - Keep the **environment variable** name `CLOUDFLARE_API_TOKEN`: wrangler reads exactly that name. **[docs]**
  - Also update the error message in the same step.
  - Without this change, the deploy job stops with "Secret CLOUDFLARE_API_TOKEN is missing".

`CLOUDFLARE_ACCOUNT_ID` is **not needed**, because `account_id` is pinned in `wrangler.jsonc`. **[repo]** The workflow does not pass it, so setting it has no effect.

## 6. Permissions to remove from a broader token

I have not seen your current token configuration. If it was started from the **"Edit Cloudflare Workers"** template, or has any of the following, remove them:

- **Account:**
  - Workers KV Storage, Workers R2 Storage, D1;
  - Workers Tail, Workers Builds Configuration, Workers Observability;
  - Cloudflare Pages, Containers;
  - Account Settings, Account Analytics, Billing;
  - Access / Zero Trust, Secrets Store, Queues, Vectorize, AI.
- **Zone:**
  - Workers Routes, DNS, Zone Settings, SSL and Certificates, Firewall / WAF, Cache Purge, Page Rules;
  - any zone resource selection at all.
- **User (user tokens only):**
  - User Details, Memberships.
  - Better still, replace a user token with an account-owned token.
- **Account resources:** "All accounts", or any account other than `cd9e6a7f…`, especially the shared account `1cbccc56…`.

**What to keep:**

- **For the first deploy:** Workers Admin (or the legacy Workers Scripts Edit), dedicated account only.
- **Afterwards:** Workers Editor on `app` only.

## 7. Remaining risks and assumptions

| ID | Risk or assumption | Symptom if wrong | Fix |
| --- | --- | --- | --- |
| R1 | Legacy **Workers Scripts Edit** may not be allowed to create a new Worker, because the docs map it to Editor, which cannot create. | First deploy fails with an authorization error (code 10000) while uploading the Worker. | Use **Workers Admin** for the first deploy (token A). |
| R2 | Enabling the workers.dev URL is covered by the Worker-level role and needs no account-level setting permission. | Deploy uploads, then fails on the workers.dev step, or the guard exits with code 2 ("expected https://app.archflow-ai.workers.dev"). | Keep token A (Workers product scope) for that deploy; check that the account subdomain is `archflow-ai`. |
| R3 | wrangler 4.168.0 makes no user or membership lookup when `account_id` is set in the config. | Error mentioning `/memberships` or `/user`. | Set an environment `CLOUDFLARE_ACCOUNT_ID` and pass it in the step (workflow change). Add Account Settings Read only if the error persists. |
| R4 | The account's workers.dev subdomain may not be set to `archflow-ai` (manual dashboard step). | Wrangler reports a different URL, or asks to register a subdomain; the guard exits with code 2; the smoke test fails. | Workers & Pages → Overview → Subdomain → `archflow-ai`. |
| R5 | The `archflow-ai` Worker in the dedicated account is connected to Workers Builds and rebuilds on every push. | Failed "Workers Builds" runs in the dashboard. They do not affect `app`. | Settings → Build → Disconnect, then delete that Worker (it never deployed successfully). |
| R6 | `npx --yes wrangler@4.168.0` is downloaded at deploy time. | Registry outage or a compromised package version. | The version is pinned exactly. Accepted risk, documented in `DEPENDENCY_DECISIONS.md`. |
| R7 | `prevent_self_review` is off, so the pusher can approve their own deploy. | One person can push and deploy. | Acceptable for a single-owner repository; enable it if collaborators join. |
| R8 | The dashboard labels for the role-based Workers permissions were not checked against the live dashboard. | The labels in section 5 differ slightly. | Pick the closest Workers Admin / Editor entry, never a broader template. |

## 8. GO / NO-GO

**NO-GO today**, for one blocking reason:

- No token secret exists in the GitHub `production` environment, nor in the repository. `gh secret list --env production` is empty. **[repo]**

**Ready:**

- Workflow, guard, `wrangler.jsonc`, `production` environment with required reviewer and `main`-only policy. **[repo]**
- CI run `46331573330` on `b4e9715`: all four test jobs passed. Its deploy job is **waiting for approval**. **[repo]**

**GO when all of these are done:**

1. Token A (Workers Admin, dedicated account only) is created and stored as the GitHub environment secret `CLOUDFLARE_API_TOKEN`. Use option 2 only together with its workflow change.
2. The dedicated account's workers.dev subdomain is `archflow-ai` (R4).
3. Optional but recommended: Workers Builds is disconnected from the `archflow-ai` Worker in the dedicated account (R5).
4. Approve the waiting deploy job: run `46331573330` → **Review deployments → production → Approve**. The job reads the secret when it starts, so store the secret first.
5. After `smoke:live` passes, replace token A with token B (Workers Editor on `app`).
