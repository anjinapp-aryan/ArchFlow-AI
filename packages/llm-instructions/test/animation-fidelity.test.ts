import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { CanonicalDocument, PacketEvent } from "@archflow/canonical-model";
import { toEngineDocument } from "@archflow/renderer-adapter";
import { textToAnimation } from "@archflow/scenario-synthesizer";
import { defaultPromptLibrary } from "../src/prompts.ts";
import { renderInstructions, validateScenario, type InstructionScenario } from "../src/scenario.ts";
import { loadCases } from "./evaluate.ts";

/**
 * Animation fidelity: what the instructions say must be exactly what plays. Each instruction
 * event is compared at four stages:
 *   1. the instruction events (the validated reply, rendered as Describe instructions),
 *   2. the canonical directed connectors the text parser builds,
 *   3. the timeline the synthesizer generates (packets, in order, per scenario flow),
 *   4. the engine document's playback steps (what playback and video export play).
 * A packet always travels the way its connector's arrow points: an answer gets its own return
 * connector instead of riding backwards on the request's arrow.
 * Engine playback geometry and the exported WebM are checked in the browser tests
 * (`animation-fidelity.browser.test.ts`, `apps/web/test/redis-fidelity.browser.test.ts`).
 */

const lib = defaultPromptLibrary();
const REDIS = lib.examples.find((e) => e.id === "redis-spring-boot-cache-aside")!;
const FIXTURE = readFileSync(
  new URL("../../../fixtures/regression/redis-cache-aside.txt", import.meta.url),
  "utf8",
);

const valid = (reply: unknown): InstructionScenario => {
  const v = validateScenario(reply);
  if (!v.ok) throw new Error(v.problems.join("; "));
  return v.scenario;
};

interface Played {
  doc: CanonicalDocument;
  label: (id: string) => string;
  packets: PacketEvent[];
  /** Packets of the flow named after a scenario. */
  flow: (name: string) => PacketEvent[];
}
function play(s: InstructionScenario): Played {
  const r = textToAnimation(renderInstructions(s));
  if (!r.ok) throw new Error(JSON.stringify(r.errors));
  expect(r.warnings).toEqual([]);
  const doc = r.document;
  const names = new Map(doc.diagram.nodes.map((n) => [n.id, n.label]));
  const packets = doc.scenario!.events.filter((e): e is PacketEvent => e.type === "packet");
  return {
    doc,
    label: (id) => names.get(id)!,
    packets,
    flow: (name) => {
      const f = doc.scenario!.flows.find((x) => x.label === name)!;
      return packets.filter((p) => p.flowId === f.id);
    },
  };
}
/** What the viewer reads on a packet: its own label, or its connector's. */
const shown = (doc: CanonicalDocument, p: PacketEvent): string =>
  p.label ?? doc.diagram.edges.find((e) => e.id === p.edgeId)?.label ?? "";

const MISS = [
  ["Client", "Spring Boot API", "GET /api/products/101"],
  ["Spring Boot API", "Redis", "GET product:101"],
  ["Redis", "Spring Boot API", "cache miss (nil)"],
  ["Spring Boot API", "PostgreSQL", "SELECT product 101 (example table products)"],
  ["PostgreSQL", "Spring Boot API", "product row"],
  ["Spring Boot API", "Redis", "SET product:101 {product JSON} EX 300"],
  ["Redis", "Spring Boot API", "OK"],
  ["Spring Boot API", "Client", "HTTP 200 product JSON"],
];
const HIT = [
  ["Client", "Spring Boot API", "GET /api/products/101"],
  ["Spring Boot API", "Redis", "GET product:101"],
  ["Redis", "Spring Boot API", "cache hit {product JSON}"],
  ["Spring Boot API", "Client", "HTTP 200 product JSON"],
];

describe("Redis cache-aside animation fidelity", () => {
  const scenario = valid(REDIS.reply);
  const played = play(scenario);
  const { doc, label } = played;

  it("the regression fixture is the golden example's instructions", () => {
    expect(FIXTURE).toBe(renderInstructions(scenario));
  });

  it("1. instruction events: 8 on a cache miss, 4 on a cache hit", () => {
    const steps = (name: string) =>
      scenario.scenarios.find((x) => x.name === name)!.steps.map((s) => [s.from, s.to, s.label]);
    expect(steps("Cache miss")).toEqual(MISS);
    expect(steps("Cache hit")).toEqual(HIT);
  });

  it("2. canonical model: one directed connector per direction, no duplicate components", () => {
    expect(doc.diagram.nodes.map((n) => n.label)).toEqual([
      "Client",
      "Spring Boot API",
      "Redis",
      "PostgreSQL",
    ]);
    const edges = doc.diagram.edges.map(
      (e) => `${label(e.from)} -> ${label(e.to)} ${e.direction} ${e.interaction}`,
    );
    expect(edges).toEqual([
      "Client -> Spring Boot API forward sync_request",
      "Spring Boot API -> Redis forward sync_request",
      "Redis -> Spring Boot API forward response",
      "Spring Boot API -> PostgreSQL forward sync_request",
      "PostgreSQL -> Spring Boot API forward response",
      "Spring Boot API -> Client forward response",
    ]);
    // every instruction event has a connector pointing its way
    for (const [from, to] of [...MISS, ...HIT])
      expect(
        doc.diagram.edges.some((e) => label(e.from) === from && label(e.to) === to),
        `${from} -> ${to}`,
      ).toBe(true);
  });

  it("3. timeline: every event once, in order, on the connector pointing its way", () => {
    const rows = (ps: PacketEvent[]) => ps.map((p) => [label(p.from), label(p.to), shown(doc, p)]);
    expect(rows(played.flow("Cache miss"))).toEqual(MISS);
    expect(rows(played.flow("Cache hit"))).toEqual(HIT);
    const byId = new Map(doc.diagram.edges.map((e) => [e.id, e]));
    for (const p of played.packets) {
      const e = byId.get(p.edgeId!)!;
      expect([e.from, e.to], `${label(p.from)} -> ${label(p.to)}`).toEqual([p.from, p.to]);
    }
    // strictly ordered, and the miss path ends before the hit path starts
    for (let i = 1; i < played.packets.length; i++)
      expect(played.packets[i]!.t).toBeGreaterThanOrEqual(
        played.packets[i - 1]!.t + played.packets[i - 1]!.durationMs,
      );
  });

  it("3. timeline: requests and responses look different; every response answers its call", () => {
    const look = (ps: PacketEvent[]) => ps.map((p) => `${p.variant}/${p.shape}`);
    expect(look(played.flow("Cache miss"))).toEqual([
      "request/capsule",
      "request/diamond", // GET into the cache
      "response/diamond", // cache miss
      "request/capsule",
      "response/square", // database row
      "request/diamond", // SET with value and expiry
      "response/diamond", // OK acknowledgement, back to the API
      "response/dot",
    ]);
    expect(look(played.flow("Cache hit"))).toEqual([
      "request/capsule",
      "request/diamond",
      "response/diamond", // cache hit with the value
      "response/dot",
    ]);
    const byId = new Map(played.packets.map((p) => [p.id, p]));
    for (const p of played.packets.filter((x) => x.variant === "response")) {
      const q = byId.get(p.respondsTo!)!;
      expect([q.from, q.to]).toEqual([p.to, p.from]);
      expect(p.edgeId).not.toBe(q.edgeId); // the answer has its own return connector
    }
  });

  it("3. timeline: the cache-hit path has Redis in it, and no database or cache write", () => {
    const hit = played.flow("Cache hit");
    expect(hit.some((p) => label(p.to) === "Redis")).toBe(true);
    expect(hit.some((p) => label(p.from) === "Redis")).toBe(true);
    expect(hit.some((p) => [label(p.from), label(p.to)].includes("PostgreSQL"))).toBe(false);
    expect(hit.some((p) => /\bSET\b/.test(shown(doc, p)))).toBe(false);
    // Redis is shown working while it answers
    const redis = doc.diagram.nodes.find((n) => n.label === "Redis")!.id;
    const f = doc.scenario!.flows.find((x) => x.label === "Cache hit")!.id;
    expect(
      doc.scenario!.events.some(
        (e) => e.type === "node_state" && e.nodeId === redis && e.flowId === f,
      ),
    ).toBe(true);
  });

  it("3. timeline: each scenario starts with its caption", () => {
    const notes = doc.scenario!.events.filter((e) => e.type === "note");
    for (const name of ["Cache miss", "Cache hit"]) {
      const first = played.flow(name)[0]!;
      expect(
        notes.some((n) => n.type === "note" && n.text === name && n.t <= first.t),
        name,
      ).toBe(true);
    }
  });

  it("4. engine document: the playback steps are the same events on the same directed connectors", () => {
    const a = toEngineDocument(doc, { groups: "flatten" });
    if (!a.ok) throw new Error(JSON.stringify(a.errors));
    const steps = a.document.scenario.steps.filter((s) => s.type === "message");
    expect(steps.map((s) => [s.from, s.to, s.edgeId])).toEqual(
      played.packets.map((p) => [p.from, p.to, p.edgeId]),
    );
    const edges = new Map(a.document.edges.map((e) => [e.id, e]));
    for (const s of steps) {
      const e = edges.get(s.edgeId!)!;
      expect([e.from, e.to]).toEqual([s.from, s.to]);
    }
    // the engine shows each step's own label (packet label, or its connector's label)
    expect(steps.map((s) => s.label || edges.get(s.edgeId!)!.label)).toEqual(
      [...MISS, ...HIT].map(([, , l]) => l),
    );
  });
});

describe("every golden example and evaluation reference plays along its arrows", () => {
  const sources = [
    ...lib.examples.map((e) => [`example ${e.id}`, e.reply] as const),
    ...loadCases().map((c) => [`case ${c.id}`, c.reference] as const),
  ];
  it.each(sources)("%s", (_name, reply) => {
    const { doc, packets, label } = play(valid(reply));
    const byId = new Map(doc.diagram.edges.map((e) => [e.id, e]));
    for (const p of packets) {
      const e = byId.get(p.edgeId!)!;
      // health-check probes and their answers share one monitoring connector (probe channel)
      if (e.interaction === "monitoring") continue;
      const along =
        e.direction === "both" ||
        e.direction === "none" ||
        (e.direction === "forward" ? e.from === p.from : e.to === p.from);
      expect(along, `${label(p.from)} -> ${label(p.to)} on ${e.id}`).toBe(true);
    }
    // no component appears twice under the same name
    const names = doc.diagram.nodes.map((n) => n.label.toLowerCase());
    expect(new Set(names).size).toBe(names.length);
  });
});
