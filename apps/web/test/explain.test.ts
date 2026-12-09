import { describe, expect, it, vi } from "vitest";
import {
  CANONICAL_SCHEMA_ID,
  validateCanonical,
  type CanonicalDocument,
} from "@archflow/canonical-model";
import type { Comparison, Finding } from "@archflow/architecture-intelligence";
import {
  CONTEXT_MAX_BYTES,
  EXPLAIN_ENDPOINT,
  buildExplainContext,
  isSecretAttr,
  readExplainResponse,
  requestExplanation,
  walkthroughToStory,
  type WalkthroughStep,
} from "../src/explain.ts";

/** "Explain with AI" in the browser: bounded secret-free context, reply checks, story. Mocked fetch. */

const node = (
  id: string,
  label: string,
  kind = "service",
  extra: Record<string, unknown> = {},
) => ({
  id,
  label,
  kind,
  x: 0,
  y: 0,
  w: 120,
  h: 60,
  ...extra,
});

function makeDoc(): CanonicalDocument {
  const doc = {
    schema: CANONICAL_SCHEMA_ID,
    schemaMinor: 5,
    diagram: {
      id: "shop",
      name: "Shop",
      nodes: [
        node("web", "Web", "client"),
        node("api", "Orders API", "service", {
          groupId: "vpc",
          provenance: {
            format: "compose",
            ref: "service:api",
            type: "compose.service",
            attrs: {
              image: "shop/api:1.2",
              DB_PASSWORD: "[redacted]",
              API_TOKEN: "abc",
              DATABASE_URL: "postgres://user:pw@db/shop",
              replicas: "2",
            },
          },
        }),
        node("db", "Orders DB", "db", { groupId: "vpc" }),
      ],
      edges: [
        { id: "e1", from: "web", to: "api" },
        {
          id: "e2",
          from: "api",
          to: "db",
          provenance: { format: "compose", ref: "x", inferred: true },
        },
      ],
      groups: [{ id: "vpc", label: "VPC" }],
    },
  };
  const v = validateCanonical(doc);
  if (!v.ok || !v.value) throw new Error(JSON.stringify(v.errors));
  return v.value;
}

const REPLY = {
  ok: true,
  explanation: {
    title: "Shop",
    summary: "A web client calls an API backed by a database.",
    sections: [
      {
        heading: "Parts",
        points: [
          { text: "The API serves the web client.", basis: "source", refs: ["api", "e1"] },
          { text: "Kafka buffers orders.", basis: "source", refs: ["kafka"] },
          { text: "Overall it is a three tier design.", basis: "source", refs: [] },
        ],
      },
    ],
    walkthrough: [
      { title: "Entry", text: "Start at the web client.", nodeIds: ["web"], edgeIds: ["e1"] },
      { title: "Ghost", text: "Invented.", nodeIds: ["ghost"], edgeIds: [] },
    ],
  },
  dropped: 1,
  provider: "gemini",
  model: "m",
  attempts: [],
  progress: "",
  meta: { promptVersion: "1.5.0", mode: "architecture" },
};

function mockFetch(status: number, body: unknown) {
  const calls: { url: string; init: RequestInit }[] = [];
  const fetchImpl = ((url: string, init: RequestInit) => {
    calls.push({ url, init });
    return Promise.resolve(new Response(JSON.stringify(body), { status }));
  }) as unknown as typeof fetch;
  return { fetchImpl, calls };
}

describe("context", () => {
  it("is compact, deterministic and secret-free", () => {
    const doc = makeDoc();
    const a = buildExplainContext({ mode: "architecture", doc });
    expect(buildExplainContext({ mode: "architecture", doc })).toEqual(a);
    expect(a.truncated).toBe(false);
    const api = a.components.find((c) => c.id === "api")!;
    expect(api.boundary).toBe("VPC");
    expect(api.type).toBe("compose.service");
    expect(api.attrs).toEqual({ image: "shop/api:1.2", replicas: "2" });
    const s = JSON.stringify(a);
    for (const bad of ["[redacted]", "API_TOKEN", "DB_PASSWORD", "postgres://", "DATABASE_URL"])
      expect(s).not.toContain(bad);
    expect(a.relationships.find((r) => r.id === "e2")!.explicit).toBe(false);
    expect(isSecretAttr("region", "eu-west-1")).toBe(false);
    expect(isSecretAttr("x", "ghp_abcdefghijklmnop")).toBe(true);
  });

  it("never sends prototype-named attribute keys (the server refuses them)", () => {
    const doc = makeDoc();
    const api = doc.diagram.nodes.find((n) => n.id === "api")!;
    const attrs: Record<string, string> = {
      image: "shop/api:1.2",
      constructor: "x",
      prototype: "y",
    };
    Object.defineProperty(attrs, "__proto__", { value: "z", enumerable: true });
    api.provenance = { ...api.provenance!, attrs };
    const ctx = buildExplainContext({ mode: "architecture", doc });
    const sent = ctx.components.find((c) => c.id === "api")!;
    expect(sent.attrs).toEqual({ image: "shop/api:1.2" });
    for (const k of ["__proto__", "constructor", "prototype"])
      expect(JSON.stringify(ctx)).not.toContain(`"${k}"`);
  });

  it("is bounded: truncates deterministically and keeps the focused element", () => {
    const base = makeDoc();
    const nodes = Array.from({ length: 300 }, (_, i) =>
      node(`n${i}`, `Service number ${i} with a fairly long label`),
    );
    const edges = nodes.slice(1).map((n, i) => ({ id: `x${i}`, from: "n0", to: n.id }));
    const doc = validateCanonical({
      ...base,
      diagram: {
        ...base.diagram,
        nodes: [...base.diagram.nodes, ...nodes],
        edges: [...base.diagram.edges, ...edges],
      },
    });
    if (!doc.ok || !doc.value) throw new Error("fixture");
    const ctx = buildExplainContext({ mode: "component", focusId: "n299", doc: doc.value });
    expect(ctx.truncated).toBe(true);
    expect(new TextEncoder().encode(JSON.stringify(ctx)).byteLength).toBeLessThanOrEqual(
      CONTEXT_MAX_BYTES,
    );
    expect(ctx.components[0]!.id).toBe("n299");
    expect(ctx.counts?.components).toBe(303);
    expect(buildExplainContext({ mode: "component", focusId: "n299", doc: doc.value })).toEqual(
      ctx,
    );
  });

  it("includes findings (most severe first) and, in changes mode only, changes", () => {
    const doc = makeDoc();
    const finding = (id: string, severity: Finding["severity"]): Finding => ({
      id,
      ruleId: "r",
      severity,
      category: "resilience",
      title: id,
      nodeIds: ["db"],
      edgeIds: [],
      evidence: [],
      explanation: "",
      remediation: "",
      confidence: "high",
    });
    const comparison: Comparison = {
      changes: [
        {
          id: "component:modified:api",
          kind: "modified",
          target: "component",
          category: "configuration",
          beforeId: "api",
          afterId: "api",
          label: "Orders API",
          details: [
            { field: "image", before: "shop/api:1.1", after: "shop/api:1.2" },
            { field: "SECRET_KEY", before: "[redacted]", after: "[redacted]" },
          ],
        },
      ],
      summary: { added: 0, removed: 0, modified: 1, renamed: 0, unchanged: 2, ambiguous: 0 },
      nodeMatches: {},
    };
    const findings = [finding("a", "info"), finding("b", "error")];
    const plain = buildExplainContext({ mode: "architecture", doc, findings, comparison });
    expect(plain.findings!.map((f) => f.id)).toEqual(["b", "a"]);
    expect(plain.changes).toBeUndefined();
    const ch = buildExplainContext({ mode: "changes", doc, comparison });
    expect(ch.changes![0]!.details).toEqual([
      { field: "image", before: "shop/api:1.1", after: "shop/api:1.2" },
    ]);
  });
});

describe("requestExplanation", () => {
  it("POSTs on call only, same origin, no credentials, no cache; checks the reply", async () => {
    const doc = makeDoc();
    const { fetchImpl, calls } = mockFetch(200, REPLY);
    const r = await requestExplanation({ mode: "walkthrough", doc }, fetchImpl);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe(EXPLAIN_ENDPOINT);
    expect(calls[0]!.init).toMatchObject({
      method: "POST",
      credentials: "omit",
      cache: "no-store",
    });
    const sent = JSON.parse(String(calls[0]!.init.body)) as Record<string, unknown>;
    expect(Object.keys(sent).sort()).toEqual(["context", "mode"]);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const e = r.explanation;
    // unknown refs dropped (1 from the server + 1 point + 1 step here)
    expect(e.dropped).toBe(3);
    expect(e.sections[0]!.points.map((p) => p.basis)).toEqual(["source", "inferred"]);
    expect(e.walkthrough).toEqual([
      { title: "Entry", text: "Start at the web client.", nodeIds: ["web"], edgeIds: ["e1"] },
    ]);
    expect(e.provider).toBe("gemini");
    expect(e.version).toBe("prompt 1.5.0");
  });

  it("strips markup the server let through and rejects malformed replies", () => {
    const known = { nodes: new Set(["api"]), edges: new Set<string>() };
    const marked = structuredClone(REPLY);
    marked.explanation.title = "<b>Shop</b>";
    marked.explanation.sections[0]!.points = [
      { text: "Calls `eval(x)` at https://x.example", basis: "inferred", refs: ["api"] },
    ];
    marked.explanation.walkthrough = [];
    const r = readExplainResponse(200, marked, known);
    expect(r.ok && r.explanation.title).toBe("Shop");
    expect(r.ok && r.explanation.sections[0]!.points[0]!.text).toBe("Calls at");

    for (const bad of [
      { ok: true },
      { ok: true, explanation: { title: "t", summary: "s", sections: "x" } },
      { ok: true, explanation: { title: "x".repeat(121), summary: "s", sections: [] } },
    ])
      expect(readExplainResponse(200, bad, known)).toEqual({
        ok: false,
        message: "The AI service sent an unexpected reply.",
      });
  });

  it("maps errors to plain messages", async () => {
    const doc = makeDoc();
    const notHere = await requestExplanation(
      { mode: "architecture", doc },
      mockFetch(404, "<html>").fetchImpl,
    );
    expect(!notHere.ok && notHere.message).toMatch(/needs the server/);
    const server = await requestExplanation(
      { mode: "architecture", doc },
      mockFetch(502, { ok: false, code: "llm.invalid_reply", message: "Could not be used." })
        .fetchImpl,
    );
    expect(server).toEqual({ ok: false, message: "Could not be used." });
    const down = await requestExplanation({ mode: "architecture", doc }, (() =>
      Promise.reject(new TypeError("offline"))) as unknown as typeof fetch);
    expect(!down.ok && down.message).toMatch(/needs the server/);
  });

  it("times out", async () => {
    vi.useFakeTimers();
    try {
      const hang = ((_u: string, init: RequestInit) =>
        new Promise((_, reject) =>
          init.signal?.addEventListener("abort", () => reject(new Error("aborted"))),
        )) as unknown as typeof fetch;
      const p = requestExplanation({ mode: "architecture", doc: makeDoc() }, hang);
      await vi.advanceTimersByTimeAsync(150_000);
      expect(await p).toEqual({
        ok: false,
        message: "The AI service did not answer in time. Try again.",
      });
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("walkthroughToStory", () => {
  const steps: WalkthroughStep[] = [
    {
      title: "Entry",
      text: "Start at the web client.",
      nodeIds: ["web", "ghost"],
      edgeIds: ["e1"],
    },
    {
      title: "Data",
      text: "Orders go to the database.",
      nodeIds: ["api", "db"],
      edgeIds: ["e2", "nope"],
    },
  ];

  it("builds chapters that pass the canonical validator", () => {
    const doc = makeDoc();
    const story = walkthroughToStory(doc, steps);
    expect(story).toBeDefined();
    expect(story!.chapters.map((c) => c.id)).toEqual(["ai-ch-1", "ai-ch-2"]);
    expect(story!.chapters[0]).toMatchObject({
      title: "Entry",
      description: "Start at the web client.",
      fromMs: 0,
      durationMs: 5000,
      nodes: ["web"],
      edges: ["e1"],
    });
    expect(story!.chapters[1]!.edges).toEqual(["e2"]);
    expect(story!.chapters[0]!.captions).toHaveLength(1);
    const v = validateCanonical({ ...doc, story });
    expect(v.errors).toEqual([]);
    expect(v.ok).toBe(true);
  });

  it("caps chapters and returns undefined for nothing", () => {
    const doc = makeDoc();
    expect(walkthroughToStory(doc, [])).toBeUndefined();
    const many = Array.from({ length: 80 }, (_, i) => ({ ...steps[0]!, title: `S${i}` }));
    expect(walkthroughToStory(doc, many)!.chapters).toHaveLength(50);
  });
});
