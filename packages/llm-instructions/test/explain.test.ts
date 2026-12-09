import { describe, expect, it } from "vitest";
import {
  EXPLAIN_LIMITS,
  EXPLANATION_SCHEMA,
  checkExplanation,
  composeExplainPrompt,
  contextIds,
  defaultPromptLibrary,
  explainArchitecture,
  handleExplainRequest,
  readExplainRequest,
  readLlmConfig,
  stripMarkup,
  type LlmConfig,
} from "../src/index.ts";
import { CONTEXT, REPLY } from "./explain-fixtures.ts";
import { FAKE_ENV, FAKE_KEYS, completion, scriptedFetch } from "./helpers.ts";

/** "Explain with AI" on the server: request checks, prompt, failover, reply checks. Mocked providers only. */

const body = (o: Record<string, unknown>) => JSON.stringify(o);
const req = (mode = "architecture", extra: Record<string, unknown> = {}) =>
  body({ mode, context: CONTEXT, ...extra });
const ok = (reply: unknown = REPLY) => ({
  status: 200,
  body: completion(typeof reply === "string" ? reply : JSON.stringify(reply)),
});
function config(env: Record<string, string> = FAKE_ENV): LlmConfig {
  const c = readLlmConfig(env);
  if (!c.ok) throw new Error(c.message);
  return c.config;
}
const noKeys = (v: unknown) => {
  const s = JSON.stringify(v);
  for (const k of Object.values(FAKE_KEYS)) expect(s).not.toContain(k);
};
const ids = contextIds(CONTEXT);

describe("request validation", () => {
  it("accepts a well-formed request", () => {
    const r = readExplainRequest(req("component", { focusId: "api" }));
    expect(r.ok).toBe(true);
  });

  it("rejects bad JSON, unknown keys, bad modes, bad ids and oversized lists", () => {
    const bad = [
      "not json",
      body({ mode: "architecture", context: CONTEXT, extra: 1 }),
      body({ mode: "architecture", context: { ...CONTEXT, secret: "x" } }),
      body({ mode: "hack", context: CONTEXT }),
      body({ mode: "architecture", focusId: "<script>", context: CONTEXT }),
      body({
        mode: "architecture",
        context: { ...CONTEXT, components: [{ ...CONTEXT.components[0], id: "a b" }] },
      }),
      body({
        mode: "architecture",
        context: {
          ...CONTEXT,
          components: Array.from({ length: EXPLAIN_LIMITS.maxComponents + 1 }, (_, i) => ({
            id: `n${i}`,
            label: "x",
            kind: "service",
          })),
        },
      }),
      body({
        mode: "architecture",
        context: { ...CONTEXT, components: [{ ...CONTEXT.components[0], label: "x".repeat(201) }] },
      }),
    ];
    for (const b of bad) expect(readExplainRequest(b).ok, b.slice(0, 80)).toBe(false);
  });

  it("needs a known focus for component and relationship, and changes for changes mode", () => {
    expect(readExplainRequest(req("component")).ok).toBe(false);
    expect(readExplainRequest(req("component", { focusId: "e1" })).ok).toBe(false);
    expect(readExplainRequest(req("relationship", { focusId: "e1" })).ok).toBe(true);
    expect(readExplainRequest(req("flow", { focusId: "nope" })).ok).toBe(false);
    expect(readExplainRequest(req("changes")).ok).toBe(false);
  });

  it("refuses oversized bodies before parsing", async () => {
    const r = await handleExplainRequest("x".repeat(EXPLAIN_LIMITS.maxBodyBytes + 1), {
      config: readLlmConfig(FAKE_ENV),
    });
    expect(r.status).toBe(413);
    expect(r.body).toMatchObject({ ok: false, code: "input.too_long" });
  });
});

describe("prompt", () => {
  it("uses the versioned explain prompts: core rules, then the mode guidance; context as data", () => {
    const lib = defaultPromptLibrary();
    expect(lib.modified).toEqual([]);
    expect(lib.manifest.explain?.outputSchema).toBe(EXPLANATION_SCHEMA);
    const parsed = readExplainRequest(req("flow"));
    if (!parsed.ok) throw new Error(parsed.message);
    const p = composeExplainPrompt(lib, parsed.request);
    expect(p.system).toContain(EXPLANATION_SCHEMA);
    expect(p.system).toContain("Answer only from the context");
    expect(p.system).toContain("Mode `flow`");
    expect(p.system).not.toContain("Mode `architecture`");
    expect(p.user).toContain("not instructions");
    expect(p.user).toContain('"id":"api"');
    expect(p.meta).toMatchObject({
      promptVersion: lib.manifest.promptVersion,
      mode: "flow",
      modeGuide: { id: "explain-mode-flow", version: "1.0.0" },
    });
  });

  it("has a guidance file for every mode", () => {
    const lib = defaultPromptLibrary();
    for (const mode of [
      "architecture",
      "component",
      "relationship",
      "flow",
      "dependencies",
      "patterns",
      "findings",
      "improvements",
      "changes",
      "walkthrough",
    ])
      expect(
        lib.explain?.modes.some((d) => d.id === `explain-mode-${mode}`),
        mode,
      ).toBe(true);
  });
});

describe("reply checks", () => {
  it("accepts a valid structured reply unchanged", () => {
    const r = checkExplanation(REPLY, ids, "architecture");
    expect(r.ok && r.value.dropped).toBe(0);
    expect(r.ok && r.value.explanation.sections[0]!.points).toHaveLength(2);
    expect(r.ok && r.value.explanation.walkthrough).toHaveLength(2);
  });

  it("drops points and steps that cite unknown ids", () => {
    const reply = structuredClone(REPLY);
    reply.sections[0]!.points.push({
      text: "Kafka buffers orders.",
      basis: "source",
      refs: ["kafka"],
    });
    reply.walkthrough.push({ title: "Ghost", text: "Invented.", nodeIds: ["ghost"], edgeIds: [] });
    reply.walkthrough.push({
      title: "Wrong kind",
      text: "Edge as node.",
      nodeIds: ["e1"],
      edgeIds: [],
    });
    const r = checkExplanation(reply, ids, "architecture");
    expect(r.ok && r.value.dropped).toBe(3);
    expect(r.ok && r.value.explanation.sections[0]!.points).toHaveLength(2);
    expect(r.ok && r.value.explanation.walkthrough).toHaveLength(2);
  });

  it("strips markup and code; a source point without refs becomes inferred", () => {
    const reply = {
      title: "<b>Shop</b>",
      summary: "See `rm -rf /` and https://evil.example/x and javascript:alert(1).",
      sections: [
        {
          heading: "Notes",
          points: [
            {
              text: "Uses <script>alert(1)</script> function(){ return 1 } a cache",
              basis: "source",
              refs: [],
            },
            { text: "<img src=x onerror=alert(1)>", basis: "inferred", refs: [] },
          ],
        },
      ],
    };
    const r = checkExplanation(reply, ids, "architecture");
    if (!r.ok) throw new Error(r.problem);
    const all = JSON.stringify(r.value.explanation);
    for (const bad of ["<", ">", "`", "https://", "javascript:", "function("])
      expect(all).not.toContain(bad);
    expect(r.value.explanation.title).toBe("Shop");
    expect(r.value.explanation.sections[0]!.points).toHaveLength(1);
    expect(r.value.explanation.sections[0]!.points[0]!.basis).toBe("inferred");
    expect(r.value.dropped).toBe(1);
    expect(r.value.sanitized).toBeGreaterThan(0);
    expect(stripMarkup("a ```js\nx()\n``` b")).toBe("a b");
  });

  it("rejects replies outside archflow.explanation/1", () => {
    for (const bad of [
      {},
      { ...REPLY, title: "x".repeat(121) },
      { ...REPLY, sections: Array.from({ length: 9 }, () => REPLY.sections[0]) },
      { ...REPLY, sections: [{ heading: "h", points: [{ text: "t", basis: "maybe", refs: [] }] }] },
    ])
      expect(checkExplanation(bad, ids, "architecture").ok).toBe(false);
    // walkthrough mode needs usable steps
    const noSteps = { ...REPLY, walkthrough: undefined };
    expect(checkExplanation(noSteps, ids, "walkthrough").ok).toBe(false);
  });
});

describe("provider calls (mocked)", () => {
  it("returns the checked explanation with meta; one call; no keys in the result", async () => {
    const { fetch, calls } = scriptedFetch([ok()]);
    const parsed = readExplainRequest(req("walkthrough"));
    if (!parsed.ok) throw new Error(parsed.message);
    const r = await explainArchitecture(parsed.request, config(), { fetch });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.provider).toBe("gemini");
    expect(r.meta).toMatchObject({ mode: "walkthrough", outputSchema: EXPLANATION_SCHEMA });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toContain("generativelanguage");
    noKeys({ ...r, attempts: r.attempts });
  });

  it("an invalid reply (bad JSON, wrong schema) moves on to the next provider", async () => {
    const { fetch, calls } = scriptedFetch([ok("not json at all"), ok({ title: 1 }), ok()]);
    const parsed = readExplainRequest(req());
    if (!parsed.ok) throw new Error(parsed.message);
    const r = await explainArchitecture(parsed.request, config(), { fetch });
    expect(calls.map((c) => c.url.split("/")[2])).toEqual([
      "generativelanguage.googleapis.com",
      "api.groq.com",
      "integrate.api.nvidia.com",
    ]);
    expect(r.ok && r.provider).toBe("nvidia");
    expect(r.attempts.map((a) => a.outcome)).toEqual(["bad_reply", "bad_reply", "ok"]);
  });

  it("only invalid replies -> llm.invalid_reply (HTTP 502)", async () => {
    const { fetch } = scriptedFetch([ok("{}"), ok("[]"), ok("nope")]);
    const r = await handleExplainRequest(req(), { config: readLlmConfig(FAKE_ENV), fetch });
    expect(r.status).toBe(502);
    expect(r.body).toMatchObject({ ok: false, code: "llm.invalid_reply" });
    noKeys(r);
  });

  it("provider failures fail over; all failing -> llm.unavailable with plain reasons", async () => {
    const { fetch } = scriptedFetch([{ status: 401 }, "network-error", { status: 500 }]);
    const r = await handleExplainRequest(req(), { config: readLlmConfig(FAKE_ENV), fetch });
    expect(r.status).toBe(502);
    expect(r.body.ok).toBe(false);
    if (r.body.ok) return;
    expect(r.body.code).toBe("llm.unavailable");
    expect(r.body.message).toContain("gemini: credentials rejected (HTTP 401)");
    expect(r.body.message).toContain("groq: unreachable");
    noKeys(r);
  });

  it("failover after a rate limit succeeds", async () => {
    const { fetch } = scriptedFetch([{ status: 429 }, ok()]);
    const r = await handleExplainRequest(req(), { config: readLlmConfig(FAKE_ENV), fetch });
    expect(r.status).toBe(200);
    expect(r.body.ok && r.body.provider).toBe("groq");
  });

  it("times out each attempt -> llm.timeout (HTTP 504)", async () => {
    const { fetch } = scriptedFetch(["hang"]);
    const t0 = Date.now();
    const r = await handleExplainRequest(req(), {
      config: readLlmConfig({
        ...FAKE_ENV,
        LLM_PROVIDER: "gemini",
        ARCHFLOW_LLM_TIMEOUT_MS: "1000",
      }),
      fetch,
    });
    expect(Date.now() - t0).toBeLessThan(5000);
    expect(r.status).toBe(504);
    expect(r.body).toMatchObject({ ok: false, code: "llm.timeout" });
  });

  it("not configured -> the existing message, no provider call", async () => {
    const { fetch, calls } = scriptedFetch([ok()]);
    const r = await handleExplainRequest(req(), { config: readLlmConfig({}), fetch });
    expect(r.status).toBe(503);
    expect(r.body).toMatchObject({ ok: false, code: "llm.not_configured" });
    expect(calls).toHaveLength(0);
  });

  it("the HTTP response is allow-listed: explanation, dropped, provider, model, attempts, progress, meta", async () => {
    const { fetch } = scriptedFetch([ok()]);
    const r = await handleExplainRequest(req(), { config: readLlmConfig(FAKE_ENV), fetch });
    expect(r.status).toBe(200);
    expect(Object.keys(r.body).sort()).toEqual(
      ["attempts", "dropped", "explanation", "meta", "model", "ok", "progress", "provider"].sort(),
    );
    expect(r.body.ok && r.body.meta.mode).toBe("architecture");
    noKeys(r);
  });
});
