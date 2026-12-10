import { describe, expect, it } from "vitest";
import {
  FAILURE_TEXT,
  RequestGate,
  callAssistant,
  mapAssistantError,
  readAssistantResponse,
  retryAfterSeconds,
} from "../src/assistant-client.ts";

/**
 * Browser side of rate limits, truncation and the one-request-at-a-time guard. Node only; the
 * fetch is a mock (no network).
 */

const context = {
  documentName: "x",
  fingerprint: "abc",
  components: [],
  relationships: [],
  boundaries: [],
};
const chatInput = { question: "why?", history: [], context };
const chatReply = {
  schema: "archflow.chat/1",
  answer: "Because.",
  componentIds: [],
  relationshipIds: [],
  requirementIds: [],
  adrIds: [],
  basis: "inferred",
  wantsChange: false,
  followUps: [],
};
const json = (status: number, body: unknown, headers: Record<string, string> = {}): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });
const RATE_LIMITED = {
  ok: false,
  code: "llm.rate_limited",
  message: "Too many AI requests from your connection.",
  retryAfter: 60,
};

describe("rate-limit failures", () => {
  it("say the limit is per minute, that input is kept, and when to retry", () => {
    const f = mapAssistantError(429, RATE_LIMITED, "60");
    expect(f.code).toBe("assistant.rate_limited");
    expect(f.retryAfterSeconds).toBe(60);
    expect(f.message).toMatch(/per minute/);
    expect(f.message).toMatch(/input is kept/);
    expect(f.message).toMatch(/in about 60 seconds/);
    expect(f.message).toMatch(/alternatives counts as 3/);
  });

  it("use Retry-After first, then the body's retryAfter, else 60 s", () => {
    expect(mapAssistantError(429, RATE_LIMITED, "17").retryAfterSeconds).toBe(17);
    expect(mapAssistantError(429, { ...RATE_LIMITED, retryAfter: 30 }).retryAfterSeconds).toBe(30);
    expect(mapAssistantError(429, {}).retryAfterSeconds).toBe(60);
    expect(retryAfterSeconds("1")).toBe(1);
    expect(retryAfterSeconds("abc")).toBe(60);
    expect(retryAfterSeconds("0")).toBe(60);
    expect(retryAfterSeconds("-5")).toBe(60);
    expect(retryAfterSeconds("Wed, 21 Oct 2026 07:28:00 GMT")).toBe(60);
    expect(retryAfterSeconds("999999")).toBe(3600);
    expect(mapAssistantError(429, RATE_LIMITED, "1").message).toMatch(/in about 1 second\b/);
    expect(mapAssistantError(429, RATE_LIMITED, "300").message).toMatch(/in about 5 minutes/);
  });

  it("the site-wide limit (llm.busy) is told apart from the per-connection one", () => {
    const f = mapAssistantError(429, { ok: false, code: "llm.busy", message: "busy" }, "60");
    expect(f.code).toBe("assistant.busy");
    expect(f.retryAfterSeconds).toBe(60);
    expect(f.message).toMatch(/busy for everyone/);
    expect(f.message).toMatch(/per minute/);
  });

  it("a 429 without a code still maps to rate_limited", () => {
    expect(mapAssistantError(429, undefined).code).toBe("assistant.rate_limited");
  });

  it("callAssistant reads Retry-After from the response and makes exactly one request", async () => {
    let calls = 0;
    const fetchImpl = (() => {
      calls++;
      return Promise.resolve(json(429, RATE_LIMITED, { "Retry-After": "42" }));
    }) as unknown as typeof fetch;
    const r = await callAssistant("chat", chatInput, { fetchImpl });
    expect(calls).toBe(1);
    expect(r).toMatchObject({ ok: false, code: "assistant.rate_limited", retryAfterSeconds: 42 });
    if (!r.ok) expect(r.message).toMatch(/in about 42 seconds/);
  });
});

describe("truncated replies", () => {
  it("map to a clear failure that says nothing was changed", () => {
    const f = mapAssistantError(502, {
      ok: false,
      code: "llm.truncated",
      message: "The AI answer was too long.",
    });
    expect(f.code).toBe("assistant.truncated");
    expect(f.message).toBe(FAILURE_TEXT["assistant.truncated"]);
    expect(f.message).toMatch(/cut off/);
    expect(f.message).toMatch(/Nothing was changed/);
    expect(f.retryAfterSeconds).toBeUndefined();
  });

  it("an error envelope never yields a reply, even if it carries one", () => {
    const r = readAssistantResponse("chat", 502, {
      ok: false,
      code: "llm.truncated",
      message: "cut",
      result: chatReply,
    });
    expect(r.ok).toBe(false);
    expect(r).not.toHaveProperty("reply");
  });

  it("a cut-off JSON body is discarded, not partially used", async () => {
    const fetchImpl = (() =>
      Promise.resolve(
        new Response(JSON.stringify({ ok: true, result: chatReply }).slice(0, 60), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      )) as unknown as typeof fetch;
    const r = await callAssistant("chat", chatInput, { fetchImpl });
    expect(r).toMatchObject({ ok: false });
    expect(r).not.toHaveProperty("reply");
  });
});

describe("one request at a time", () => {
  it("a double click sends one request; the second click gets undefined", async () => {
    const gate = new RequestGate();
    let calls = 0;
    let release!: () => void;
    const fetchImpl = (() => {
      calls++;
      return new Promise<Response>((resolve) => {
        release = () => resolve(json(200, { ok: true, result: chatReply }));
      });
    }) as unknown as typeof fetch;
    const click = () =>
      gate.run((signal) => callAssistant("chat", chatInput, { signal, fetchImpl }));
    const first = click();
    const second = click();
    expect(gate.busy).toBe(true);
    expect(await second).toBeUndefined();
    expect(calls).toBe(1);
    release();
    expect(await first).toMatchObject({ ok: true });
    expect(gate.busy).toBe(false);
    expect(calls).toBe(1);
  });

  it("nothing is retried after a failure; the next click sends a new request", async () => {
    const gate = new RequestGate();
    let calls = 0;
    const fetchImpl = (() => {
      calls++;
      return Promise.resolve(json(429, RATE_LIMITED, { "Retry-After": "60" }));
    }) as unknown as typeof fetch;
    const r = await gate.run((signal) => callAssistant("chat", chatInput, { signal, fetchImpl }));
    expect(r).toMatchObject({ ok: false, code: "assistant.rate_limited" });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(calls).toBe(1);
    expect(gate.busy).toBe(false);
    await gate.run((signal) => callAssistant("chat", chatInput, { signal, fetchImpl }));
    expect(calls).toBe(2);
  });

  it("reports busy changes and is released when the request throws", async () => {
    const gate = new RequestGate();
    const seen: boolean[] = [];
    await expect(
      gate.run(
        () => Promise.reject(new Error("boom")),
        (b) => seen.push(b),
      ),
    ).rejects.toThrow("boom");
    expect(seen).toEqual([true, false]);
    expect(gate.busy).toBe(false);
  });

  it("cancel aborts the request in flight and frees the gate", async () => {
    const gate = new RequestGate();
    const fetchImpl = ((_url: string, init: RequestInit) =>
      new Promise<Response>((_, reject) =>
        init.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true }),
      )) as unknown as typeof fetch;
    const p = gate.run((signal) => callAssistant("chat", chatInput, { signal, fetchImpl }));
    gate.cancel();
    expect(await p).toMatchObject({ ok: false, code: "assistant.cancelled" });
    expect(gate.busy).toBe(false);
  });
});
