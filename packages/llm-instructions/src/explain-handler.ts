import { describeAttempts, redact, type FetchLike } from "./client.ts";
import type { ConfigResult } from "./config.ts";
import {
  EXPLAIN_LIMITS,
  explainArchitecture,
  readExplainRequest,
  type ExplainMeta,
  type Explanation,
} from "./explain.ts";
import type { AttemptSummary } from "./handler.ts";
import type { PromptLibrary } from "./prompts.ts";
import type { ProviderStats } from "./stats.ts";

/**
 * Framework-free handler for `POST /api/explain`, shared by the local server and the Worker.
 * Request: `{"mode": "...", "focusId"?: "...", "context": {...}}`. Like `/api/instructions`,
 * the response body is built from an allow-list: never credentials, provider bodies or headers.
 */

export type ExplainResponse =
  | {
      ok: true;
      explanation: Explanation;
      /** Points and steps removed because they cited unknown ids. */
      dropped: number;
      provider: string;
      model: string;
      attempts: AttemptSummary[];
      progress: string;
      /** Prompt version, output schema, mode, provider, model and time. */
      meta: ExplainMeta;
    }
  | { ok: false; code: string; message: string; attempts?: AttemptSummary[] };

export interface ExplainApiResponse {
  status: number;
  body: ExplainResponse;
}

export const EXPLAIN_BODY_LIMIT = EXPLAIN_LIMITS.maxBodyBytes;

const failure = (status: number, code: string, message: string): ExplainApiResponse => ({
  status,
  body: { ok: false, code, message },
});

export async function handleExplainRequest(
  rawBody: string,
  deps: {
    config: ConfigResult;
    fetch?: FetchLike;
    signal?: AbortSignal;
    stats?: ProviderStats;
    now?: () => number;
    library?: PromptLibrary;
  },
): Promise<ExplainApiResponse> {
  if (new TextEncoder().encode(rawBody).byteLength > EXPLAIN_LIMITS.maxBodyBytes)
    return failure(413, "input.too_long", "Request too large.");
  const input = readExplainRequest(rawBody);
  if (!input.ok) return failure(400, input.code, input.message);
  if (!deps.config.ok) return failure(503, "llm.not_configured", deps.config.message);
  const config = deps.config.config;
  const r = await explainArchitecture(input.request, config, {
    ...(deps.fetch ? { fetch: deps.fetch } : {}),
    ...(deps.signal ? { signal: deps.signal } : {}),
    ...(deps.now ? { now: deps.now } : {}),
    ...(deps.library ? { library: deps.library } : {}),
  });
  deps.stats?.record(r.attempts);
  const attempts = r.attempts.map((a) => ({
    provider: a.provider,
    model: a.model,
    outcome: a.outcome,
    ms: a.ms,
  }));
  if (!r.ok)
    return {
      status: r.code === "llm.timeout" ? 504 : 502,
      body: { ok: false, code: r.code, message: redact(r.message, config), attempts },
    };
  return {
    status: 200,
    body: {
      ok: true,
      explanation: r.explanation,
      dropped: r.dropped,
      provider: r.provider,
      model: r.model,
      attempts,
      progress: redact(describeAttempts(r.attempts, config.timeoutMs), config),
      meta: r.meta,
    },
  };
}
