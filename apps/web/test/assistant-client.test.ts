import { describe, expect, it } from "vitest";
import { ASSISTANT_LIMITS } from "@archflow/architecture-intelligence";
import {
  ASSISTANT_ENDPOINT,
  buildAssistantBody,
  callAssistant,
  mapAssistantError,
  readAssistantResponse,
} from "../src/assistant-client.ts";

const chatReply = {
  schema: "archflow.chat/1",
  answer: "The queue decouples the API from the workers.",
  componentIds: ["api"],
  relationshipIds: [],
  requirementIds: [],
  adrIds: [],
  basis: "inferred",
  wantsChange: false,
  followUps: [],
};
const context = {
  documentName: "x",
  fingerprint: "abc",
  components: [],
  relationships: [],
  boundaries: [],
};
const chatInput = { question: "why?", history: [], context };

const json = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

describe("request building", () => {
  it("wraps the workflow and input", () => {
    const r = buildAssistantBody("chat", chatInput);
    expect(r.ok).toBe(true);
    if (r.ok) expect(JSON.parse(r.body)).toEqual({ workflow: "chat", input: chatInput });
  });

  it("refuses over-long text before anything is sent", () => {
    const r = buildAssistantBody("requirements", {
      text: "x".repeat(ASSISTANT_LIMITS.maxPromptChars + 1),
    });
    expect(r).toMatchObject({ ok: false, code: "assistant.too_large" });
  });

  it("refuses a body over the size cap", () => {
    const big = { ...context, documentName: "y".repeat(80_000) };
    expect(buildAssistantBody("review", { context: big })).toMatchObject({
      ok: false,
      code: "assistant.too_large",
    });
  });
});

describe("error mapping", () => {
  it.each([
    [503, { ok: false, code: "llm.not_configured", message: "no key" }, "assistant.not_configured"],
    [504, { ok: false, code: "llm.timeout", message: "t" }, "assistant.timeout"],
    [502, { ok: false, code: "llm.unavailable", message: "u" }, "assistant.unavailable"],
    [502, { ok: false, code: "llm.invalid_reply", message: "i" }, "assistant.invalid_reply"],
    [429, { ok: false, code: "llm.rate_limited", message: "r" }, "assistant.rate_limited"],
    [413, undefined, "assistant.too_large"],
    [404, undefined, "assistant.not_available"],
    [405, "nope", "assistant.not_available"],
    [400, { ok: false, code: "input.bad", message: "Bad input." }, "assistant.bad_request"],
  ])("HTTP %i %j -> %s", (status, body, code) => {
    const f = mapAssistantError(status, body);
    expect(f.ok).toBe(false);
    expect(f.code).toBe(code);
    expect(f.message.length).toBeGreaterThan(5);
  });

  it("never shows markup from a server message", () => {
    const f = mapAssistantError(400, {
      ok: false,
      code: "x",
      message: "<img src=x onerror=1>oops",
    });
    expect(f.message).not.toContain("<");
  });
});

describe("reply parsing", () => {
  it("accepts a valid reply in a known envelope and reads meta", () => {
    const r = readAssistantResponse("chat", 200, {
      ok: true,
      provider: "mock",
      model: "m",
      result: chatReply,
      meta: { promptVersion: "2.0.0" },
    });
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.reply.answer).toContain("queue");
      expect(r.provider).toBe("mock");
      expect(r.version).toBe("prompt 2.0.0");
    }
  });

  it("rejects replies that do not match the closed schema", () => {
    expect(
      readAssistantResponse("chat", 200, { ok: true, result: { ...chatReply, extra: 1 } }),
    ).toMatchObject({ ok: false, code: "assistant.invalid_reply" });
    expect(
      readAssistantResponse("chat", 200, { ok: true, result: { ...chatReply, basis: "nope" } }),
    ).toMatchObject({ ok: false, code: "assistant.invalid_reply" });
    expect(readAssistantResponse("chat", 200, { ok: true })).toMatchObject({
      ok: false,
      code: "assistant.invalid_reply",
    });
  });

  it("does not accept a reply of another workflow", () => {
    expect(readAssistantResponse("review", 200, { ok: true, result: chatReply })).toMatchObject({
      ok: false,
      code: "assistant.invalid_reply",
    });
  });
});

describe("callAssistant (mocked fetch)", () => {
  it("posts same-origin JSON without credentials and returns the validated reply", async () => {
    let seen: { url: string; init: RequestInit } | undefined;
    const r = await callAssistant("chat", chatInput, {
      fetchImpl: (async (url: string, init: RequestInit) => {
        seen = { url, init };
        return json(200, { ok: true, provider: "mock", model: "m", result: chatReply });
      }) as unknown as typeof fetch,
    });
    expect(r.ok).toBe(true);
    expect(seen?.url).toBe(ASSISTANT_ENDPOINT);
    expect(seen?.init.method).toBe("POST");
    expect(seen?.init.credentials).toBe("omit");
    expect(seen?.init.cache).toBe("no-store");
  });

  it("maps a provider failure", async () => {
    const r = await callAssistant("chat", chatInput, {
      fetchImpl: (async () =>
        json(503, {
          ok: false,
          code: "llm.not_configured",
          message: "n",
        })) as unknown as typeof fetch,
    });
    expect(r).toMatchObject({ ok: false, code: "assistant.not_configured" });
  });

  it("reports a network failure as not available", async () => {
    const r = await callAssistant("chat", chatInput, {
      fetchImpl: (async () => {
        throw new TypeError("failed");
      }) as unknown as typeof fetch,
    });
    expect(r).toMatchObject({ ok: false, code: "assistant.not_available" });
  });

  it("cancel aborts the request and says nothing was changed", async () => {
    const ctl = new AbortController();
    const p = callAssistant("chat", chatInput, {
      signal: ctl.signal,
      fetchImpl: ((_u: string, init: RequestInit) =>
        new Promise((_res, rej) => {
          init.signal!.addEventListener("abort", () => rej(new DOMException("a", "AbortError")));
        })) as unknown as typeof fetch,
    });
    ctl.abort();
    const r = await p;
    expect(r).toMatchObject({ ok: false, code: "assistant.cancelled" });
    expect(r.ok ? "" : r.message).toContain("Nothing was changed");
  });

  it("times out", async () => {
    const r = await callAssistant("chat", chatInput, {
      timeoutMs: 20,
      fetchImpl: ((_u: string, init: RequestInit) =>
        new Promise((_res, rej) => {
          init.signal!.addEventListener("abort", () => rej(new DOMException("a", "AbortError")));
        })) as unknown as typeof fetch,
    });
    expect(r).toMatchObject({ ok: false, code: "assistant.timeout" });
  });

  it("an unreadable body is an unavailable service, not a crash", async () => {
    const r = await callAssistant("chat", chatInput, {
      fetchImpl: (async () => new Response("<html>", { status: 502 })) as unknown as typeof fetch,
    });
    expect(r).toMatchObject({ ok: false, code: "assistant.unavailable" });
  });
});
