import { describeAttempts, redact, type FetchLike } from "./client.ts";
import type { ConfigResult } from "./config.ts";
import {
  ASSISTANT_BODY_LIMIT,
  readAssistantRequest,
  runAssistant,
  type AssistantMeta,
  type AssistantResults,
  type AssistantWorkflow,
} from "./assistant.ts";
import type { AttemptSummary } from "./handler.ts";
import type { PromptLibrary } from "./prompts.ts";
import type { ProviderStats } from "./stats.ts";

/**
 * Framework-free handler for `POST /api/assistant`, shared by the local server and the Worker.
 * Request: `{"workflow": "...", "input": {...}}`. Like the other endpoints, the response body is
 * built from an allow-list: never credentials, provider bodies or headers.
 */

export type AssistantResponse =
  | {
      ok: true;
      workflow: AssistantWorkflow;
      result: AssistantResults[AssistantWorkflow];
      /** Items removed because they cited ids the input does not contain. */
      dropped: number;
      /** What the server changed or refused, in plain language. */
      issues: string[];
      provider: string;
      model: string;
      attempts: AttemptSummary[];
      progress: string;
      /** Prompt version, schema, workflow, provider, model, time and token usage. */
      meta: AssistantMeta;
    }
  | { ok: false; code: string; message: string; attempts?: AttemptSummary[] };

export interface AssistantApiResponse {
  status: number;
  body: AssistantResponse;
}

export { ASSISTANT_BODY_LIMIT };

/** Workflows that cost several provider calls' worth of output: they count extra against limits. */
export const ASSISTANT_WORKFLOW_WEIGHT: Record<AssistantWorkflow, number> = {
  requirements: 1,
  architecture: 1,
  alternatives: 3,
  decisions: 1,
  review: 1,
  change: 1,
  chat: 1,
};

/**
 * The workflow named in a body, for rate limiting before the full check. It reads the body the
 * way the handler does (`JSON.parse`, last duplicate key wins, escapes decoded), so the charge
 * always matches the workflow that runs. A body that does not parse is refused later anyway; it
 * is charged the highest weight so malformed input never gets a cheaper path.
 */
export function peekAssistantWorkflow(rawBody: string): AssistantWorkflow | undefined {
  let w: unknown;
  try {
    const parsed: unknown = JSON.parse(rawBody);
    w =
      typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)["workflow"]
        : undefined;
  } catch {
    return "alternatives";
  }
  return typeof w === "string" && Object.hasOwn(ASSISTANT_WORKFLOW_WEIGHT, w)
    ? (w as AssistantWorkflow)
    : undefined;
}

const failure = (status: number, code: string, message: string): AssistantApiResponse => ({
  status,
  body: { ok: false, code, message },
});

export async function handleAssistantRequest(
  rawBody: string,
  deps: {
    config: ConfigResult;
    fetch?: FetchLike;
    signal?: AbortSignal;
    stats?: ProviderStats;
    now?: () => number;
    library?: PromptLibrary;
  },
): Promise<AssistantApiResponse> {
  if (new TextEncoder().encode(rawBody).byteLength > ASSISTANT_BODY_LIMIT)
    return failure(413, "input.too_long", "Request too large.");
  const input = readAssistantRequest(rawBody);
  if (!input.ok) return failure(400, input.code, input.message);
  if (!deps.config.ok) return failure(503, "llm.not_configured", deps.config.message);
  const config = deps.config.config;
  const r = await runAssistant(input.request, config, {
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
      workflow: r.workflow,
      result: r.result,
      dropped: r.dropped,
      issues: r.issues.map((i) => redact(i, config)),
      provider: r.provider,
      model: r.model,
      attempts,
      progress: redact(describeAttempts(r.attempts, config.timeoutMs), config),
      meta: r.meta,
    },
  };
}
