import { edgeInteraction, type CanonicalDocument } from "@archflow/canonical-model";
import { understandArchitecture } from "../understand.ts";
import { validateArchitecture } from "../validate.ts";
import {
  ASSISTANT_CONTEXT_LIMITS,
  type Adr,
  type AssistantContext,
  type ChatReply,
  type RequirementsSpec,
} from "./contracts.ts";
import { documentFingerprint } from "./fingerprint.ts";
import { redactSecretText } from "./redact.ts";

/** Headroom kept free in the request body for the instruction text, history and framing. */
const BODY_HEADROOM = 16 * 1024;
const DEFAULT_MAX_BYTES = ASSISTANT_CONTEXT_LIMITS.maxBodyBytes - BODY_HEADROOM;

export interface ContextOptions {
  selected?: { componentId?: string; relationshipId?: string };
  spec?: RequirementsSpec;
  adrs?: Adr[];
  lastProposalSummary?: string;
  includeFindings?: boolean;
  /** Upper bound of the JSON-encoded context (UTF-8 bytes). Default: body limit minus 16 KB. */
  maxBytes?: number;
}

const encoder = new TextEncoder();
const clip = (s: string, n: number): string => (s.length <= n ? s : s.slice(0, n));
/** Free text for the context: likely credentials redacted first, then clipped (see redact.ts). */
const text = (s: string, n: number): string => clip(redactSecretText(s), n);
const byteSize = (v: unknown): number => encoder.encode(JSON.stringify(v)).length;

interface Optional {
  patterns: boolean;
  findings: boolean;
  adrs: boolean;
  requirements: boolean;
}

/**
 * Bounded snapshot of the diagram for the assistant server. Only ids, labels, kinds, a
 * technology hint (`provenance.type`, else the subtitle), boundaries and relationship semantics
 * are copied: never provenance attributes, files or evidence. Likely credentials in that free
 * text are redacted (best-effort, `redactSecretText`); the server redacts again before the
 * provider request. When the result would
 * exceed `maxBytes` the least relevant parts go first (patterns, findings, decisions,
 * requirements), then components far from the selection; the selected neighbourhood is kept
 * longest. Never mutates the document.
 */
export function buildAssistantContext(
  doc: CanonicalDocument,
  opts: ContextOptions = {},
): AssistantContext {
  const maxBytes = opts.maxBytes ?? DEFAULT_MAX_BYTES;
  const d = doc.diagram;
  const nodeById = new Map(d.nodes.map((n) => [n.id, n]));
  const edgeById = new Map(d.edges.map((e) => [e.id, e]));
  const groupById = new Map(d.groups.map((g) => [g.id, g]));
  const selCompId =
    opts.selected?.componentId !== undefined && nodeById.has(opts.selected.componentId)
      ? opts.selected.componentId
      : undefined;
  const selRelId =
    opts.selected?.relationshipId !== undefined && edgeById.has(opts.selected.relationshipId)
      ? opts.selected.relationshipId
      : undefined;

  // --- priority of components: selection, its neighbours, then by connectivity ---
  const degree = new Map<string, number>();
  const neighbours = new Map<string, Set<string>>();
  for (const e of d.edges) {
    if (!nodeById.has(e.from) || !nodeById.has(e.to)) continue;
    degree.set(e.from, (degree.get(e.from) ?? 0) + 1);
    degree.set(e.to, (degree.get(e.to) ?? 0) + 1);
    if (!neighbours.has(e.from)) neighbours.set(e.from, new Set());
    if (!neighbours.has(e.to)) neighbours.set(e.to, new Set());
    neighbours.get(e.from)!.add(e.to);
    neighbours.get(e.to)!.add(e.from);
  }
  const focus = new Set<string>();
  if (selCompId) focus.add(selCompId);
  const selEdge = selRelId ? edgeById.get(selRelId) : undefined;
  if (selEdge) {
    focus.add(selEdge.from);
    focus.add(selEdge.to);
  }
  const near = new Set<string>();
  for (const f of focus) for (const n of neighbours.get(f) ?? []) if (!focus.has(n)) near.add(n);
  const rank = (id: string): number => (focus.has(id) ? 0 : near.has(id) ? 1 : 2);
  const orderedNodes = d.nodes
    .filter((n) => nodeById.has(n.id))
    .map((n, i) => ({ n, i }))
    .sort(
      (a, b) =>
        rank(a.n.id) - rank(b.n.id) ||
        (degree.get(b.n.id) ?? 0) - (degree.get(a.n.id) ?? 0) ||
        a.i - b.i,
    )
    .map((x) => x.n);
  const edgeRank = (e: { id: string; from: string; to: string }): number =>
    e.id === selRelId ? 0 : focus.has(e.from) || focus.has(e.to) ? 1 : 2;
  const orderedEdges = d.edges
    .map((e, i) => ({ e, i }))
    .sort((a, b) => edgeRank(a.e) - edgeRank(b.e) || a.i - b.i)
    .map((x) => x.e);

  const insightPatterns = (): string[] =>
    understandArchitecture(doc)
      .patterns.map((p) => p.id)
      .slice(0, 20);
  const patterns = opts.includeFindings ? insightPatterns() : undefined;
  const allFindings = opts.includeFindings
    ? validateArchitecture(doc).findings.filter(
        (f) => f.severity !== "info" || f.nodeIds.length > 0,
      )
    : undefined;

  const build = (nodeCount: number, keep: Optional, withSummary: boolean): AssistantContext => {
    const nodes = orderedNodes.slice(
      0,
      Math.min(nodeCount, ASSISTANT_CONTEXT_LIMITS.maxComponents),
    );
    const ids = new Set(nodes.map((n) => n.id));
    const edges = orderedEdges
      .filter((e) => ids.has(e.from) && ids.has(e.to))
      .slice(0, ASSISTANT_CONTEXT_LIMITS.maxRelationships);
    const usedGroups = new Set(nodes.map((n) => n.groupId).filter((g) => g !== undefined));
    // typed (AWS) containers: their ancestors too, so the model sees Region > VPC > AZ > subnet
    for (const id of [...usedGroups])
      for (let g = groupById.get(id); g?.kind !== undefined && g.parentId !== undefined;) {
        const p = groupById.get(g.parentId);
        if (!p || usedGroups.has(p.id)) break;
        usedGroups.add(p.id);
        g = p;
      }
    const ctx: AssistantContext = {
      documentName: text(d.name, 200),
      fingerprint: documentFingerprint(doc),
      components: nodes.map((n) => {
        const tech = text(n.provenance?.type ?? n.subtitle ?? "", 100);
        return {
          id: n.id,
          label: text(n.label, 200),
          kind: n.kind,
          ...(tech ? { technology: tech } : {}),
          ...(n.groupId !== undefined ? { boundaryId: n.groupId } : {}),
          ...(n.service !== undefined ? { service: n.service } : {}),
        };
      }),
      relationships: edges.map((e) => ({
        id: e.id,
        from: e.from,
        to: e.to,
        ...(e.label ? { label: text(e.label, 200) } : {}),
        interaction: edgeInteraction(e),
      })),
      boundaries: d.groups
        .filter((g) => usedGroups.has(g.id))
        .slice(0, 50)
        .map((g) => ({
          id: g.id,
          label: text(g.label, 200),
          ...(g.kind !== undefined ? { kind: g.kind } : {}),
          ...(g.kind !== undefined && g.parentId !== undefined && groupById.has(g.parentId)
            ? { parentId: g.parentId }
            : {}),
        })),
    };
    const sel: { componentId?: string; relationshipId?: string } = {};
    if (selCompId && ids.has(selCompId)) sel.componentId = selCompId;
    if (selRelId && edges.some((e) => e.id === selRelId)) sel.relationshipId = selRelId;
    if (sel.componentId !== undefined || sel.relationshipId !== undefined) ctx.selected = sel;
    if (keep.requirements && opts.spec && opts.spec.requirements.length > 0)
      ctx.requirements = opts.spec.requirements.slice(0, 60).map((r) => ({
        id: r.id,
        description: text(r.description, 300),
        priority: r.priority,
      }));
    if (keep.adrs && opts.adrs && opts.adrs.length > 0)
      ctx.adrs = opts.adrs.slice(0, 20).map((a) => ({
        id: a.id,
        title: text(a.title, 160),
        status: a.status,
        decision: text(a.decision, 300),
      }));
    if (keep.findings && allFindings && allFindings.length > 0)
      ctx.findings = allFindings.slice(0, 40).map((f) => ({
        id: clip(f.id, 200),
        severity: f.severity,
        title: text(f.title, 200),
        nodeIds: f.nodeIds.filter((i) => ids.has(i)).slice(0, 60),
      }));
    if (keep.patterns && patterns && patterns.length > 0) ctx.patterns = patterns;
    if (withSummary && opts.lastProposalSummary)
      ctx.lastProposalSummary = text(opts.lastProposalSummary, 400);
    return ctx;
  };

  const total = orderedNodes.length;
  const tiers: Optional[] = [
    { patterns: true, findings: true, adrs: true, requirements: true },
    { patterns: false, findings: true, adrs: true, requirements: true },
    { patterns: false, findings: false, adrs: true, requirements: true },
    { patterns: false, findings: false, adrs: false, requirements: true },
    { patterns: false, findings: false, adrs: false, requirements: false },
  ];
  for (const t of tiers) {
    const ctx = build(total, t, true);
    if (byteSize(ctx) <= maxBytes) return ctx;
  }
  // Shrink the graph: the largest prefix of the priority order that fits.
  const bare = tiers[tiers.length - 1]!;
  let lo = 0;
  let hi = Math.min(total, ASSISTANT_CONTEXT_LIMITS.maxComponents);
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (byteSize(build(mid, bare, true)) <= maxBytes) lo = mid;
    else hi = mid - 1;
  }
  const ctx = build(lo, bare, true);
  return byteSize(ctx) <= maxBytes ? ctx : build(lo, bare, false);
}

// --- chat replies -----------------------------------------------------------------------------

/** Removes code blocks, markup and link syntax; the app only ever shows plain text. */
function plain(text: string): string {
  return text
    .replace(/```[\s\S]*?(```|$)/g, " ")
    .replace(/<\/?[A-Za-z!][^>]*>?/g, " ")
    .replace(/<[^>\n]*$/g, " ")
    .replace(/`([^`]*)`/g, "$1")
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\bhttps?:\/\/\S+/gi, " ")
    .replace(/[ \t]+/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/**
 * Makes an untrusted chat reply safe to show: ids the context does not contain are dropped
 * (with a count), and markup, code blocks and links are stripped from the text.
 */
export function sanitizeChatReply(
  reply: ChatReply,
  ctx: AssistantContext,
): { reply: ChatReply; dropped: number } {
  let dropped = 0;
  const keep = (ids: readonly string[], known: ReadonlySet<string>): string[] => {
    const out: string[] = [];
    for (const id of new Set(ids)) {
      if (known.has(id)) out.push(id);
      else dropped++;
    }
    return out;
  };
  const followUps = reply.followUps.map(plain).filter((f) => f.length > 0);
  return {
    reply: {
      ...reply,
      answer: plain(reply.answer),
      componentIds: keep(reply.componentIds, new Set(ctx.components.map((c) => c.id))),
      relationshipIds: keep(reply.relationshipIds, new Set(ctx.relationships.map((r) => r.id))),
      requirementIds: keep(
        reply.requirementIds,
        new Set((ctx.requirements ?? []).map((r) => r.id)),
      ),
      adrIds: keep(reply.adrIds, new Set((ctx.adrs ?? []).map((a) => a.id))),
      followUps: followUps.map((f) => clip(f, 160)),
    },
    dropped,
  };
}
