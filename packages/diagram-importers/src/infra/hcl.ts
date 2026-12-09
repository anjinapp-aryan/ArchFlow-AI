/**
 * Bounded, safe parser for Terraform's HCL2 native syntax and its JSON syntax (`.tf.json`).
 *
 * No permissively licensed pure-JS HCL2 parser exists, so this is a small hand-written one. It
 * parses the STRUCTURE of a configuration (blocks with labels, attributes, literal values,
 * lists, objects, strings and heredocs) and keeps every other expression (references, function
 * calls, conditionals, operators, for-expressions, splats) as opaque source text, from which the
 * traversal references (`aws_lb.web.arn`, `var.x`, `module.m.out`, `data.t.n.id`, ...) are
 * extracted. Nothing is ever evaluated or executed.
 *
 * Limits: nesting depth (blocks, brackets and template interpolations together) and the token
 * count are bounded; every loop consumes input, so malformed text ends in an `HclError` with a
 * line number, never a hang or a crash.
 */

export const HCL_LIMITS = { maxDepth: 64, maxTokens: 1_000_000, maxTemplateDepth: 16 } as const;

export type HclValue =
  | { kind: "string"; value: string; template: boolean; refs: string[]; line: number }
  | { kind: "number"; value: number; line: number }
  | { kind: "bool"; value: boolean; line: number }
  | { kind: "null"; line: number }
  | { kind: "list"; items: HclValue[]; line: number }
  | { kind: "object"; entries: HclEntry[]; line: number }
  | { kind: "expr"; text: string; refs: string[]; line: number };

export interface HclEntry {
  key: string;
  value: HclValue;
  line: number;
}
export interface HclAttribute {
  name: string;
  value: HclValue;
  line: number;
}
export interface HclBlock {
  type: string;
  labels: string[];
  body: HclBody;
  line: number;
}
export interface HclBody {
  attributes: HclAttribute[];
  blocks: HclBlock[];
}

export interface HclError {
  message: string;
  line: number;
  /** True when a size/depth limit was hit (the input may be valid but is refused). */
  limit: boolean;
}
export type HclParseResult = { ok: true; body: HclBody } | { ok: false; error: HclError };

class HclFailure extends Error {
  readonly line: number;
  readonly limit: boolean;
  constructor(message: string, line: number, limit = false) {
    super(message);
    this.line = line;
    this.limit = limit;
  }
}

type TokKind = "ident" | "number" | "string" | "punct" | "nl" | "eof";
interface Tok {
  k: TokKind;
  v: string;
  s: number;
  e: number;
  line: number;
  /** String / heredoc: contains `${...}` or `%{...}` sequences. */
  tmpl?: boolean;
  /** String / heredoc: tokens of the interpolation sequences (for reference extraction). */
  inner?: Tok[];
}

const IDENT_START = /[\p{L}_]/u;
const IDENT_PART = /[\p{L}\p{N}_-]/u;
const PUNCT3 = ["..."];
const PUNCT2 = ["==", "!=", "<=", ">=", "&&", "||", "=>"];
const PUNCT1 = "{}[]()=,:.?!+-*/%<>~";
const OPEN = new Set(["{", "[", "("]);
const CLOSE = new Set(["}", "]", ")"]);

interface Budget {
  tokens: number;
}

class Lexer {
  pos: number;
  line: number;
  private readonly src: string;
  private readonly budget: Budget;
  private readonly tdepth: number;
  constructor(src: string, budget: Budget, tdepth: number, line = 1) {
    this.src = src;
    this.budget = budget;
    this.tdepth = tdepth;
    this.pos = 0;
    this.line = line;
  }

  all(): Tok[] {
    const out: Tok[] = [];
    for (;;) {
      const t = this.next();
      out.push(t);
      if (t.k === "eof") return out;
    }
  }

  private count(): void {
    if (++this.budget.tokens > HCL_LIMITS.maxTokens)
      throw new HclFailure(`more than ${HCL_LIMITS.maxTokens} tokens`, this.line, true);
  }

  next(): Tok {
    const src = this.src;
    // whitespace and comments
    for (;;) {
      const c = src[this.pos];
      if (c === " " || c === "\t" || c === "\r" || c === "\f" || c === "﻿") {
        this.pos++;
      } else if (c === "#" || (c === "/" && src[this.pos + 1] === "/")) {
        while (this.pos < src.length && src[this.pos] !== "\n") this.pos++;
      } else if (c === "/" && src[this.pos + 1] === "*") {
        const startLine = this.line;
        const end = src.indexOf("*/", this.pos + 2);
        if (end < 0) throw new HclFailure("unterminated /* comment", startLine);
        for (let i = this.pos; i < end; i++) if (src.charCodeAt(i) === 10) this.line++;
        this.pos = end + 2;
      } else break;
    }
    this.count();
    const s = this.pos;
    const line = this.line;
    if (s >= src.length) return { k: "eof", v: "", s, e: s, line };
    const c = src[s]!;
    if (c === "\n") {
      this.pos++;
      this.line++;
      return { k: "nl", v: "\n", s, e: s + 1, line };
    }
    if (IDENT_START.test(c)) {
      let p = s + 1;
      while (p < src.length && IDENT_PART.test(src[p]!)) p++;
      this.pos = p;
      return { k: "ident", v: src.slice(s, p), s, e: p, line };
    }
    if (c >= "0" && c <= "9") {
      const re = /\d+(\.\d+)?([eE][+-]?\d+)?/y;
      re.lastIndex = s;
      const m = re.exec(src)!;
      this.pos = s + m[0].length;
      return { k: "number", v: m[0], s, e: this.pos, line };
    }
    if (c === '"') {
      this.pos++;
      const r = this.template(true, line);
      return { k: "string", v: r.value, s, e: this.pos, line, tmpl: r.tmpl, inner: r.inner };
    }
    if (c === "<" && src[s + 1] === "<") return this.heredoc(s, line);
    for (const p of PUNCT3)
      if (src.startsWith(p, s)) {
        this.pos = s + p.length;
        return { k: "punct", v: p, s, e: this.pos, line };
      }
    for (const p of PUNCT2)
      if (src.startsWith(p, s)) {
        this.pos = s + 2;
        return { k: "punct", v: p, s, e: this.pos, line };
      }
    if (PUNCT1.includes(c)) {
      this.pos = s + 1;
      return { k: "punct", v: c, s, e: s + 1, line };
    }
    throw new HclFailure(`unexpected character ${JSON.stringify(c)}`, line);
  }

  /**
   * Scan template text. `quoted`: a "..." string (escapes processed, ends at the closing quote,
   * a raw newline is an error). Otherwise the whole source is a template (heredoc body, JSON
   * string). Interpolations are kept verbatim in the value; their tokens are returned.
   */
  template(quoted: boolean, startLine: number): { value: string; tmpl: boolean; inner: Tok[] } {
    const src = this.src;
    let value = "";
    let tmpl = false;
    const inner: Tok[] = [];
    for (;;) {
      if (this.pos >= src.length) {
        if (quoted) throw new HclFailure("unterminated string", startLine);
        return { value, tmpl, inner };
      }
      const c = src[this.pos]!;
      if (quoted && c === '"') {
        this.pos++;
        return { value, tmpl, inner };
      }
      if (quoted && c === "\n") throw new HclFailure("unterminated string", startLine);
      if (quoted && c === "\\") {
        const n = src[this.pos + 1];
        const simple: Record<string, string> = { n: "\n", t: "\t", r: "\r", '"': '"', "\\": "\\" };
        if (n !== undefined && n in simple) {
          value += simple[n];
          this.pos += 2;
        } else if (n === "u" || n === "U") {
          const len = n === "u" ? 4 : 8;
          const hex = src.slice(this.pos + 2, this.pos + 2 + len);
          const cp = /^[0-9a-fA-F]+$/.test(hex) && hex.length === len ? parseInt(hex, 16) : NaN;
          value +=
            Number.isFinite(cp) && cp <= 0x10ffff && (cp < 0xd800 || cp > 0xdfff)
              ? String.fromCodePoint(cp)
              : "�";
          this.pos += 2 + len;
        } else {
          value += n ?? "";
          this.pos += 2;
        }
        continue;
      }
      if ((c === "$" || c === "%") && src[this.pos + 1] === c && src[this.pos + 2] === "{") {
        value += `${c}{`;
        this.pos += 3;
        continue;
      }
      if ((c === "$" || c === "%") && src[this.pos + 1] === "{") {
        if (this.tdepth >= HCL_LIMITS.maxTemplateDepth)
          throw new HclFailure("template interpolations nested too deeply", this.line, true);
        tmpl = true;
        const start = this.pos;
        const line = this.line;
        this.pos += 2;
        const sub = new Lexer(src, this.budget, this.tdepth + 1, this.line);
        sub.pos = this.pos;
        let depth = 0;
        for (;;) {
          const t = sub.next();
          if (t.k === "eof") throw new HclFailure("unterminated template interpolation", line);
          if (t.k === "punct" && t.v === "{") {
            if (++depth > HCL_LIMITS.maxDepth)
              throw new HclFailure("nesting too deep", t.line, true);
          } else if (t.k === "punct" && t.v === "}") {
            if (depth === 0) break;
            depth--;
          }
          if (t.k !== "nl") inner.push(t);
        }
        this.pos = sub.pos;
        this.line = sub.line;
        value += src.slice(start, this.pos);
        continue;
      }
      if (c === "\n") this.line++;
      value += c;
      this.pos++;
    }
  }

  private heredoc(s: number, line: number): Tok {
    const src = this.src;
    const re = /<<(-?)([\p{L}_][\p{L}\p{N}_-]*)[ \t]*\r?\n/uy;
    re.lastIndex = s;
    const m = re.exec(src);
    if (!m)
      throw new HclFailure("invalid heredoc introducer (expected <<MARKER and a newline)", line);
    const indent = m[1] === "-";
    const marker = m[2]!;
    let p = s + m[0].length;
    let ln = line + 1;
    const lines: string[] = [];
    for (;;) {
      if (p >= src.length) throw new HclFailure(`unterminated heredoc (missing ${marker})`, line);
      let nl = src.indexOf("\n", p);
      if (nl < 0) nl = src.length;
      const raw = src.slice(p, nl).replace(/\r$/, "");
      if (raw.trim() === marker) {
        this.pos = p + src.slice(p, nl).length;
        this.line = ln;
        break;
      }
      lines.push(raw);
      p = nl + 1;
      ln++;
    }
    if (indent) {
      let min = Infinity;
      for (const l of lines) {
        if (l.trim() === "") continue;
        min = Math.min(min, /^[ \t]*/.exec(l)![0].length);
      }
      if (Number.isFinite(min))
        for (let i = 0; i < lines.length; i++) lines[i] = lines[i]!.slice(min);
    }
    const body = lines.length ? lines.join("\n") + "\n" : "";
    const sub = new Lexer(body, this.budget, this.tdepth + 1, line + 1);
    const r = sub.template(false, line + 1);
    this.count();
    return { k: "string", v: r.value, s, e: this.pos, line, tmpl: r.tmpl, inner: r.inner };
  }
}

/** Traversal references (`a.b.c`, index/splat parts dropped) found in a token sequence. */
function extractRefs(toks: readonly Tok[], out: Set<string>, depth = 0): void {
  if (depth > HCL_LIMITS.maxTemplateDepth) return;
  // Index of the bracket closing each opener (-1: never closed), computed once so that skipping
  // an index below is O(1). Interpolation tokens need not be balanced (`"${a[a[a[...}"`), and
  // rescanning to the end for every unclosed `[` made such input quadratic.
  const closeAt = new Array<number>(toks.length).fill(-1);
  const open: number[] = [];
  for (let k = 0; k < toks.length; k++) {
    const t = toks[k]!;
    if (t.k === "punct" && OPEN.has(t.v)) open.push(k);
    else if (t.k === "punct" && CLOSE.has(t.v) && open.length) closeAt[open.pop()!] = k;
  }
  for (let k = 0; k < toks.length; k++) {
    const t = toks[k]!;
    if (t.k === "string") {
      if (t.inner) extractRefs(t.inner, out, depth + 1);
      continue;
    }
    if (t.k !== "ident") continue;
    const prev = toks[k - 1];
    if (prev && prev.k === "punct" && prev.v === ".") continue;
    const segs = [t.v];
    let m = k + 1;
    for (;;) {
      const dot = toks[m];
      const nx = toks[m + 1];
      if (dot?.k === "punct" && dot.v === "." && nx && (nx.k === "ident" || nx.k === "number")) {
        if (nx.k === "ident") segs.push(nx.v);
        m += 2;
        continue;
      }
      if (dot?.k === "punct" && dot.v === "[") {
        // skip an index: [ ... ] (balanced), then keep following attribute access
        const j = closeAt[m]!;
        if (j < 0) break;
        m = j + 1;
        continue;
      }
      break;
    }
    if (segs.length >= 2) out.add(segs.slice(0, 4).join("."));
    k = Math.max(k, m - 1);
  }
}

/** References inside a template string (`"${aws_lb.web.dns_name}/x"`), e.g. from `.tf.json`. */
export function templateRefs(text: string): string[] {
  if (!text.includes("${") && !text.includes("%{")) return [];
  try {
    const lx = new Lexer(text, { tokens: 0 }, 1);
    const r = lx.template(false, 1);
    const out = new Set<string>();
    extractRefs(r.inner, out);
    return [...out];
  } catch {
    return [];
  }
}

class Parser {
  i = 0;
  private readonly toks: Tok[];
  private readonly src: string;
  constructor(toks: Tok[], src: string) {
    this.toks = toks;
    this.src = src;
  }

  private skipNl(): void {
    while (this.toks[this.i]!.k === "nl") this.i++;
  }

  body(depth: number, openLine: number | undefined): HclBody {
    const out: HclBody = { attributes: [], blocks: [] };
    for (;;) {
      this.skipNl();
      const t = this.toks[this.i]!;
      if (t.k === "eof") {
        if (openLine !== undefined)
          throw new HclFailure(
            `block opened on line ${openLine} is not closed (missing })`,
            t.line,
          );
        return out;
      }
      if (t.k === "punct" && t.v === "}") {
        if (openLine === undefined) throw new HclFailure("unexpected }", t.line);
        this.i++;
        return out;
      }
      if (t.k !== "ident") throw new HclFailure(`unexpected ${describe(t)}`, t.line);
      this.i++;
      const n = this.toks[this.i]!;
      if (n.k === "punct" && n.v === "=") {
        this.i++;
        const value = this.expression(depth);
        out.attributes.push({ name: t.v, value, line: t.line });
      } else {
        const labels: string[] = [];
        for (;;) {
          const l = this.toks[this.i]!;
          if (l.k === "string" && !l.tmpl) labels.push(l.v);
          else if (l.k === "ident") labels.push(l.v);
          else break;
          this.i++;
        }
        const o = this.toks[this.i]!;
        if (!(o.k === "punct" && o.v === "{"))
          throw new HclFailure(
            `expected = or { after "${t.v}"${labels.length ? " and its labels" : ""}, found ${describe(o)}`,
            o.line,
          );
        if (depth + 1 > HCL_LIMITS.maxDepth)
          throw new HclFailure(`blocks nested deeper than ${HCL_LIMITS.maxDepth}`, o.line, true);
        this.i++;
        const body = this.body(depth + 1, o.line);
        out.blocks.push({ type: t.v, labels, body, line: t.line });
      }
      const after = this.toks[this.i]!;
      if (!(after.k === "nl" || after.k === "eof" || (after.k === "punct" && after.v === "}")))
        throw new HclFailure(`expected a newline, found ${describe(after)}`, after.line);
    }
  }

  /** Parse one expression starting at `i`, ending before a depth-0 newline, comma or closer. */
  private expression(depth: number): HclValue {
    const a = this.i;
    let j = a;
    let d = 0;
    const opened: Tok[] = [];
    for (;;) {
      const t = this.toks[j]!;
      if (t.k === "eof") {
        if (d > 0) {
          const o = opened[opened.length - 1]!;
          throw new HclFailure(`"${o.v}" opened on line ${o.line} is not closed`, t.line);
        }
        break;
      }
      if (d === 0 && (t.k === "nl" || (t.k === "punct" && (t.v === "," || CLOSE.has(t.v))))) break;
      if (d === 0 && t.k === "punct" && t.v === "=")
        throw new HclFailure("expected a newline before the next attribute", t.line);
      if (t.k === "punct" && OPEN.has(t.v)) {
        d++;
        opened.push(t);
        if (depth + d > HCL_LIMITS.maxDepth)
          throw new HclFailure(
            `expression nested deeper than ${HCL_LIMITS.maxDepth}`,
            t.line,
            true,
          );
      } else if (t.k === "punct" && CLOSE.has(t.v)) {
        const o = opened.pop()!;
        const want = o.v === "{" ? "}" : o.v === "[" ? "]" : ")";
        if (t.v !== want)
          throw new HclFailure(`expected ${want} to close "${o.v}" from line ${o.line}`, t.line);
        d--;
      }
      j++;
    }
    if (j === a)
      throw new HclFailure(
        `expected a value, found ${describe(this.toks[j]!)}`,
        this.toks[j]!.line,
      );
    this.i = j;
    return this.value(a, j);
  }

  private sig(a: number, b: number): number[] {
    const idx: number[] = [];
    for (let k = a; k < b; k++) if (this.toks[k]!.k !== "nl") idx.push(k);
    return idx;
  }

  private matching(a: number, b: number): number {
    let d = 0;
    for (let k = a; k < b; k++) {
      const t = this.toks[k]!;
      if (t.k === "punct" && OPEN.has(t.v)) d++;
      else if (t.k === "punct" && CLOSE.has(t.v) && --d === 0) return k;
    }
    return -1;
  }

  /** Value of tokens [a, b) (already bracket-balanced). Recursion depth is bounded by brackets. */
  private value(a: number, b: number): HclValue {
    const idx = this.sig(a, b);
    const first = this.toks[idx[0]!]!;
    const line = first.line;
    if (idx.length === 1) {
      if (first.k === "string")
        return {
          kind: "string",
          value: first.v,
          template: !!first.tmpl,
          refs: first.inner ? refsOf(first.inner) : [],
          line,
        };
      if (first.k === "number") return { kind: "number", value: Number(first.v), line };
      if (first.k === "ident" && (first.v === "true" || first.v === "false"))
        return { kind: "bool", value: first.v === "true", line };
      if (first.k === "ident" && first.v === "null") return { kind: "null", line };
    }
    if (idx.length === 2 && first.k === "punct" && first.v === "-") {
      const n = this.toks[idx[1]!]!;
      if (n.k === "number") return { kind: "number", value: -Number(n.v), line };
    }
    const last = idx[idx.length - 1]!;
    if (
      first.k === "punct" &&
      (first.v === "[" || first.v === "{") &&
      this.matching(idx[0]!, b) === last
    ) {
      const second = idx[1] !== undefined ? this.toks[idx[1]]! : undefined;
      const isFor = second?.k === "ident" && second.v === "for";
      if (!isFor) {
        return first.v === "["
          ? {
              kind: "list",
              items: this.items(idx[0]! + 1, last, false).map((s) => this.value(s[0], s[1])),
              line,
            }
          : { kind: "object", entries: this.entries(idx[0]! + 1, last), line };
      }
    }
    const toks = this.toks.slice(idx[0]!, last + 1);
    return {
      kind: "expr",
      text: this.src.slice(first.s, this.toks[last]!.e),
      refs: refsOf(toks),
      line,
    };
  }

  /** Split [a, b) at depth-0 commas (and newlines for objects); empty segments dropped. */
  private items(a: number, b: number, newlineSeparates: boolean): [number, number][] {
    const out: [number, number][] = [];
    let d = 0;
    let s = a;
    const push = (e: number): void => {
      if (this.sig(s, e).length > 0) out.push([s, e]);
    };
    for (let k = a; k < b; k++) {
      const t = this.toks[k]!;
      if (t.k === "punct" && OPEN.has(t.v)) d++;
      else if (t.k === "punct" && CLOSE.has(t.v)) d--;
      else if (
        d === 0 &&
        ((t.k === "punct" && t.v === ",") || (newlineSeparates && t.k === "nl"))
      ) {
        push(k);
        s = k + 1;
      }
    }
    push(b);
    return out;
  }

  private entries(a: number, b: number): HclEntry[] {
    const out: HclEntry[] = [];
    for (const [s, e] of this.items(a, b, true)) {
      const idx = this.sig(s, e);
      let d = 0;
      let sep = -1;
      for (const k of idx) {
        const t = this.toks[k]!;
        if (t.k === "punct" && OPEN.has(t.v)) d++;
        else if (t.k === "punct" && CLOSE.has(t.v)) d--;
        else if (d === 0 && t.k === "punct" && (t.v === "=" || t.v === ":")) {
          sep = k;
          break;
        }
      }
      const kt = this.toks[idx[0]!]!;
      if (sep < 0 || sep === idx[0])
        throw new HclFailure("expected key = value in object", kt.line);
      if (this.sig(sep + 1, e).length === 0)
        throw new HclFailure("expected a value after = in object", kt.line);
      const keyIdx = idx.filter((k) => k < sep);
      const key =
        keyIdx.length === 1 && (kt.k === "ident" || kt.k === "string")
          ? kt.v
          : this.src.slice(kt.s, this.toks[keyIdx[keyIdx.length - 1]!]!.e);
      out.push({ key, value: this.value(sep + 1, e), line: kt.line });
    }
    return out;
  }
}

function refsOf(toks: readonly Tok[]): string[] {
  const s = new Set<string>();
  extractRefs(toks, s);
  return [...s];
}

function describe(t: Tok): string {
  if (t.k === "eof") return "end of file";
  if (t.k === "nl") return "end of line";
  if (t.k === "string") return "a string";
  return `"${t.v.length > 30 ? t.v.slice(0, 30) + "…" : t.v}"`;
}

/** Parse HCL2 native syntax. */
export function parseHcl(text: string): HclParseResult {
  try {
    const toks = new Lexer(text, { tokens: 0 }, 0).all();
    return { ok: true, body: new Parser(toks, text).body(0, undefined) };
  } catch (e) {
    if (e instanceof HclFailure)
      return { ok: false, error: { message: e.message, line: e.line, limit: e.limit } };
    // Defensive: never let an unexpected failure (e.g. stack exhaustion) escape.
    return { ok: false, error: { message: "input could not be parsed", line: 1, limit: true } };
  }
}

// ---------------------------------------------------------------------------------------------
// JSON syntax (.tf.json)

class LineIndex {
  private readonly starts: number[] = [0];
  constructor(text: string) {
    for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) this.starts.push(i + 1);
  }
  at(offset: number): number {
    let lo = 0;
    let hi = this.starts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (this.starts[mid]! <= offset) lo = mid;
      else hi = mid - 1;
    }
    return lo + 1;
  }
}

function jsonDepth(text: string): number {
  let d = 0;
  let max = 0;
  let inStr = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inStr) {
      if (c === "\\") i++;
      else if (c === '"') inStr = false;
    } else if (c === '"') inStr = true;
    else if (c === "{" || c === "[") max = Math.max(max, ++d);
    else if (c === "}" || c === "]") d--;
  }
  return max;
}

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

function jsonValue(v: unknown, line: number): HclValue {
  if (typeof v === "string") {
    const refs = templateRefs(v);
    return { kind: "string", value: v, template: refs.length > 0 || v.includes("${"), refs, line };
  }
  if (typeof v === "number") return { kind: "number", value: v, line };
  if (typeof v === "boolean") return { kind: "bool", value: v, line };
  if (Array.isArray(v)) return { kind: "list", items: v.map((x) => jsonValue(x, line)), line };
  if (isObj(v))
    return {
      kind: "object",
      entries: Object.entries(v)
        .filter(([k]) => k !== "//")
        .map(([key, x]) => ({ key, value: jsonValue(x, line), line })),
      line,
    };
  return { kind: "null", line };
}

function jsonBody(v: unknown, line: number): HclBody {
  const body: HclBody = { attributes: [], blocks: [] };
  if (!isObj(v)) return body;
  for (const [name, x] of Object.entries(v)) {
    if (name === "//") continue;
    body.attributes.push({ name, value: jsonValue(x, line), line });
  }
  return body;
}

/** Parse Terraform JSON syntax into the same structure as `parseHcl`. */
export function parseTfJson(text: string): HclParseResult {
  if (jsonDepth(text) > HCL_LIMITS.maxDepth)
    return {
      ok: false,
      error: { message: `JSON nested deeper than ${HCL_LIMITS.maxDepth}`, line: 1, limit: true },
    };
  let root: unknown;
  const lines = new LineIndex(text);
  try {
    root = JSON.parse(text);
  } catch (e) {
    const msg = e instanceof Error ? e.message : "invalid JSON";
    const pos = /position (\d+)/.exec(msg);
    const lineM = /line (\d+)/.exec(msg);
    const line = pos ? lines.at(Number(pos[1])) : lineM ? Number(lineM[1]) : 1;
    return {
      ok: false,
      // V8 quotes a snippet of the input (which may hold a secret value); never echo it
      error: {
        message: `invalid JSON: ${msg.replace(/".*"/s, "(source text omitted)").slice(0, 120)}`,
        line,
        limit: false,
      },
    };
  }
  if (!isObj(root))
    return {
      ok: false,
      error: { message: "a .tf.json file must contain a JSON object", line: 1, limit: false },
    };
  // Approximate line numbers: first occurrence of the quoted label after the previous one.
  // A key written with escapes (`"a"`) is not found; every miss scans the rest of the
  // text, so after a few misses the search stops (bounded work on hostile input).
  let cursor = 0;
  let misses = 0;
  const lineOfKey = (key: string): number => {
    if (misses > 32) return lines.at(cursor);
    const at = text.indexOf(JSON.stringify(key), cursor);
    if (at < 0) {
      misses++;
      return lines.at(cursor);
    }
    cursor = at;
    return lines.at(at);
  };
  const bodies = (v: unknown): unknown[] => (Array.isArray(v) ? v : [v]);
  const body: HclBody = { attributes: [], blocks: [] };
  for (const [top, v] of Object.entries(root)) {
    if (top === "resource" || top === "data") {
      if (!isObj(v)) continue;
      for (const [type, byName] of Object.entries(v)) {
        lineOfKey(type);
        if (!isObj(byName)) continue;
        for (const [name, b] of Object.entries(byName))
          for (const x of bodies(b)) {
            const line = lineOfKey(name);
            body.blocks.push({ type: top, labels: [type, name], body: jsonBody(x, line), line });
          }
      }
    } else if (top === "module" || top === "variable" || top === "output" || top === "provider") {
      for (const block of bodies(v)) {
        if (!isObj(block)) continue;
        for (const [name, b] of Object.entries(block))
          for (const x of bodies(b)) {
            const line = lineOfKey(name);
            body.blocks.push({ type: top, labels: [name], body: jsonBody(x, line), line });
          }
      }
    } else if (top === "locals" || top === "terraform") {
      for (const x of bodies(v)) {
        const line = lineOfKey(top);
        body.blocks.push({ type: top, labels: [], body: jsonBody(x, line), line });
      }
    }
  }
  return { ok: true, body };
}
