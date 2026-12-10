import { createHash } from "node:crypto";
import type { LlmConfig, ProviderId, ProviderRoute } from "./config.ts";
import {
  composePrompt,
  defaultPromptLibrary,
  type ComposedPrompt,
  type PromptLibrary,
  type PromptMeta,
} from "./prompts.ts";
import {
  parseModelReply,
  renderInstructions,
  validateScenario,
  type InstructionScenario,
} from "./scenario.ts";

/** The subset of `fetch` used here, so tests inject a mock and CI never calls a paid API. */
export type FetchLike = (
  url: string,
  init: { method: "POST"; headers: Record<string, string>; body: string; signal: AbortSignal },
) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

export type AttemptOutcome =
  | "ok"
  | "timeout"
  | "rate_limited"
  | "auth_rejected"
  | "http_error"
  | "network_error"
  | "bad_reply"
  /** The provider stopped at the output token cap: the reply is incomplete and never used. */
  | "truncated";

export interface Attempt {
  provider: ProviderId;
  model: string;
  outcome: AttemptOutcome;
  /** HTTP status or validation summary; never contains credentials or the provider's body. */
  detail?: string;
  /** Wall time of the attempt. */
  ms: number;
}

/** Everything needed to trace a generated scenario back to its inputs. */
export interface GenerationMeta extends PromptMeta {
  /** Schema of the reply as received (a legacy reply is accepted and recorded as such). */
  replySchema: string;
  provider: ProviderId;
  model: string;
  /** ISO 8601. */
  generatedAt: string;
  scenarioId: string;
}

export type ConvertResult =
  | {
      ok: true;
      scenario: InstructionScenario;
      instructions: string;
      provider: ProviderId;
      model: string;
      attempts: Attempt[];
      meta: GenerationMeta;
    }
  | { ok: false; code: "llm.timeout" | "llm.unavailable"; message: string; attempts: Attempt[] };

export const MAX_OUTPUT_TOKENS = 4000;

/** The output token cap sent to every provider: the prompt's own setting, never above 4000. */
export const outputTokenCap = (prompt: ComposedPrompt): number =>
  Math.min(prompt.maxOutputTokens, MAX_OUTPUT_TOKENS);

export function buildRequestBody(route: ProviderRoute, prompt: ComposedPrompt): string {
  return JSON.stringify({
    model: route.model,
    messages: [
      { role: "system", content: prompt.system },
      { role: "user", content: prompt.user },
    ],
    temperature: prompt.temperature,
    max_tokens: outputTokenCap(prompt),
    ...route.extra,
  });
}

/**
 * Stable id of a generated scenario: a hash of its validated content, so the same reply always
 * gets the same id, whoever generated it and when.
 */
export function scenarioId(scenario: InstructionScenario): string {
  return `sc-${createHash("sha256").update(JSON.stringify(scenario), "utf8").digest("hex").slice(0, 16)}`;
}

function firstChoice(body: unknown): Record<string, unknown> | undefined {
  if (typeof body !== "object" || body === null) return undefined;
  const choices = (body as { choices?: unknown }).choices;
  if (!Array.isArray(choices) || !choices.length) return undefined;
  const c: unknown = choices[0];
  return typeof c === "object" && c !== null ? (c as Record<string, unknown>) : undefined;
}

function replyContent(choice: Record<string, unknown> | undefined): string | undefined {
  const content = (choice?.["message"] as { content?: unknown } | undefined)?.content;
  return typeof content === "string" ? content : undefined;
}

/**
 * `finish_reason` values that mean "stopped at the output token cap". Every provider is called
 * through its OpenAI-compatible endpoint, which reports "length" (Gemini's compatibility layer
 * maps its native MAX_TOKENS to it); the native spellings are accepted too, case-insensitively.
 */
const TRUNCATION_REASONS = new Set(["length", "max_tokens", "max_output_tokens"]);

/**
 * True when the first JSON object in `content` is never closed: the text ends inside a string
 * or with an open brace or bracket. Only used when the provider reports no finish reason.
 */
export function isUnterminatedJson(content: string): boolean {
  const start = content.indexOf("{");
  if (start < 0) return false;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < content.length; i++) {
    const ch = content[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
    } else if (ch === '"') inString = true;
    else if (ch === "{" || ch === "[") depth++;
    else if (ch === "}" || ch === "]") {
      depth--;
      if (depth === 0) return false;
    }
  }
  return true;
}

/**
 * Whether a provider reply was cut off at the output token cap: the provider's finish reason
 * when it reports one, otherwise an unterminated JSON object. A truncated reply is never
 * validated, repaired or used, even if a prefix of it happens to parse.
 */
export function isTruncatedReply(choice: Record<string, unknown> | undefined): boolean {
  const reason = choice?.["finish_reason"] ?? choice?.["finishReason"];
  if (typeof reason === "string" && reason) return TRUNCATION_REASONS.has(reason.toLowerCase());
  const content = replyContent(choice);
  return content !== undefined && isUnterminatedJson(content);
}

const outcomeText: Record<AttemptOutcome, string> = {
  ok: "ok",
  timeout: "timed out",
  rate_limited: "rate limited",
  auth_rejected: "credentials rejected",
  http_error: "HTTP error",
  network_error: "unreachable",
  bad_reply: "unusable reply",
  truncated: "reply cut off at the output token limit",
};

/** "gemini: timed out after 30 s; groq: rate limited (HTTP 429)" - for people, no secrets. */
export function describeAttempts(attempts: readonly Attempt[], timeoutMs: number): string {
  return attempts
    .map((a) => {
      const what =
        a.outcome === "timeout"
          ? `timed out after ${Math.round(timeoutMs / 1000)} s`
          : a.outcome === "ok"
            ? `answered in ${(a.ms / 1000).toFixed(1)} s`
            : outcomeText[a.outcome];
      return `${a.provider}: ${what}${a.detail ? ` (${a.detail})` : ""}`;
    })
    .join("; ");
}

/** Defence in depth: no message leaving this package may contain a configured key. */
export function redact(text: string, config: LlmConfig): string {
  let out = text;
  for (const r of config.routes) if (r.apiKey) out = out.split(r.apiKey).join("[redacted]");
  return out;
}

/**
 * One provider attempt, shared by every LLM feature: one POST, a timeout, the outer signal, the
 * HTTP status mapped to an outcome, then `check` turns the parsed model reply into a value or a
 * short problem (reported as `bad_reply`). A reply cut off at the output token cap is reported
 * as `truncated` before `check` ever sees it.
 */
export async function attemptProvider<T>(
  route: ProviderRoute,
  prompt: ComposedPrompt,
  check: (reply: unknown) => { ok: true; value: T } | { ok: false; problem: string },
  timeoutMs: number,
  fetchImpl: FetchLike,
  outer?: AbortSignal,
): Promise<{ ok: true; value: T } | { ok: false; outcome: AttemptOutcome; detail?: string }> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(new Error("timeout")), timeoutMs);
  const onOuter = () => ctrl.abort(new Error("cancelled"));
  outer?.addEventListener("abort", onOuter, { once: true });
  try {
    const res = await fetchImpl(`${route.baseUrl}chat/completions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        Authorization: `Bearer ${route.apiKey}`,
      },
      body: buildRequestBody(route, prompt),
      signal: ctrl.signal,
    });
    if (!res.ok) {
      const outcome: AttemptOutcome =
        res.status === 429
          ? "rate_limited"
          : res.status === 401 || res.status === 403
            ? "auth_rejected"
            : res.status === 408 || res.status === 504
              ? "timeout"
              : "http_error";
      return { ok: false, outcome, detail: `HTTP ${res.status}` };
    }
    const choice = firstChoice(await res.json());
    if (isTruncatedReply(choice))
      return { ok: false, outcome: "truncated", detail: `limit ${outputTokenCap(prompt)} tokens` };
    const content = replyContent(choice);
    if (content === undefined) return { ok: false, outcome: "bad_reply", detail: "no message" };
    const v = check(parseModelReply(content));
    if (!v.ok) return { ok: false, outcome: "bad_reply", detail: v.problem };
    return { ok: true, value: v.value };
  } catch {
    if (ctrl.signal.aborted && !outer?.aborted) return { ok: false, outcome: "timeout" };
    if (outer?.aborted) return { ok: false, outcome: "network_error", detail: "cancelled" };
    return { ok: false, outcome: "network_error" };
  } finally {
    clearTimeout(timer);
    outer?.removeEventListener("abort", onOuter);
  }
}

/** Scenario replies: the instruction scenario validator, first three problems as the detail. */
function checkScenario(
  reply: unknown,
): { ok: true; value: InstructionScenario } | { ok: false; problem: string } {
  const v = validateScenario(reply);
  return v.ok
    ? { ok: true, value: v.scenario }
    : { ok: false, problem: v.problems.slice(0, 3).join("; ") };
}

/**
 * One line -> validated scenario + editable instructions. Providers are tried in the configured
 * order, one attempt each (no retry storms against a paid API); the first valid reply wins.
 */
export async function convertToInstructions(
  prompt: string,
  config: LlmConfig,
  options: {
    fetch?: FetchLike;
    signal?: AbortSignal;
    now?: () => number;
    library?: PromptLibrary;
  } = {},
): Promise<ConvertResult> {
  const fetchImpl = options.fetch ?? (globalThis.fetch as unknown as FetchLike);
  const now = options.now ?? Date.now;
  const composed = composePrompt(options.library ?? defaultPromptLibrary(), prompt);
  const attempts: Attempt[] = [];
  for (const route of config.routes) {
    if (options.signal?.aborted) break;
    const t0 = now();
    const r = await attemptProvider(
      route,
      composed,
      checkScenario,
      config.timeoutMs,
      fetchImpl,
      options.signal,
    );
    const ms = Math.max(0, Math.round(now() - t0));
    if (r.ok) {
      attempts.push({ provider: route.id, model: route.model, outcome: "ok", ms });
      return {
        ok: true,
        scenario: r.value,
        instructions: renderInstructions(r.value),
        provider: route.id,
        model: route.model,
        attempts,
        meta: {
          ...composed.meta,
          replySchema: r.value.schema,
          provider: route.id,
          model: route.model,
          generatedAt: new Date(now()).toISOString(),
          scenarioId: scenarioId(r.value),
        },
      };
    }
    attempts.push({
      provider: route.id,
      model: route.model,
      outcome: r.outcome,
      ...(r.detail ? { detail: redact(r.detail, config) } : {}),
      ms,
    });
  }
  const allTimedOut = attempts.length > 0 && attempts.every((a) => a.outcome === "timeout");
  const summary = describeAttempts(attempts, config.timeoutMs);
  return {
    ok: false,
    code: allTimedOut ? "llm.timeout" : "llm.unavailable",
    message: redact(
      allTimedOut
        ? `The AI provider did not answer within ${Math.round(config.timeoutMs / 1000)} s. Try again, or write the instructions by hand.`
        : `The AI provider could not convert this line (${summary || "cancelled"}). Try rephrasing it, or write the instructions by hand.`,
      config,
    ),
    attempts,
  };
}
