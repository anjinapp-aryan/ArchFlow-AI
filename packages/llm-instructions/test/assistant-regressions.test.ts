import { afterEach, describe, expect, it } from "vitest";
import {
  cleanReplyText,
  handleAssistantRequest,
  readLlmConfig,
  type ConfigResult,
} from "../src/index.ts";
import { CHANGE, CHAT, requestBody } from "./assistant-fixtures.ts";
import { FAKE_ENV, completion, scriptedFetch } from "./helpers.ts";

/**
 * Regression tests for the Phase 5 QA fix "`__proto__` keys in model replies": `cleanReplyText`
 * drops `__proto__`, `constructor` and `prototype` keys at every depth. The raw replies are built
 * as JSON text on purpose: `JSON.parse` creates `"__proto__"` as an own key, which is exactly what
 * a provider reply would contain. Mocked providers only.
 */

const DANGER = ["__proto__", "constructor", "prototype"] as const;

const configured = ((): ConfigResult => {
  const c = readLlmConfig(FAKE_ENV);
  if (!c.ok) throw new Error(c.message);
  return c;
})();

const EVIL = `{"polluted":"yes","answer":"injected <b>markup</b>","componentIds":["ghost"]}`;

/** A chat reply as raw JSON text with a dangerous key spliced in at the top level. */
const rawChat = (key: string): string => `{"${key}":${EVIL},${JSON.stringify(CHAT).slice(1, -1)}}`;

/** A change reply as raw JSON text with a dangerous key inside a nested operation object. */
function rawChange(key: string): string {
  const [first, ...more] = CHANGE.operations;
  if (first?.op !== "add_node") throw new Error("fixture changed");
  const node = JSON.stringify(first.node).slice(1, -1);
  const op = JSON.stringify({ ...first, node: "@NODE@" }).replace(
    '"@NODE@"',
    `{"${key}":${EVIL},${node}}`,
  );
  const ops = [op, ...more.map((o) => JSON.stringify(o))].join(",");
  return JSON.stringify({ ...CHANGE, operations: "@OPS@" }).replace('"@OPS@"', `[${ops}]`);
}

/** True when no object in `v` has a non-plain prototype or a dangerous own key. */
function plain(v: unknown): boolean {
  if (Array.isArray(v)) return v.every(plain);
  if (typeof v !== "object" || v === null) return true;
  if (Object.getPrototypeOf(v) !== Object.prototype) return false;
  for (const k of Object.keys(v)) if ((DANGER as readonly string[]).includes(k)) return false;
  return Object.values(v).every(plain);
}

afterEach(() => {
  // nothing a reply contained may reach the global prototype
  expect(({} as Record<string, unknown>)["polluted"]).toBeUndefined();
  expect(Object.prototype.hasOwnProperty.call(Object.prototype, "polluted")).toBe(false);
});

describe("reply sanitizing: dangerous keys", () => {
  it.each(DANGER)("cleanReplyText drops an own %s key at the top level and nested", (key) => {
    const top = JSON.parse(rawChat(key)) as Record<string, unknown>;
    const nested = JSON.parse(rawChange(key)) as { operations: { node: object }[] };
    // the danger is real: JSON.parse made it an own key
    expect(Object.prototype.hasOwnProperty.call(top, key)).toBe(true);
    expect(Object.prototype.hasOwnProperty.call(nested.operations[0]!.node, key)).toBe(true);
    for (const parsed of [top, nested]) {
      const cleaned = cleanReplyText(parsed).value;
      expect(plain(cleaned)).toBe(true);
      expect(JSON.stringify(cleaned)).not.toContain("polluted");
    }
    const cleanTop = cleanReplyText(top).value as Record<string, unknown>;
    expect(cleanTop["polluted"]).toBeUndefined();
    expect(cleanTop["answer"]).toBe(CHAT.answer);
    const cleanNested = cleanReplyText(nested).value as { operations: Record<string, unknown>[] };
    const node = cleanNested.operations[0]!["node"] as Record<string, unknown>;
    expect(node["polluted"]).toBeUndefined();
    expect(node["label"]).toBe("Cache");
  });

  it.each(DANGER)("a reply with an own %s key still parses, without the key", async (key) => {
    const { fetch, calls } = scriptedFetch([{ status: 200, body: completion(rawChat(key)) }]);
    const r = await handleAssistantRequest(requestBody("chat"), { config: configured, fetch });
    expect(calls).toHaveLength(1);
    expect(r.status).toBe(200);
    if (!r.body.ok) throw new Error(r.body.message);
    const result = r.body.result as unknown as Record<string, unknown>;
    expect(plain(result)).toBe(true);
    expect(result["polluted"]).toBeUndefined();
    expect(result["answer"]).toBe(CHAT.answer);
    expect(result["componentIds"]).toEqual(CHAT.componentIds);
    expect(JSON.stringify(r.body)).not.toContain("polluted");
    expect(JSON.stringify(r.body)).not.toContain("injected");
  });

  it.each(DANGER)(
    "a change reply with a nested own %s key still parses, without the key",
    async (key) => {
      const { fetch, calls } = scriptedFetch([{ status: 200, body: completion(rawChange(key)) }]);
      const r = await handleAssistantRequest(requestBody("change"), { config: configured, fetch });
      expect(calls).toHaveLength(1);
      expect(r.status).toBe(200);
      if (!r.body.ok) throw new Error(r.body.message);
      expect(plain(r.body.result)).toBe(true);
      const ops = (r.body.result as typeof CHANGE).operations;
      expect(ops.map((o) => o.opId)).toEqual(["op1", "op2"]);
      expect(JSON.stringify(r.body)).not.toContain("polluted");
    },
  );

  it("a required field supplied only through __proto__ is rejected cleanly, never inherited", async () => {
    const rest: Partial<typeof CHAT> = { ...CHAT };
    delete rest.answer;
    const raw = `{"__proto__":{"answer":"inherited answer"},${JSON.stringify(rest).slice(1, -1)}}`;
    expect(Object.keys(JSON.parse(raw) as object)).toContain("__proto__");
    const bad = { status: 200, body: completion(raw) };
    const { fetch, calls } = scriptedFetch([bad, bad, bad, bad]);
    const r = await handleAssistantRequest(requestBody("chat"), { config: configured, fetch });
    expect(calls.length).toBeGreaterThan(1);
    expect(r.status).toBe(502);
    expect(r.body.ok === false && r.body.code).toBe("llm.invalid_reply");
    expect(JSON.stringify(r.body)).not.toContain("inherited answer");
  });
});
