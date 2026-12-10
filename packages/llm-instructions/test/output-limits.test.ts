import { describe, expect, it } from "vitest";
import {
  MAX_OUTPUT_TOKENS,
  defaultPromptLibrary,
  explainArchitecture,
  handleAssistantRequest,
  handleExplainRequest,
  handleInstructionsRequest,
  isTruncatedReply,
  isUnterminatedJson,
  readAssistantRequest,
  readLlmConfig,
  runAssistant,
  type AssistantRequest,
  type ConfigResult,
  type LlmConfig,
} from "../src/index.ts";
import { ALTERNATIVES, CHAT, requestBody } from "./assistant-fixtures.ts";
import { CONTEXT as EXPLAIN_CONTEXT, REPLY as EXPLAIN_REPLY } from "./explain-fixtures.ts";
import { FAKE_ENV, REDIS_SCENARIO, scriptedFetch } from "./helpers.ts";

/**
 * Output token cap, truncation and wasted provider calls. Mocked providers only: no paid API is
 * ever called. Every test asserts the exact number of provider calls.
 */

function config(env: Record<string, string> = FAKE_ENV): LlmConfig {
  const c = readLlmConfig(env);
  if (!c.ok) throw new Error(c.message);
  return c.config;
}
const configured: ConfigResult = { ok: true, config: config() };
/** A checked request, as the handler passes it to `runAssistant`. */
function checked(body: string): AssistantRequest {
  const r = readAssistantRequest(body);
  if (!r.ok) throw new Error(r.message);
  return r.request;
}
const single = (id: "gemini" | "groq" | "nvidia"): LlmConfig =>
  config({ ...FAKE_ENV, LLM_PROVIDER: id });

/** A provider reply with an explicit finish reason (OpenAI-compatible shape). */
const finished = (content: string, finish_reason: string | null) => ({
  status: 200,
  body: { choices: [{ index: 0, message: { role: "assistant", content }, finish_reason }] },
});
const okReply = (v: unknown) => finished(JSON.stringify(v), "stop");
/** A JSON reply cut off mid-way, as a provider returns it at the token cap. */
const cut = (v: unknown) => JSON.stringify(v).slice(0, 200);

describe("the output token cap", () => {
  it("is sent as max_tokens <= 4000 to every provider, for every endpoint", async () => {
    // every provider fails over to the next so that each one is called once per endpoint
    const fail3 = () => scriptedFetch([{ status: 500 }, { status: 500 }, { status: 500 }]);
    const a = fail3();
    await handleAssistantRequest(requestBody("alternatives"), {
      config: configured,
      fetch: a.fetch,
    });
    const e = fail3();
    await handleExplainRequest(JSON.stringify({ mode: "architecture", context: EXPLAIN_CONTEXT }), {
      config: configured,
      fetch: e.fetch,
    });
    const i = fail3();
    await handleInstructionsRequest(JSON.stringify({ prompt: "redis cache with spring boot" }), {
      config: configured,
      fetch: i.fetch,
    });
    for (const calls of [a.calls, e.calls, i.calls]) {
      expect(calls.map((c) => c.url.split("/")[2])).toEqual([
        "generativelanguage.googleapis.com",
        "api.groq.com",
        "integrate.api.nvidia.com",
      ]);
      for (const c of calls) {
        expect(typeof c.body["max_tokens"]).toBe("number");
        expect(c.body["max_tokens"]).toBeLessThanOrEqual(MAX_OUTPUT_TOKENS);
        expect(c.body["max_tokens"]).toBeGreaterThan(0);
      }
    }
    // the assistant uses the full cap; it is never raised above it
    expect(a.calls[0]!.body["max_tokens"]).toBe(MAX_OUTPUT_TOKENS);
    expect(MAX_OUTPUT_TOKENS).toBe(4000);
  });

  it("is not raised for the repair attempt", async () => {
    const { fetch, calls } = scriptedFetch([okReply({ nope: 1 }), okReply(CHAT)]);
    const r = await runAssistant(checked(requestBody("chat")), single("gemini"), { fetch });
    expect(r.ok).toBe(true);
    expect(calls).toHaveLength(2);
    expect(calls.map((c) => c.body["max_tokens"])).toEqual([4000, 4000]);
  });
});

describe("truncation detection", () => {
  const choice = (content: string, finish_reason?: unknown) => ({
    message: { content },
    ...(finish_reason === undefined ? {} : { finish_reason }),
  });

  it("recognises each provider's cap signal", () => {
    const whole = JSON.stringify(CHAT);
    // OpenAI-compatible endpoints (Groq, NVIDIA, Gemini's compatibility layer)
    expect(isTruncatedReply(choice(whole, "length"))).toBe(true);
    // native spellings: Gemini MAX_TOKENS, Anthropic-style max_tokens
    expect(isTruncatedReply(choice(whole, "MAX_TOKENS"))).toBe(true);
    expect(isTruncatedReply(choice(whole, "max_tokens"))).toBe(true);
    expect(isTruncatedReply({ ...choice(whole), finishReason: "MAX_TOKENS" })).toBe(true);
    // a normal stop is not truncation, even for broken JSON (that is a repairable bad reply)
    expect(isTruncatedReply(choice(whole, "stop"))).toBe(false);
    expect(isTruncatedReply(choice(cut(CHAT), "stop"))).toBe(false);
    expect(isTruncatedReply(choice(whole, "STOP"))).toBe(false);
  });

  it("falls back to an unterminated JSON object when no finish reason is reported", () => {
    expect(isTruncatedReply(choice(cut(CHAT)))).toBe(true);
    expect(isTruncatedReply(choice(cut(CHAT), null))).toBe(true);
    expect(isTruncatedReply(choice(JSON.stringify(CHAT)))).toBe(false);
    expect(isUnterminatedJson('{"a": "unclosed')).toBe(true);
    expect(isUnterminatedJson('{"a": [1, 2')).toBe(true);
    expect(isUnterminatedJson('{"a": "brace } in a string"')).toBe(true);
    expect(isUnterminatedJson('{"a": "quote \\" and } inside"}')).toBe(false);
    expect(isUnterminatedJson('```json\n{"a": {"b": [1]}}\n```')).toBe(false);
    expect(isUnterminatedJson("no json at all")).toBe(false);
  });
});

describe("assistant: truncated replies", () => {
  const alternatives = checked(requestBody("alternatives"));

  it.each(["gemini", "groq", "nvidia"] as const)(
    "%s: a reply cut at the cap is rejected without a repair call and nothing is applied",
    async (id) => {
      const { fetch, calls } = scriptedFetch([finished(cut(ALTERNATIVES), "length")]);
      const r = await runAssistant(alternatives, single(id), {
        fetch,
      });
      expect(calls).toHaveLength(1);
      expect(r.ok).toBe(false);
      if (!r.ok) {
        expect(r.code).toBe("llm.truncated");
        expect(r.attempts.map((a) => a.outcome)).toEqual(["truncated"]);
        expect(r.message).toMatch(/too long/);
      }
    },
  );

  it("a complete-looking reply with finish_reason length is still never used", async () => {
    // the JSON parses and would validate, but the provider says it stopped at the cap
    const { fetch, calls } = scriptedFetch([finished(JSON.stringify(ALTERNATIVES), "length")]);
    const r = await runAssistant(alternatives, single("gemini"), { fetch });
    expect(calls).toHaveLength(1);
    expect(r).toMatchObject({ ok: false, code: "llm.truncated" });
  });

  it("truncation skips the repair but fails over once to each other provider", async () => {
    const { fetch, calls } = scriptedFetch([
      finished(cut(ALTERNATIVES), "length"),
      finished(cut(ALTERNATIVES), "MAX_TOKENS"),
      finished(cut(ALTERNATIVES), null),
    ]);
    const r = await handleAssistantRequest(requestBody("alternatives"), {
      config: configured,
      fetch,
    });
    // 3 routes, no repair: exactly 3 calls (the repair bound would allow 4)
    expect(calls).toHaveLength(3);
    expect(r.status).toBe(502);
    expect(r.body).toMatchObject({ ok: false, code: "llm.truncated" });
    if (!r.body.ok) {
      expect(r.body.attempts?.map((a) => a.outcome)).toEqual([
        "truncated",
        "truncated",
        "truncated",
      ]);
      expect(r.body).not.toHaveProperty("result");
    }
  });

  it("a truncated reply then a good one from the next provider succeeds, unrepaired", async () => {
    const { fetch, calls } = scriptedFetch([
      finished(cut(ALTERNATIVES), "length"),
      okReply(ALTERNATIVES),
    ]);
    const r = await handleAssistantRequest(requestBody("alternatives"), {
      config: configured,
      fetch,
    });
    expect(calls).toHaveLength(2);
    expect(r.body.ok).toBe(true);
    if (r.body.ok) {
      expect(r.body.meta.repaired).toBe(false);
      expect(r.body.attempts.map((a) => a.outcome)).toEqual(["truncated", "ok"]);
    }
  });

  it("a truncated repair attempt moves on: still at most routes + 1 calls", async () => {
    const { fetch, calls } = scriptedFetch([
      okReply({ nope: 1 }), // gemini: bad reply -> the one repair
      finished(cut(ALTERNATIVES), "length"), // gemini repair: truncated
      finished(cut(ALTERNATIVES), "length"), // groq: truncated, no repair left anyway
      okReply({ nope: 2 }), // nvidia: bad reply, repair already used
    ]);
    const r = await handleAssistantRequest(requestBody("alternatives"), {
      config: configured,
      fetch,
    });
    expect(calls).toHaveLength(4);
    expect(r.body).toMatchObject({ ok: false, code: "llm.invalid_reply" });
  });
});

describe("assistant: failures a retry cannot fix make no extra calls", () => {
  it.each([
    [429, "rate_limited"],
    [401, "auth_rejected"],
    [403, "auth_rejected"],
    [400, "http_error"],
    [413, "http_error"],
    [500, "http_error"],
  ])(
    "provider HTTP %i: one call per provider, never a repair on the same one",
    async (status, outcome) => {
      const { fetch, calls } = scriptedFetch([{ status }, { status }, { status }, okReply(CHAT)]);
      const r = await handleAssistantRequest(requestBody("chat"), { config: configured, fetch });
      expect(calls).toHaveLength(3);
      expect(new Set(calls.map((c) => c.url))).toHaveProperty("size", 3);
      expect(r.status).toBe(502);
      expect(r.body).toMatchObject({ ok: false, code: "llm.unavailable" });
      if (!r.body.ok) expect(r.body.attempts?.every((a) => a.outcome === outcome)).toBe(true);
    },
  );

  it("a reply with no message is not repaired (there is nothing to feed back)", async () => {
    const { fetch, calls } = scriptedFetch([
      { status: 200, body: { choices: [] } },
      { status: 200, body: {} },
      { status: 200, body: { choices: [{ index: 0, message: {} }] } },
    ]);
    const r = await handleAssistantRequest(requestBody("chat"), { config: configured, fetch });
    expect(calls).toHaveLength(3);
    expect(r.body.ok).toBe(false);
  });

  it("a request refused by the handler never reaches a provider", async () => {
    const { fetch, calls } = scriptedFetch([okReply(CHAT)]);
    const deps = { config: configured, fetch };
    expect((await handleAssistantRequest("x".repeat(60_000), deps)).status).toBe(413);
    expect((await handleAssistantRequest("{not json", deps)).status).toBe(400);
    expect(
      (await handleAssistantRequest(JSON.stringify({ workflow: "nope", input: {} }), deps)).status,
    ).toBe(400);
    expect(
      (await handleAssistantRequest(JSON.stringify({ workflow: "chat", input: {} }), deps)).status,
    ).toBe(400);
    expect(calls).toHaveLength(0);
  });

  it("a cancelled request makes no further calls", async () => {
    const ctl = new AbortController();
    const { fetch, calls } = scriptedFetch(["hang", okReply(CHAT)]);
    const p = handleAssistantRequest(requestBody("chat"), {
      config: configured,
      fetch,
      signal: ctl.signal,
    });
    ctl.abort();
    const r = await p;
    expect(calls).toHaveLength(1);
    expect(r.body.ok).toBe(false);
  });
});

describe("explain: truncated replies", () => {
  it("are rejected with llm.truncated, one call per provider and no repair", async () => {
    const { fetch, calls } = scriptedFetch([
      finished(cut(EXPLAIN_REPLY), "length"),
      finished(cut(EXPLAIN_REPLY), "length"),
      finished(cut(EXPLAIN_REPLY), "length"),
    ]);
    const r = await explainArchitecture(
      { mode: "architecture", context: EXPLAIN_CONTEXT },
      config(),
      {
        fetch,
        library: defaultPromptLibrary(),
      },
    );
    expect(calls).toHaveLength(3);
    expect(r).toMatchObject({ ok: false, code: "llm.truncated" });
  });
});

describe("instructions: truncated replies", () => {
  it("are never used; the next provider is tried once", async () => {
    const { fetch, calls } = scriptedFetch([
      finished(cut(REDIS_SCENARIO), "length"),
      okReply(REDIS_SCENARIO),
    ]);
    const r = await handleInstructionsRequest(
      JSON.stringify({ prompt: "redis cache with spring boot" }),
      { config: configured, fetch },
    );
    expect(calls).toHaveLength(2);
    expect(r.body.ok).toBe(true);
    expect(r.body.attempts?.map((a) => a.outcome)).toEqual(["truncated", "ok"]);
  });
});
