import {
  ASSISTANT_CONTEXT_LIMITS,
  ASSISTANT_ENDPOINT,
  ASSISTANT_LIMITS,
  AdrSetSchema,
  AiReviewSchema,
  AlternativeSetSchema,
  ArchitectureProposalSchema,
  ChangeProposalSchema,
  ChatReplySchema,
  RequirementsSpecSchema,
  type AdrSet,
  type AiReview,
  type AlternativeSet,
  type ArchitectureProposal,
  type AssistantInputs,
  type AssistantWorkflow,
  type ChangeProposal,
  type ChatReply,
  type RequirementsSpec,
} from "@archflow/architecture-intelligence";
import { plainText } from "./explain.ts";

/**
 * Phase 5 assistant, browser side: one explicit POST per click to the same-origin
 * `/api/assistant` (no credentials, no cache). The reply is untrusted data: it must parse against
 * the closed contract schema of the workflow before anything else (sanitizers, state, UI) sees it.
 * Provider keys and prompts stay on the server (never import @archflow/llm-instructions here).
 */

export { ASSISTANT_ENDPOINT };
/** Generous: the server may try several providers, each with its own timeout. */
export const ASSISTANT_TIMEOUT_MS = 170_000;
/** Same cap as the server's request body (`ASSISTANT_CONTEXT_LIMITS.maxBodyBytes` plus the text). */
export const ASSISTANT_MAX_BODY_BYTES = ASSISTANT_CONTEXT_LIMITS.maxBodyBytes;

export interface WorkflowReplies {
  requirements: RequirementsSpec;
  architecture: ArchitectureProposal;
  alternatives: AlternativeSet;
  decisions: AdrSet;
  review: AiReview;
  change: ChangeProposal;
  chat: ChatReply;
}
export type WorkflowName = AssistantWorkflow;

export type AssistantErrorCode =
  | "assistant.not_available"
  | "assistant.not_configured"
  | "assistant.timeout"
  | "assistant.cancelled"
  | "assistant.unavailable"
  | "assistant.invalid_reply"
  | "assistant.rate_limited"
  | "assistant.too_large"
  | "assistant.bad_request";

export interface AssistantFailure {
  ok: false;
  code: AssistantErrorCode;
  message: string;
}
export interface AssistantSuccess<W extends WorkflowName> {
  ok: true;
  reply: WorkflowReplies[W];
  provider: string;
  model: string;
  /** e.g. "prompt 2.0.0" (empty when unknown). */
  version: string;
}
export type AssistantResult<W extends WorkflowName> = AssistantSuccess<W> | AssistantFailure;

const SCHEMAS = {
  requirements: RequirementsSpecSchema,
  architecture: ArchitectureProposalSchema,
  alternatives: AlternativeSetSchema,
  decisions: AdrSetSchema,
  review: AiReviewSchema,
  change: ChangeProposalSchema,
  chat: ChatReplySchema,
} as const;

export const FAILURE_TEXT: Record<AssistantErrorCode, string> = {
  "assistant.not_available":
    "The AI assistant is not available on this site: it needs the server (npm run web:serve locally) with an LLM provider configured. Everything else in ArchFlow still works.",
  "assistant.not_configured":
    "The AI assistant is not configured: no LLM provider is set up on the server.",
  "assistant.timeout": "The AI service did not answer in time. Try again.",
  "assistant.cancelled": "Cancelled. Nothing was changed.",
  "assistant.unavailable":
    "The AI provider is unavailable right now. Nothing was changed; try again in a moment.",
  "assistant.invalid_reply":
    "The AI sent a reply that does not match the expected format, so it was discarded. Nothing was changed; try again.",
  "assistant.rate_limited": "Too many requests; wait a minute and try again.",
  "assistant.too_large":
    "This request is too large. Shorten the text or use a smaller architecture.",
  "assistant.bad_request": "The AI service refused the request.",
};

const fail = (code: AssistantErrorCode, message?: string): AssistantFailure => ({
  ok: false,
  code,
  message: message ? plainText(message).slice(0, 400) || FAILURE_TEXT[code] : FAILURE_TEXT[code],
});

const rec = (v: unknown): Record<string, unknown> | undefined =>
  typeof v === "object" && v !== null && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : undefined;

/** Map an HTTP status and error body (`{ok:false, code, message}`) to a stable client failure. */
export function mapAssistantError(status: number, data: unknown): AssistantFailure {
  const body = rec(data) ?? {};
  const code = typeof body["code"] === "string" ? body["code"] : "";
  const serverMessage =
    typeof body["message"] === "string" && body["message"].length <= 600
      ? body["message"]
      : undefined;
  if (code.endsWith("not_configured")) return fail("assistant.not_configured");
  if (code.endsWith("timeout") || status === 504) return fail("assistant.timeout");
  if (code.endsWith("rate_limited") || status === 429) return fail("assistant.rate_limited");
  if (code.endsWith("invalid_reply") || code.includes("schema"))
    return fail("assistant.invalid_reply");
  if (code.endsWith("unavailable") || status === 502 || status === 503)
    return fail("assistant.unavailable");
  if (status === 413 || code.includes("too_long") || code.includes("too_large"))
    return fail("assistant.too_large", serverMessage);
  if (status === 404 || status === 405 || status === 501) return fail("assistant.not_available");
  if (status === 400 || status === 403 || status === 415)
    return fail("assistant.bad_request", serverMessage);
  return fail(
    "assistant.unavailable",
    serverMessage ?? `The AI service failed (HTTP ${status}). Nothing was changed.`,
  );
}

/** The request body for a workflow; refuses text over the cap before anything is sent. */
export function buildAssistantBody<W extends WorkflowName>(
  workflow: W,
  input: AssistantInputs[W],
): { ok: true; body: string } | AssistantFailure {
  const text = (input as { text?: unknown; instruction?: unknown; question?: unknown }) ?? {};
  for (const t of [text.text, text.instruction, text.question])
    if (typeof t === "string" && t.length > ASSISTANT_LIMITS.maxPromptChars)
      return fail(
        "assistant.too_large",
        `The text is longer than ${ASSISTANT_LIMITS.maxPromptChars} characters.`,
      );
  const body = JSON.stringify({ workflow, input });
  if (new TextEncoder().encode(body).byteLength > ASSISTANT_MAX_BODY_BYTES)
    return fail("assistant.too_large");
  return { ok: true, body };
}

/** Find the reply object inside the success envelope (`result`, `reply`, `data` or the schema key). */
function replyPayload(body: Record<string, unknown>, workflow: WorkflowName): unknown {
  for (const key of ["result", "reply", "data", workflow]) {
    const v = rec(body[key]);
    if (v) return v;
  }
  return undefined;
}

/** Interpret a response: validates the reply against the workflow's closed schema. */
export function readAssistantResponse<W extends WorkflowName>(
  workflow: W,
  status: number,
  data: unknown,
): AssistantResult<W> {
  const body = rec(data);
  if (!body) return mapAssistantError(status, data);
  if (body["ok"] !== true) return mapAssistantError(status, body);
  if (status !== 200) return fail("assistant.invalid_reply");
  const payload = replyPayload(body, workflow);
  if (!payload) return fail("assistant.invalid_reply");
  const parsed = SCHEMAS[workflow].safeParse(payload);
  if (!parsed.success) return fail("assistant.invalid_reply");
  const meta = rec(body["meta"]);
  const version =
    meta && typeof meta["promptVersion"] === "string" && meta["promptVersion"].length <= 40
      ? `prompt ${meta["promptVersion"]}`
      : "";
  const short = (v: unknown, n: number): string =>
    typeof v === "string" ? plainText(v).slice(0, n) : "";
  return {
    ok: true,
    reply: parsed.data as WorkflowReplies[W],
    provider: short(body["provider"], 40) || "AI",
    model: short(body["model"], 120),
    version,
  };
}

export interface CallOptions {
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

/** Explicit user action only: one POST, one validated reply (or a clear failure). */
export async function callAssistant<W extends WorkflowName>(
  workflow: W,
  input: AssistantInputs[W],
  options: CallOptions = {},
): Promise<AssistantResult<W>> {
  const built = buildAssistantBody(workflow, input);
  if (!built.ok) return built;
  const fetchImpl = options.fetchImpl ?? fetch;
  const ctrl = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    ctrl.abort();
  }, options.timeoutMs ?? ASSISTANT_TIMEOUT_MS);
  const outer = options.signal;
  const onAbort = (): void => ctrl.abort();
  if (outer?.aborted) ctrl.abort();
  else outer?.addEventListener("abort", onAbort, { once: true });
  try {
    const res = await fetchImpl(ASSISTANT_ENDPOINT, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: built.body,
      credentials: "omit",
      cache: "no-store",
      signal: ctrl.signal,
    });
    const data: unknown = await res.json().catch(() => undefined);
    return readAssistantResponse(workflow, res.status, data);
  } catch {
    if (timedOut) return fail("assistant.timeout");
    if (ctrl.signal.aborted) return fail("assistant.cancelled");
    return fail("assistant.not_available");
  } finally {
    clearTimeout(timer);
    outer?.removeEventListener("abort", onAbort);
  }
}
