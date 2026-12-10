import {
  ASSISTANT_BODY_LIMIT,
  ASSISTANT_WORKFLOW_WEIGHT,
  EXPLAIN_BODY_LIMIT,
  PROMPT_LIMITS,
  handleAssistantRequest,
  handleExplainRequest,
  peekAssistantWorkflow,
  handleInstructionsRequest,
  readLlmConfig,
  type ConfigResult,
  type FetchLike,
  type PromptLibrary,
} from "@archflow/llm-instructions";

/**
 * The production Cloudflare Worker. Everything except `/api/*` is the static site and goes
 * straight to Workers Static Assets (wrangler.jsonc routes only `/api/*` here first; anything
 * else that reaches this script is handed to the assets binding unchanged).
 *
 * `POST /api/instructions` is the same endpoint as the local server's (scripts/serve-web.mjs):
 * request checks here, then `handleInstructionsRequest` from @archflow/llm-instructions does
 * the work (prompt limits, prompt library, Gemini -> Groq -> NVIDIA failover, reply schema,
 * redaction). Nothing about the LLM is implemented twice.
 *
 * Abuse protection, in order, all before any provider is called:
 *   1. method, path, Host and Origin (must be the site itself; Sec-Fetch-Site same-origin)
 *   2. application/json only (forces a CORS preflight from other sites, never answered)
 *   3. per-client-IP and site-wide rate limits (Workers Rate Limiting bindings); the endpoint
 *      refuses to run without them (fails closed)
 *   4. a 4 KB body cap enforced while reading, then the package's own 3-300 character rule
 * Provider keys are Worker secrets; responses carry an allow-listed body only.
 *
 * `POST /api/explain` ("Explain with AI", `handleExplainRequest`) passes the same checks and
 * shares the same rate-limit bindings; only its body cap is larger (24 KB, `EXPLAIN_BODY_LIMIT`)
 * because it carries a bounded architecture summary instead of one line.
 *
 * `POST /api/assistant` (the architecture assistant, `handleAssistantRequest`) passes the same
 * checks with a 48 KB body cap. Every call draws one unit from the same per-IP and site-wide
 * limits; a cost-sensitive workflow (`alternatives`: several architectures in one reply) draws
 * `ASSISTANT_WORKFLOW_WEIGHT` units, so it cannot be used to get around the budget.
 */

/** Cloudflare Workers Rate Limiting binding (the part used here). */
export interface RateLimiter {
  limit(options: { key: string }): Promise<{ success: boolean }>;
}

export interface WorkerEnv {
  /** Workers Static Assets binding (`assets.binding` in wrangler.jsonc). */
  ASSETS: { fetch(request: Request): Promise<Response> };
  /** Per client IP (wrangler.jsonc `ratelimits`). */
  AI_IP_LIMIT?: RateLimiter;
  /** Whole site, one shared key. */
  AI_GLOBAL_LIMIT?: RateLimiter;
  /** e.g. https://app.archflow-ai.workers.dev: the only origin allowed to call the API. */
  ARCHFLOW_ALLOWED_ORIGIN?: string;
  /** LLM_PROVIDER, LLM_PROVIDER_ORDER, *_MODEL (vars) and *_API_KEY (secrets), as strings. */
  [name: string]: unknown;
}

export interface WorkerOptions {
  /** The prompt library, embedded at build time (no file system in a Worker). */
  library: PromptLibrary;
  /** Provider fetch; tests inject a mock so no paid API is ever called. */
  fetch?: FetchLike;
  /** One line per conversion: outcome and timing only. */
  log?: (line: string) => void;
}

export const API_PATH = "/api/instructions";
export const EXPLAIN_PATH = "/api/explain";
export const ASSISTANT_PATH = "/api/assistant";

const NOT_CONFIGURED =
  "AI conversion is not configured on this site yet. You can still write the instructions by hand.";

const API_HEADERS: Record<string, string> = {
  "Content-Type": "application/json; charset=utf-8",
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
  "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'",
  "Referrer-Policy": "no-referrer",
  "X-Frame-Options": "DENY",
  "Cross-Origin-Resource-Policy": "same-origin",
};

function json(status: number, body: unknown, extra: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { ...API_HEADERS, ...extra } });
}
const refuse = (status: number, code: string, message: string, extra?: Record<string, string>) =>
  json(status, { ok: false, code, message }, extra);

/**
 * Seconds until a refused client may try again: the `period` of both `ratelimits` bindings in
 * wrangler.jsonc (60 s; a test keeps the two in step). Sent as `Retry-After` and as
 * `retryAfter` in the body, so the browser can say when to retry without guessing.
 */
export const RATE_LIMIT_PERIOD_SECONDS = 60;

const RATE_LIMITED_MESSAGE =
  "Too many AI requests from your connection. The limit is per minute and shared by all AI " +
  `features (a set of alternatives counts as ${ASSISTANT_WORKFLOW_WEIGHT.alternatives} requests). Nothing was sent to the AI; try again ` +
  `in ${RATE_LIMIT_PERIOD_SECONDS} seconds.`;
const BUSY_MESSAGE =
  "The AI service is busy for everyone right now (a site-wide limit per minute). Nothing was " +
  `sent to the AI; try again in ${RATE_LIMIT_PERIOD_SECONDS} seconds.`;

/** 429 with a stable code (`llm.rate_limited` per IP, `llm.busy` site-wide) and when to retry. */
const limited = (code: "llm.rate_limited" | "llm.busy"): Response =>
  json(
    429,
    {
      ok: false,
      code,
      message: code === "llm.busy" ? BUSY_MESSAGE : RATE_LIMITED_MESSAGE,
      retryAfter: RATE_LIMIT_PERIOD_SECONDS,
    },
    { "Retry-After": String(RATE_LIMIT_PERIOD_SECONDS) },
  );

/** Only string values: vars and secrets. Bindings (objects) are never passed to the config. */
function stringEnv(env: WorkerEnv): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) if (typeof v === "string") out[k] = v;
  return out;
}

/** The body as text, or undefined when it exceeds `max` bytes (stops reading at the cap). */
async function readCapped(request: Request, max: number): Promise<string | undefined> {
  if (!request.body) return "";
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel().catch(() => undefined);
      return undefined;
    }
    chunks.push(value);
  }
  const all = new Uint8Array(size);
  let at = 0;
  for (const c of chunks) {
    all.set(c, at);
    at += c.byteLength;
  }
  return new TextDecoder().decode(all);
}

/** Checks 1-4 shared by every API endpoint; the body (or a refusal) for the handler. */
async function guarded(
  request: Request,
  env: WorkerEnv,
  maxBodyBytes: number,
  /** Rate-limit units for this request, known only once the body is read (default 1). */
  weigh?: (body: string) => number,
): Promise<{ ok: true; body: string } | { ok: false; response: Response }> {
  const no = (response: Response) => ({ ok: false, response }) as const;
  if (request.method !== "POST")
    return no(refuse(405, "http.method", "Use POST.", { Allow: "POST" }));

  // 1. the site itself only
  const allowed = env.ARCHFLOW_ALLOWED_ORIGIN?.trim();
  if (!allowed) return no(refuse(503, "llm.not_configured", NOT_CONFIGURED));
  const url = new URL(request.url);
  if (url.origin !== allowed) return no(refuse(403, "http.host", "Forbidden host."));
  if (request.headers.get("Origin") !== allowed)
    return no(refuse(403, "http.origin", "Cross-origin requests are refused."));
  const site = request.headers.get("Sec-Fetch-Site");
  if (site !== null && site !== "same-origin")
    return no(refuse(403, "http.origin", "Cross-origin requests are refused."));

  // 2. JSON only, and a declared size within the cap
  if (!/^application\/json\s*(;|$)/i.test(request.headers.get("Content-Type") ?? ""))
    return no(refuse(415, "http.type", "Send application/json."));
  const declared = Number(request.headers.get("Content-Length") ?? "0");
  if (declared > maxBodyBytes) return no(refuse(413, "input.too_long", "Request too large."));

  // 3. rate limits (fail closed: no limiter, no provider calls)
  if (!env.AI_IP_LIMIT || !env.AI_GLOBAL_LIMIT)
    return no(refuse(503, "llm.not_configured", NOT_CONFIGURED));
  const ip = request.headers.get("CF-Connecting-IP") ?? "unknown";
  if (!(await env.AI_IP_LIMIT.limit({ key: `ip:${ip}` })).success)
    return no(limited("llm.rate_limited"));
  if (!(await env.AI_GLOBAL_LIMIT.limit({ key: "site" })).success) return no(limited("llm.busy"));

  // 4. the body, capped while reading
  const body = await readCapped(request, maxBodyBytes);
  if (body === undefined) return no(refuse(413, "input.too_long", "Request too large."));
  // the extra units of an expensive request come out of the same two budgets
  for (let i = 1; i < (weigh?.(body) ?? 1); i++) {
    if (!(await env.AI_IP_LIMIT.limit({ key: `ip:${ip}` })).success)
      return no(limited("llm.rate_limited"));
    if (!(await env.AI_GLOBAL_LIMIT.limit({ key: "site" })).success) return no(limited("llm.busy"));
  }
  return { ok: true, body };
}

function llmConfig(env: WorkerEnv, options: WorkerOptions): ConfigResult {
  const read = readLlmConfig(stringEnv(env));
  // the package's message tells a developer how to fix .env.local; the public gets a plain one
  if (!read.ok) options.log?.(`[llm] not configured: ${read.message}`);
  return read.ok ? read : { ok: false, message: NOT_CONFIGURED };
}

async function instructions(
  request: Request,
  env: WorkerEnv,
  options: WorkerOptions,
): Promise<Response> {
  const g = await guarded(request, env, PROMPT_LIMITS.maxBodyBytes);
  if (!g.ok) return g.response;
  const started = Date.now();
  const r = await handleInstructionsRequest(g.body, {
    config: llmConfig(env, options),
    signal: request.signal,
    library: options.library,
    ...(options.fetch ? { fetch: options.fetch } : {}),
  });
  // one log line: outcome and timing only (never the prompt, the reply or credentials)
  const tries = (r.body.attempts ?? []).map((a) => `${a.provider} ${a.outcome} ${a.ms} ms`);
  options.log?.(
    `[llm] ${r.status} ${r.body.ok ? `${r.body.provider} ${r.body.model} prompt ${r.body.meta.promptVersion} ${r.body.meta.scenarioId}` : r.body.code} ${Date.now() - started} ms${tries.length ? ` (${tries.join("; ")})` : ""}`,
  );
  return json(r.status, r.body);
}

async function explain(
  request: Request,
  env: WorkerEnv,
  options: WorkerOptions,
): Promise<Response> {
  const g = await guarded(request, env, EXPLAIN_BODY_LIMIT);
  if (!g.ok) return g.response;
  const started = Date.now();
  const r = await handleExplainRequest(g.body, {
    config: llmConfig(env, options),
    signal: request.signal,
    library: options.library,
    ...(options.fetch ? { fetch: options.fetch } : {}),
  });
  // one log line: outcome and timing only (never the context, the reply or credentials)
  const tries = (r.body.attempts ?? []).map((a) => `${a.provider} ${a.outcome} ${a.ms} ms`);
  options.log?.(
    `[explain] ${r.status} ${r.body.ok ? `${r.body.provider} ${r.body.model} prompt ${r.body.meta.promptVersion} ${r.body.meta.mode} dropped ${r.body.dropped}` : r.body.code} ${Date.now() - started} ms${tries.length ? ` (${tries.join("; ")})` : ""}`,
  );
  return json(r.status, r.body);
}

async function assistant(
  request: Request,
  env: WorkerEnv,
  options: WorkerOptions,
): Promise<Response> {
  const g = await guarded(request, env, ASSISTANT_BODY_LIMIT, (body) => {
    const w = peekAssistantWorkflow(body);
    return w ? ASSISTANT_WORKFLOW_WEIGHT[w] : 1;
  });
  if (!g.ok) return g.response;
  const started = Date.now();
  const r = await handleAssistantRequest(g.body, {
    config: llmConfig(env, options),
    signal: request.signal,
    library: options.library,
    ...(options.fetch ? { fetch: options.fetch } : {}),
  });
  // one log line: outcome and timing only (never the input, the reply or credentials)
  const tries = (r.body.attempts ?? []).map((a) => `${a.provider} ${a.outcome} ${a.ms} ms`);
  options.log?.(
    `[assistant] ${r.status} ${r.body.ok ? `${r.body.workflow} ${r.body.provider} ${r.body.model} prompt ${r.body.meta.promptVersion} dropped ${r.body.dropped}` : r.body.code} ${Date.now() - started} ms${tries.length ? ` (${tries.join("; ")})` : ""}`,
  );
  return json(r.status, r.body);
}

export function createWorker(options: WorkerOptions): {
  fetch(request: Request, env: WorkerEnv): Promise<Response>;
} {
  return {
    async fetch(request, env) {
      const { pathname } = new URL(request.url);
      if (pathname !== "/api" && !pathname.startsWith("/api/")) return env.ASSETS.fetch(request);
      if (pathname !== API_PATH && pathname !== EXPLAIN_PATH && pathname !== ASSISTANT_PATH)
        return refuse(404, "http.not_found", "Not found.");
      try {
        return pathname === EXPLAIN_PATH
          ? await explain(request, env, options)
          : pathname === ASSISTANT_PATH
            ? await assistant(request, env, options)
            : await instructions(request, env, options);
      } catch {
        return refuse(500, "llm.internal", "The conversion failed unexpectedly.");
      }
    },
  };
}
