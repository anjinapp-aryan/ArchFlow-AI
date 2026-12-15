import type { CanonicalDocument } from "@archflow/canonical-model";
import { bundleToJson } from "../src/export-import.ts";
import { jsonByteLength } from "../src/hash.ts";
import type { Workspace } from "../src/workspace.ts";
import { chainDoc } from "./test-env.ts";

/**
 * Workspace timing harness shared by the Node test (MemoryProvider) and the headless Chrome test
 * (real IndexedDB). Plain async code: no Node or DOM APIs beyond `performance.now()`.
 */
export interface SizeTimings {
  nodes: number;
  edges: number;
  createMs: number;
  saveMs: number;
  loadMs: number;
  snapshotMs: number;
  compareMs: number;
  exportMs: number;
  previewMs: number;
  importMs: number;
  /** Bytes of one stored version record (canonical JSON, UTF-8). */
  versionBytes: number;
  /** Bytes of the exported bundle text (one document, two versions). */
  bundleBytes: number;
}

export interface HistoryTimings {
  nodes: number;
  versions: number;
  totalSnapshotMs: number;
  meanSnapshotMs: number;
  maxSnapshotMs: number;
  listMs: number;
  verifyAllMs: number;
  restoreMs: number;
  exportMs: number;
  importMs: number;
  bundleBytes: number;
  storedVersionBytes: number;
}

const ms = (t0: number): number => Math.round((performance.now() - t0) * 10) / 10;

/** Median of `runs` timings of `fn` (repeatable read-only operations). */
async function median(fn: () => Promise<unknown> | unknown, runs = 3): Promise<number> {
  const out: number[] = [];
  for (let i = 0; i < runs; i++) {
    const t0 = performance.now();
    await fn();
    out.push(ms(t0));
  }
  return out.sort((a, b) => a - b)[Math.floor(runs / 2)]!;
}

/**
 * A document with `nodes` nodes and `edges` edges (a chain first, then extra edges between
 * distant nodes). The canonical schema caps documents at 500 nodes and 1500 edges
 * (`LIMITS` in packages/canonical-model/src/schema.ts), so 500 + 1500 is the largest storable
 * document.
 */
export function sizedDoc(nodes: number, edges = nodes - 1): CanonicalDocument {
  const doc = chainDoc(nodes, `Perf ${nodes}/${edges}`);
  for (let i = doc.diagram.edges.length; i < edges; i++) {
    const from = i % nodes;
    const to = (from + 2 + Math.floor(i / nodes) * 7) % nodes;
    doc.diagram.edges.push({
      id: `x${i}`,
      from: `n${from}`,
      to: `n${to === from ? (to + 1) % nodes : to}`,
    } as never);
  }
  return doc;
}

/** A copy with `share` of the node labels changed (count unchanged, so limits are not hit). */
export function edited(doc: CanonicalDocument, tag: string, share = 0.05): CanonicalDocument {
  const next = structuredClone(doc);
  const nodes = next.diagram.nodes;
  const step = Math.max(1, Math.round(1 / share));
  for (let i = 0; i < nodes.length; i += step) nodes[i]!.label = `Node ${i} ${tag}`;
  const last = nodes[nodes.length - 1]!;
  last.x = last.x + 10;
  return next;
}

/** Advance the injected clock past the 60 s coalescing window (if the env supports it). */
type Advance = (ms: number) => void;

export async function measureSize(
  ws: Workspace,
  nodes: number,
  advance: Advance,
  edges = nodes - 1,
): Promise<SizeTimings> {
  const project = await ws.projects.create({ name: `Perf ${nodes}` });
  const base = sizedDoc(nodes, edges);

  let t0 = performance.now();
  const doc = await ws.documents.create(project.id, { name: "Doc", canonical: base });
  const createMs = ms(t0);

  const a = edited(base, "a");
  t0 = performance.now();
  const saved = await ws.documents.save(doc.id, { canonical: a }, doc.revision);
  const saveMs = ms(t0);

  const loadMs = await median(() => ws.documents.get(doc.id));

  t0 = performance.now();
  const s1 = await ws.versions.snapshot({
    projectId: project.id,
    documentId: doc.id,
    canonical: a,
    summary: "first",
    source: "manual-edit",
  });
  const snapshotMs = ms(t0);
  advance(61_000);
  const b = edited(a, "b");
  const saved2 = await ws.documents.save(doc.id, { canonical: b }, s1.documentRevision);
  const s2 = await ws.versions.snapshot({
    projectId: project.id,
    documentId: doc.id,
    canonical: b,
    summary: "second",
    source: "manual-edit",
  });
  if (saved.revision < 1 || saved2.revision < 1 || s2.outcome !== "created")
    throw new Error("unexpected save/snapshot outcome");

  let diffCount = 0;
  const compareMs = await median(() => {
    const d = ws.versions.compare(s1.version, s2.version);
    diffCount = d.nodesChanged.length + d.nodesAdded.length;
  });
  if (diffCount === 0) throw new Error("compare found no change");

  let text = "";
  const exportMs = await median(async () => {
    text = bundleToJson(await ws.exportProject(project.id));
  });
  const previewMs = await median(async () => {
    const p = await ws.previewImport(text);
    if (!p.ok) throw new Error(p.errors.join("; "));
  });
  t0 = performance.now();
  await ws.importProject(text, "copy");
  const importMs = ms(t0);

  return {
    nodes,
    edges,
    createMs,
    saveMs,
    loadMs,
    snapshotMs,
    compareMs,
    exportMs,
    previewMs,
    importMs,
    versionBytes: jsonByteLength(s2.version),
    bundleBytes: new TextEncoder().encode(text).length,
  };
}

/** 50 distinct versions of one document (each outside the coalescing window), then history ops. */
export async function measureHistory(
  ws: Workspace,
  nodes: number,
  versions: number,
  advance: Advance,
): Promise<HistoryTimings> {
  const project = await ws.projects.create({ name: `History ${nodes}` });
  let content = chainDoc(nodes, `History ${nodes}`);
  const doc = await ws.documents.create(project.id, { name: "Doc", canonical: content });
  let revision = doc.revision;
  const times: number[] = [];
  const ids: string[] = [];
  for (let i = 0; i < versions; i++) {
    content = edited(content, `v${i}`, 0.01);
    const saved = await ws.documents.save(doc.id, { canonical: content }, revision);
    const t0 = performance.now();
    const s = await ws.versions.snapshot({
      projectId: project.id,
      documentId: doc.id,
      canonical: content,
      summary: `edit ${i}`,
      source: "manual-edit",
    });
    times.push(ms(t0));
    ids.push(s.version.id);
    revision = s.documentRevision;
    if (saved.revision < 1) throw new Error("save failed");
    advance(61_000);
  }
  let listed = 0;
  const listMs = await median(async () => {
    listed = (await ws.versions.list(doc.id)).length;
  });
  if (listed !== versions) throw new Error(`expected ${versions} versions, listed ${listed}`);

  let t0 = performance.now();
  for (const id of ids) {
    const v = await ws.versions.verify(id);
    if (v.status !== "ok") throw new Error(`version ${id} ${v.status}`);
  }
  const verifyAllMs = ms(t0);

  t0 = performance.now();
  await ws.versions.restore(doc.id, ids[0]!, revision);
  const restoreMs = ms(t0);

  t0 = performance.now();
  const text = bundleToJson(await ws.exportProject(project.id));
  const exportMs = ms(t0);
  t0 = performance.now();
  await ws.importProject(text, "copy");
  const importMs = ms(t0);

  const stored = await ws.versions.list(doc.id);
  const storedVersionBytes = stored.reduce((n, v) => n + jsonByteLength(v), 0);
  const total = times.reduce((x, y) => x + y, 0);
  return {
    nodes,
    versions,
    totalSnapshotMs: Math.round(total * 10) / 10,
    meanSnapshotMs: Math.round((total / versions) * 10) / 10,
    maxSnapshotMs: Math.max(...times),
    listMs,
    verifyAllMs,
    restoreMs,
    exportMs,
    importMs,
    bundleBytes: new TextEncoder().encode(text).length,
    storedVersionBytes,
  };
}

/** A 2000-node document is over the canonical limit: time the refusal and check nothing is stored. */
export async function measureRefusal(
  ws: Workspace,
  nodes: number,
): Promise<{ nodes: number; refusedMs: number; code: string; storedDocuments: number }> {
  const project = await ws.projects.create({ name: `Refusal ${nodes}` });
  const t0 = performance.now();
  let code = "none";
  try {
    await ws.documents.create(project.id, { name: "Too big", canonical: chainDoc(nodes) });
  } catch (e) {
    code = `${(e as { code?: string }).code}: ${(e as Error).message}`;
  }
  const refusedMs = ms(t0);
  return {
    nodes,
    refusedMs,
    code,
    storedDocuments: (await ws.documents.list(project.id)).length,
  };
}

export function formatSize(rows: readonly SizeTimings[]): string {
  const head =
    "| nodes / edges | create | save | load | snapshot | compare | export | preview | import | version bytes | bundle bytes |";
  const sep = "|" + " --- |".repeat(11);
  const body = rows.map(
    (r) =>
      `| ${r.nodes} / ${r.edges} | ${r.createMs} | ${r.saveMs} | ${r.loadMs} | ${r.snapshotMs} | ${r.compareMs} | ${r.exportMs} | ${r.previewMs} | ${r.importMs} | ${r.versionBytes} | ${r.bundleBytes} |`,
  );
  return [head, sep, ...body].join("\n");
}

export function formatHistory(h: HistoryTimings): string {
  return (
    `${h.versions} versions x ${h.nodes} nodes: snapshot mean ${h.meanSnapshotMs} ms, max ${h.maxSnapshotMs} ms, ` +
    `total ${h.totalSnapshotMs} ms; list ${h.listMs} ms; verify all ${h.verifyAllMs} ms; ` +
    `restore ${h.restoreMs} ms; export ${h.exportMs} ms; import ${h.importMs} ms; ` +
    `bundle ${h.bundleBytes} B; stored versions ${h.storedVersionBytes} B`
  );
}
