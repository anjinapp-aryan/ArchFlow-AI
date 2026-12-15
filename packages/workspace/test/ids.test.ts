import { describe, expect, it } from "vitest";
import {
  ID_PATTERN,
  assertId,
  encodeId,
  isId,
  newId,
  seededIds,
  seededRandom,
} from "../src/ids.ts";
import { canonicalJSON, hashCanonical, jsonByteLength, sha256Hex } from "../src/hash.ts";
import { WorkspaceError } from "../src/provider.ts";

describe("ids", () => {
  it("are prefix + '_' + 22 Crockford characters and match the contract pattern", () => {
    for (const prefix of ["p", "d", "v", "a", "w"] as const) {
      const id = newId(prefix);
      expect(id).toMatch(ID_PATTERN);
      expect(id.startsWith(prefix + "_")).toBe(true);
      expect(id).toHaveLength(24);
    }
  });

  it("are unique (10,000 draws, no collision) and use the full alphabet", () => {
    const ids = new Set<string>();
    const chars = new Set<string>();
    for (let i = 0; i < 10_000; i++) {
      const id = newId("d");
      ids.add(id);
      for (const c of id.slice(2)) chars.add(c);
    }
    expect(ids.size).toBe(10_000);
    expect(chars.size).toBe(32);
  });

  it("encode exactly the top 110 bits, MSB first", () => {
    expect(encodeId(new Uint8Array(14))).toBe("0".repeat(22));
    expect(encodeId(new Uint8Array(14).fill(0xff))).toBe("Z".repeat(22));
    const b = new Uint8Array(14);
    b[0] = 0b10000_000; // first 5 bits = 16 -> "G"
    expect(encodeId(b)).toBe("G" + "0".repeat(21));
    const last = new Uint8Array(14);
    last[13] = 0b0000_0100; // bit 110 (index 109) set -> last char = 1
    expect(encodeId(last)).toBe("0".repeat(21) + "1");
    last[13] = 0b0000_0011; // bits 111-112 are not used
    expect(encodeId(last)).toBe("0".repeat(22));
  });

  it("validate prefix and alphabet", () => {
    const id = newId("p");
    expect(isId(id)).toBe(true);
    expect(isId(id, "p")).toBe(true);
    expect(isId(id, "d")).toBe(false);
    expect(isId("p_" + "I".repeat(22))).toBe(false); // I is not Crockford
    expect(isId("p_" + "0".repeat(21))).toBe(false);
    expect(isId("x_" + "0".repeat(22))).toBe(false);
    expect(isId(42)).toBe(false);
    expect(() => assertId("nope", "p")).toThrow(WorkspaceError);
    try {
      assertId("nope", "p");
    } catch (e) {
      expect((e as WorkspaceError).code).toBe("invalid");
    }
  });

  it("seeded ids are deterministic per seed and differ between seeds", () => {
    const a = seededIds(7);
    const b = seededIds(7);
    const c = seededIds(8);
    const sa = [a("p"), a("d"), a("v")];
    expect([b("p"), b("d"), b("v")]).toEqual(sa);
    expect(c("p")).not.toBe(sa[0]);
    expect(new Set(sa).size).toBe(3);
    const r = seededRandom(1);
    const x = new Uint8Array(14);
    r(x);
    expect([...x].some((v) => v !== 0)).toBe(true);
  });
});

describe("canonicalJSON and hashes", () => {
  it("quotes strings and keys, so differently typed values never collide", () => {
    expect(canonicalJSON({ a: "1" })).not.toBe(canonicalJSON({ a: 1 }));
    expect(canonicalJSON({ a: "x,b:y" })).not.toBe(canonicalJSON({ a: "x", b: "y" }));
    expect(canonicalJSON({ a: null })).not.toBe(canonicalJSON({ a: "null" }));
    expect(canonicalJSON({ a: true })).not.toBe(canonicalJSON({ a: "true" }));
    expect(canonicalJSON(["a,b"])).not.toBe(canonicalJSON(["a", "b"]));
    expect(canonicalJSON({ 'a":1,"b': 2 })).not.toBe(canonicalJSON({ a: 1, b: 2 }));
  });

  it("sorts keys, drops undefined members and matches JSON for plain data", () => {
    expect(canonicalJSON({ b: 1, a: [1, "x", null], c: undefined })).toBe(
      '{"a":[1,"x",null],"b":1}',
    );
    const doc = { z: { y: 1, x: [true, false] }, s: 'q"\n' };
    expect(JSON.parse(canonicalJSON(doc))).toEqual(doc);
    expect(canonicalJSON([undefined])).toBe("[null]");
  });

  it("rejects values that are not plain JSON", () => {
    for (const bad of [
      NaN,
      Infinity,
      { f: () => 1 },
      { d: new Date(0) },
      { m: new Map() },
      10n,
      Symbol("s"),
    ]) {
      expect(() => canonicalJSON(bad)).toThrow(WorkspaceError);
    }
    const cyc: Record<string, unknown> = {};
    cyc.self = cyc;
    expect(() => canonicalJSON(cyc)).toThrow(/cyclic/);
    const shared = { x: 1 };
    expect(canonicalJSON({ a: shared, b: shared })).toBe('{"a":{"x":1},"b":{"x":1}}');
  });

  it("hashes are SHA-256 hex and key-order independent", async () => {
    expect(await sha256Hex("abc")).toBe(
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    );
    expect(await hashCanonical({ a: 1, b: 2 })).toBe(await hashCanonical({ b: 2, a: 1 }));
    expect(await hashCanonical({ a: "1" })).not.toBe(await hashCanonical({ a: 1 }));
    expect(jsonByteLength({ s: "é" })).toBe(10);
  });
});
