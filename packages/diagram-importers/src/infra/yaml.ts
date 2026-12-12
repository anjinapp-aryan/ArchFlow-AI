import {
  LineCounter,
  Pair,
  Scalar,
  YAMLMap,
  isMap,
  isNode,
  isPair,
  isScalar,
  isSeq,
  parseAllDocuments,
  type Document,
} from "yaml";
import type { Issues } from "../common.ts";

/**
 * Safe YAML for the infrastructure importers (`yaml`, ISC, eemeli/yaml). YAML 1.2 core schema
 * only: no custom or language-specific tags (`!!js/function`, `!!python/object` stay plain
 * strings or fail), alias expansion capped (billion-laughs), duplicate keys reported, document
 * count and nesting bounded. Values are converted to plain JSON data; nothing is executed or
 * fetched.
 */

export const YAML_LIMITS = { maxDocuments: 1000, maxAliasCount: 100, maxDepth: 64 } as const;

export interface YamlDoc {
  /** Plain JSON value of the document (null for an empty document). */
  value: unknown;
  /** 0-based index in the stream. */
  index: number;
  /** 1-based line where the document starts. */
  line: number;
  /** 1-based line of the value at `path` inside this document, if it exists. */
  lineAt(path: readonly (string | number)[]): number | undefined;
}

function depth(v: unknown, d = 0): number {
  if (d > YAML_LIMITS.maxDepth) return d;
  if (Array.isArray(v)) return v.reduce((m: number, x) => Math.max(m, depth(x, d + 1)), d + 1);
  if (v && typeof v === "object")
    return Object.values(v).reduce((m: number, x) => Math.max(m, depth(x, d + 1)), d + 1);
  return d;
}

/**
 * Offset of the first repeated scalar key of any mapping (merge keys `<<` excepted), else
 * undefined. Iterative; aliases are not followed.
 */
function duplicateKey(root: unknown): number | undefined {
  const stack: unknown[] = [root];
  while (stack.length) {
    const n = stack.pop();
    if (isMap(n)) {
      const seen = new Set<unknown>();
      for (const p of n.items) {
        const k = isScalar(p.key) ? p.key.value : p.key;
        if (k !== "<<" && isScalar(p.key)) {
          if (seen.has(k)) return p.key.range?.[0] ?? 0;
          seen.add(k);
        }
        stack.push(p.key, p.value);
      }
    } else if (isSeq(n)) for (const x of n.items) stack.push(x);
  }
  return undefined;
}

/**
 * Rewrites local tags named in `tags` (CloudFormation short forms such as `!Ref X`,
 * `!GetAtt A.B`, `!Sub "..."`) into their long, plain-data form (`{ Ref: X }`,
 * `{ "Fn::GetAtt": "A.B" }`, `{ "Fn::Sub": "..." }`; `!Condition` becomes `{ Condition: ... }`).
 * Nothing is evaluated: the tagged value is kept as written. Iterative; aliases are not followed.
 * Returns the tag names that were rewritten.
 */
function rewriteTags(doc: Document.Parsed, tags: ReadonlySet<string>): Set<string> {
  const done = new Set<string>();
  const wrap = (n: unknown): unknown => {
    const tag = isNode(n) ? n.tag : undefined;
    if (!tag || !tag.startsWith("!") || tag.startsWith("!!") || !tags.has(tag.slice(1))) return n;
    const name = tag.slice(1);
    done.add(name);
    (n as { tag?: string }).tag = undefined;
    const m = new YAMLMap();
    m.items.push(
      new Pair(new Scalar(name === "Ref" || name === "Condition" ? name : `Fn::${name}`), n),
    );
    return m;
  };
  doc.contents = wrap(doc.contents) as typeof doc.contents;
  const stack: unknown[] = [doc.contents];
  while (stack.length) {
    const n = stack.pop();
    if (isMap(n) || isSeq(n)) {
      const items = n.items as unknown[];
      for (let i = 0; i < items.length; i++) {
        const it = items[i];
        if (isPair(it)) {
          it.value = wrap(it.value);
          stack.push(it.value);
        } else {
          items[i] = wrap(it);
          stack.push(items[i]);
        }
      }
    }
  }
  return done;
}

/**
 * Parse a (multi-document) YAML stream. Errors become `<format>.yaml_error` issues with a line;
 * documents with errors are skipped, the others are returned. `intrinsicTags` names local tags
 * (without `!`) that are rewritten to plain data instead of being reported as unresolved
 * (CloudFormation short-form intrinsics; see `rewriteTags`).
 */
export function parseYamlStream(
  text: string,
  issues: Issues,
  format: string,
  intrinsicTags?: ReadonlySet<string>,
): YamlDoc[] {
  const lc = new LineCounter();
  let docs: Document.Parsed[];
  try {
    docs = parseAllDocuments(text, {
      lineCounter: lc,
      schema: "core",
      customTags: [],
      resolveKnownTags: false,
      // checked below in linear time: the library's own check scans every earlier pair of a
      // mapping for each key (quadratic; ~7 s for a 1 MB mapping of 35k entries)
      uniqueKeys: false,
      prettyErrors: false,
      merge: true,
    }) as Document.Parsed[];
  } catch (e) {
    issues.error(
      `${format}.yaml_error`,
      `YAML could not be read: ${(e as Error).message.slice(0, 200)}`,
    );
    return [];
  }
  if (!Array.isArray(docs)) return [];
  if (docs.length > YAML_LIMITS.maxDocuments) {
    issues.error(
      `${format}.too_many_documents`,
      `more than ${YAML_LIMITS.maxDocuments} YAML documents`,
    );
    return [];
  }
  const out: YamlDoc[] = [];
  const keyIndex = new WeakMap<object, Map<string, unknown>>();
  docs.forEach((doc, index) => {
    const start = doc.contents?.range?.[0] ?? doc.range?.[0] ?? 0;
    const line = lc.linePos(start).line;
    if (doc.errors.length > 0) {
      const e = doc.errors[0]!;
      const at = e.pos?.[0] !== undefined ? lc.linePos(e.pos[0]).line : line;
      issues.error(
        `${format}.yaml_error`,
        `YAML error in document ${index + 1}: ${e.message.split("\n")[0]!.slice(0, 200)}`,
        `line ${at}`,
      );
      return;
    }
    const rewritten = intrinsicTags ? rewriteTags(doc, intrinsicTags) : undefined;
    const dup = duplicateKey(doc.contents);
    if (dup !== undefined) {
      issues.error(
        `${format}.yaml_error`,
        `YAML error in document ${index + 1}: Map keys must be unique`,
        `line ${lc.linePos(dup).line}`,
      );
      return;
    }
    for (const w of doc.warnings)
      if (!rewritten?.has(/^Unresolved tag: !(\w+)/.exec(w.message)?.[1] ?? ""))
        issues.warnOnce(
          `${format}.yaml_warning`,
          `YAML: ${w.message.split("\n")[0]!.slice(0, 200)}`,
        );
    let value: unknown;
    try {
      value = doc.toJS({ maxAliasCount: YAML_LIMITS.maxAliasCount });
    } catch (e) {
      issues.error(
        `${format}.yaml_error`,
        `YAML document ${index + 1} could not be expanded: ${(e as Error).message.slice(0, 200)}`,
        `line ${line}`,
      );
      return;
    }
    if (depth(value) > YAML_LIMITS.maxDepth) {
      issues.error(
        `${format}.too_deep`,
        `YAML document ${index + 1} is nested more than ${YAML_LIMITS.maxDepth} levels`,
      );
      return;
    }
    out.push({
      value: value ?? null,
      index,
      line,
      lineAt(path) {
        // Walks the node tree with a per-mapping key index (built once, on first use), so
        // looking up every one of N entries of a big mapping is O(N), not O(N^2) as with
        // `doc.getIn`, which scans a mapping's pairs linearly on every call.
        let n: unknown = doc.contents;
        for (const seg of path) {
          if (isMap(n)) {
            let index = keyIndex.get(n);
            if (!index) {
              index = new Map();
              for (const p of n.items) {
                const k = String(isScalar(p.key) ? p.key.value : p.key);
                if (!index.has(k)) index.set(k, p.value);
              }
              keyIndex.set(n, index);
            }
            n = index.get(String(seg));
          } else if (isSeq(n)) n = typeof seg === "number" ? n.items[seg] : undefined;
          else return undefined;
        }
        const r = isNode(n) ? n.range : undefined;
        return r ? lc.linePos(r[0]).line : undefined;
      },
    });
  });
  return out;
}

/** Narrowing helpers for untrusted parsed data. */
export const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
export const asString = (v: unknown): string | undefined =>
  typeof v === "string"
    ? v
    : typeof v === "number" || typeof v === "boolean"
      ? String(v)
      : undefined;
export const asArray = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
