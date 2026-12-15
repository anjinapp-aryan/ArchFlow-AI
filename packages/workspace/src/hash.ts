import { WorkspaceError } from "./provider.ts";

/**
 * Canonical JSON: object keys sorted by code unit, no whitespace, `undefined` members dropped (as
 * `JSON.stringify` does). Only plain JSON values are accepted: non-finite numbers, functions,
 * symbols, bigints, class instances and cycles raise `WorkspaceError("invalid")`, so two equal
 * documents always hash equal and nothing is silently coerced.
 */
export function canonicalJSON(value: unknown): string {
  const seen = new Set<object>();
  const walk = (v: unknown): string => {
    if (v === null) return "null";
    switch (typeof v) {
      case "string":
      case "boolean":
        return JSON.stringify(v);
      case "number":
        if (!Number.isFinite(v)) throw new WorkspaceError("invalid", "non-finite number");
        return JSON.stringify(v);
      case "object":
        break;
      default:
        throw new WorkspaceError("invalid", `${typeof v} is not JSON`);
    }
    const o = v as object;
    if (seen.has(o)) throw new WorkspaceError("invalid", "cyclic value");
    seen.add(o);
    let out: string;
    if (Array.isArray(o)) {
      out = "[" + o.map((x) => (x === undefined ? "null" : walk(x))).join(",") + "]";
    } else {
      const proto = Object.getPrototypeOf(o);
      if (proto !== Object.prototype && proto !== null)
        throw new WorkspaceError("invalid", "only plain objects are JSON");
      const rec = o as Record<string, unknown>;
      out =
        "{" +
        Object.keys(rec)
          .filter((k) => rec[k] !== undefined)
          .sort()
          .map((k) => JSON.stringify(k) + ":" + walk(rec[k]))
          .join(",") +
        "}";
    }
    seen.delete(o);
    return out;
  };
  return walk(value);
}

/**
 * Keys refused in every stored JSON value (canonical documents, artifact payloads, version
 * artifacts, import bundles). `__proto__` can replace an object's prototype when copied by
 * assignment; `constructor` and `prototype` are refused with it so that one rule applies to every
 * write path and to import: whatever can be stored can also be exported and imported again.
 */
export const FORBIDDEN_JSON_KEYS: ReadonlySet<string> = new Set([
  "__proto__",
  "constructor",
  "prototype",
]);

/** Path of the first own key in `FORBIDDEN_JSON_KEYS` anywhere in `value`, or null. */
export function forbiddenKeyPath(value: unknown, maxDepth = 256): string | null {
  const walk = (v: unknown, depth: number, path: string): string | null => {
    if (v === null || typeof v !== "object" || depth > maxDepth) return null;
    const entries: Array<[string, unknown]> = Array.isArray(v)
      ? v.map((x, i) => [String(i), x])
      : Object.keys(v).map((k) => [k, (v as Record<string, unknown>)[k]]);
    for (const [k, x] of entries) {
      if (!Array.isArray(v) && FORBIDDEN_JSON_KEYS.has(k)) return `${path}/${k}`;
      const found = walk(x, depth + 1, `${path}/${k}`);
      if (found) return found;
    }
    return null;
  };
  return walk(value, 0, "");
}

/**
 * Describe the first reason `value` is not plain JSON data (or null when it is): only plain
 * objects, arrays, strings, finite numbers, booleans and null; no prototype-pollution keys.
 */
export function jsonSafetyIssue(value: unknown, maxDepth = 64): string | null {
  const walk = (v: unknown, depth: number, path: string): string | null => {
    if (depth > maxDepth) return `${path || "/"}: nested too deeply`;
    if (v === null || typeof v === "string" || typeof v === "boolean") return null;
    if (typeof v === "number")
      return Number.isFinite(v) ? null : `${path || "/"}: non-finite number`;
    if (Array.isArray(v)) {
      for (let i = 0; i < v.length; i++) {
        const issue = walk(v[i], depth + 1, `${path}/${i}`);
        if (issue) return issue;
      }
      return null;
    }
    if (typeof v === "object") {
      const proto = Object.getPrototypeOf(v) as unknown;
      if (proto !== Object.prototype && proto !== null) return `${path || "/"}: not a plain object`;
      for (const key of Object.keys(v)) {
        if (FORBIDDEN_JSON_KEYS.has(key)) return `${path}/${key}: forbidden key`;
        const member = (v as Record<string, unknown>)[key];
        // an undefined member is absent in JSON (JSON.stringify and canonicalJSON drop it);
        // stored records can carry one, so an exported object must still be importable
        if (member === undefined) continue;
        const issue = walk(member, depth + 1, `${path}/${key}`);
        if (issue) return issue;
      }
      return null;
    }
    return `${path || "/"}: ${typeof v} is not JSON`;
  };
  return walk(value, 0, "");
}

export async function sha256Hex(input: string): Promise<string> {
  const subtle = (globalThis as { crypto?: Crypto }).crypto?.subtle;
  if (!subtle) throw new WorkspaceError("unavailable", "crypto.subtle is not available");
  const digest = await subtle.digest("SHA-256", new TextEncoder().encode(input));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

/** SHA-256 hex of the canonical JSON of `value` (version `contentHash`, bundle integrity). */
export async function hashCanonical(value: unknown): Promise<string> {
  return sha256Hex(canonicalJSON(value));
}

/** UTF-8 byte length of the JSON of `value`. */
export const jsonByteLength = (value: unknown): number =>
  new TextEncoder().encode(canonicalJSON(value)).length;

/**
 * Replace every string equal to a mapped id, anywhere in a JSON value (id remapping for project
 * copies and imports; shared by projects.ts and export-import.ts).
 */
export function remapStrings(value: unknown, map: ReadonlyMap<string, string>): unknown {
  if (typeof value === "string") return map.get(value) ?? value;
  if (Array.isArray(value)) return value.map((v) => remapStrings(v, map));
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) out[k] = remapStrings(v, map);
    return out;
  }
  return value;
}
