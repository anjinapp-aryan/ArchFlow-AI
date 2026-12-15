import type {
  ArchitectureType,
  DocumentRecord,
  ProjectRecord,
  SaveFailure,
  SaveStatus,
  VersionDiff,
  VersionRecord,
  VersionSource,
  WorkspaceChange,
} from "@archflow/workspace";

/**
 * Pure model of the project dashboard, save indicator, version history and conflict handling
 * (Phase 6). No DOM, no storage: everything here is unit tested in Node
 * (`apps/web/test/workspace-model.test.ts`). `workspace-ui.ts` renders it.
 */

// --- dashboard ------------------------------------------------------------------------------

export type ProjectFilter = "active" | "archived" | "favorites" | "all";
export type ProjectSortKey = "updated" | "name" | "opened";

export interface ProjectRow {
  project: ProjectRecord;
  /** Derived from the project's documents. */
  architecture: "AWS" | "Canonical" | "Mixed" | "Empty";
}

export interface DashboardQuery {
  search: string;
  filter: ProjectFilter;
  /** Workspace label, or "" for every label. */
  workspace: string;
  sort: ProjectSortKey;
}

export const DEFAULT_QUERY: DashboardQuery = {
  search: "",
  filter: "active",
  workspace: "",
  sort: "updated",
};

export function architectureOf(types: readonly ArchitectureType[]): ProjectRow["architecture"] {
  if (types.length === 0) return "Empty";
  const aws = types.filter((t) => t === "aws").length;
  if (aws === types.length) return "AWS";
  if (aws === 0) return "Canonical";
  return "Mixed";
}

export function rowsFor(
  projects: readonly ProjectRecord[],
  documents: readonly Pick<DocumentRecord, "projectId" | "architectureType">[],
): ProjectRow[] {
  const byProject = new Map<string, ArchitectureType[]>();
  for (const d of documents) {
    const list = byProject.get(d.projectId) ?? [];
    list.push(d.architectureType);
    byProject.set(d.projectId, list);
  }
  return projects.map((project) => ({
    project,
    architecture: architectureOf(byProject.get(project.id) ?? []),
  }));
}

const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** Search (name, description, workspace label), filter and sort the dashboard rows. */
export function queryRows(rows: readonly ProjectRow[], q: DashboardQuery): ProjectRow[] {
  const s = q.search.trim().toLowerCase();
  const out = rows.filter(({ project: p }) => {
    if (q.filter === "active" && p.status !== "active") return false;
    if (q.filter === "archived" && p.status !== "archived") return false;
    if (q.filter === "favorites" && !p.favorite) return false;
    if (q.workspace && p.workspace !== q.workspace) return false;
    if (!s) return true;
    return (
      p.name.toLowerCase().includes(s) ||
      p.description.toLowerCase().includes(s) ||
      p.workspace.toLowerCase().includes(s)
    );
  });
  out.sort(({ project: a }, { project: b }) => {
    switch (q.sort) {
      case "name":
        return cmp(a.name.toLowerCase(), b.name.toLowerCase()) || cmp(a.id, b.id);
      case "opened":
        return cmp(b.lastOpenedAt ?? "", a.lastOpenedAt ?? "") || cmp(a.id, b.id);
      default:
        return cmp(b.updatedAt, a.updatedAt) || cmp(a.id, b.id);
    }
  });
  return out;
}

export function workspaceLabels(rows: readonly ProjectRow[]): string[] {
  return [...new Set(rows.map((r) => r.project.workspace))].sort(cmp);
}

/** "just now", "5 min ago", "3 h ago", "2 days ago", else the date. */
export function relativeTime(iso: string | null | undefined, nowMs: number): string {
  if (!iso) return "never";
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return "unknown";
  const s = Math.round((nowMs - t) / 1000);
  if (s < 45) return "just now";
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h} h ago`;
  const d = Math.round(h / 24);
  if (d < 14) return `${d} day${d === 1 ? "" : "s"} ago`;
  return iso.slice(0, 10);
}

/** Local date and time, minutes precision (deterministic format, no locale data). */
export function shortTime(iso: string): string {
  const d = new Date(iso);
  if (!Number.isFinite(d.getTime())) return iso;
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

/** Deleting asks for the project name to be typed exactly (trimmed). */
export const deleteConfirmed = (typed: string, name: string): boolean =>
  typed.trim() === name.trim() && name.trim() !== "";

/** A file name for a project bundle download. */
export function bundleFileName(name: string): string {
  const base =
    name
      .replace(/[^A-Za-z0-9._-]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 60) || "project";
  return `${base}.archflow-project.json`;
}

export type PersistState = boolean | null;
export function persistText(persisted: PersistState, degraded: boolean): string {
  if (degraded) return "Not stored: this window keeps projects in memory only.";
  if (persisted === true)
    return "Stored on this device (persistent: the browser will not clear it on its own).";
  if (persisted === false)
    return "Stored on this device (best effort: the browser may clear it when space runs low; export important projects).";
  return "Stored on this device.";
}

export const DEGRADED_TEXT =
  "Projects cannot be stored in this browser window (private window or blocked storage). Changes will not survive a reload; export a project to keep it.";

// --- save status ----------------------------------------------------------------------------

export type IndicatorState = SaveStatus | "scratch" | "readonly";

export interface Indicator {
  state: IndicatorState;
  text: string;
  /** Show the retry button. */
  retry: boolean;
}

export function saveIndicator(
  status: SaveStatus | "scratch" | "readonly",
  failure: SaveFailure | null,
  degraded: boolean,
): Indicator {
  const memory = degraded ? " (memory only)" : "";
  switch (status) {
    case "scratch":
      return { state: "scratch", text: "Scratch: not saved in a project", retry: false };
    case "readonly":
      return { state: "readonly", text: "Archived project: read only", retry: false };
    case "dirty":
      return { state: "dirty", text: "Unsaved changes", retry: false };
    case "saving":
      return { state: "saving", text: "Saving…", retry: false };
    case "saved":
      return { state: "saved", text: `All changes saved${memory}`, retry: false };
    case "conflict":
      return {
        state: "conflict",
        text: "Changed in another tab: choose which version to keep",
        retry: false,
      };
    case "error":
      return {
        state: "error",
        text:
          failure === "quota"
            ? "Not saved: storage is full. Export the project to keep your work"
            : "Not saved: storage is unavailable",
        retry: true,
      };
    default:
      return { state: "idle", text: degraded ? "Saved in memory only" : "Saved", retry: false };
  }
}

// --- cross-tab changes ----------------------------------------------------------------------

export type RemoteVerdict = "ignore" | "conflict" | "deleted";

/**
 * A change reported by the workspace (local write or another tab). Only a write by another tab
 * to the open document (or its project's deletion) matters: it is a conflict when its revision
 * differs from the one this tab holds; it is never applied silently.
 */
export function judgeChange(
  change: Pick<WorkspaceChange, "store" | "key" | "revision" | "origin" | "cascade">,
  open: { documentId: string; projectId: string; revision: number } | null,
): RemoteVerdict {
  if (!open || change.origin !== "remote") return "ignore";
  if (change.store === "documents" && change.key === open.documentId) {
    if (change.revision === null) return "deleted";
    return change.revision !== open.revision ? "conflict" : "ignore";
  }
  if (change.store === "projects" && change.key === open.projectId && change.revision === null)
    return "deleted";
  if (
    change.store === "documents" &&
    change.key === "*" &&
    change.cascade?.index === "projectId" &&
    change.cascade.value === open.projectId
  )
    return "deleted";
  return "ignore";
}

export type ConflictChoice = "keep-mine" | "reload-theirs";

/**
 * The steps of a conflict resolution. "Keep mine" first records the other tab's content as a
 * version (so it stays in the history), then saves this tab's content on top of it and records
 * that as a version too. "Reload theirs" discards this tab's unsaved content (after the user
 * confirmed) and shows the stored document. Nothing is overwritten without one of these choices.
 */
export function conflictPlan(
  choice: ConflictChoice,
): Array<"snapshot-theirs" | "save-mine" | "snapshot-mine" | "load-theirs"> {
  return choice === "keep-mine"
    ? ["snapshot-theirs", "save-mine", "snapshot-mine"]
    : ["load-theirs"];
}

// --- version history ------------------------------------------------------------------------

export const SOURCE_LABEL: Record<VersionSource, string> = {
  "manual-edit": "Manual",
  "ai-proposal": "AI change",
  "ai-generate": "AI generated",
  import: "Import",
  restore: "Restore",
  template: "Template",
};

export interface VersionRow {
  id: string;
  time: string;
  summary: string;
  source: string;
  author: string;
  current: boolean;
  /** "", "pruned" (the parent was removed by the cap) or the parent's short label. */
  parent: string;
  restoreRole: "pre-restore" | "result" | null;
}

export function versionRows(
  versions: readonly VersionRecord[],
  currentVersionId: string | null,
): VersionRow[] {
  const ids = new Set(versions.map((v) => v.id));
  const index = new Map(versions.map((v, i) => [v.id, versions.length - i]));
  return versions.map((v) => ({
    id: v.id,
    time: shortTime(v.createdAt),
    summary: v.summary || "(no summary)",
    source: SOURCE_LABEL[v.source] ?? v.source,
    author: v.author ?? "You",
    current: v.id === currentVersionId,
    parent:
      v.parentVersionId === null
        ? ""
        : ids.has(v.parentVersionId)
          ? `after #${index.get(v.parentVersionId)}`
          : "parent pruned",
    restoreRole: v.restore?.role ?? null,
  }));
}

/** The restore that "Undo restore" reverts: the newest version when it is a restore result. */
export function undoableRestore(
  versions: readonly VersionRecord[],
): { preRestoreVersionId: string; newVersionId: string } | null {
  const latest = versions[0];
  const pre = latest?.restore?.preRestoreVersionId;
  if (!latest || latest.restore?.role !== "result" || !pre) return null;
  if (!versions.some((v) => v.id === pre)) return null;
  return { preRestoreVersionId: pre, newVersionId: latest.id };
}

/** The version just older than `id` (for "compare with previous"), or undefined. */
export function previousOf(
  versions: readonly VersionRecord[],
  id: string,
): VersionRecord | undefined {
  const i = versions.findIndex((v) => v.id === id);
  return i >= 0 ? versions[i + 1] : undefined;
}

export interface DiffSection {
  title: string;
  lines: string[];
}

const label = (x: { id: string; label?: string }): string =>
  x.label && x.label !== x.id ? `${x.label} (${x.id})` : x.id;

/** A readable summary of a version comparison, grouped by topic (rendered as text). */
export function describeDiff(
  diff: VersionDiff,
  /** The compared documents, for the names of unchanged components that connections mention. */
  docs: ReadonlyArray<{ diagram: { nodes: ReadonlyArray<{ id: string; label: string }> } }> = [],
): DiffSection[] {
  const nodeLabel = new Map<string, string>();
  for (const d of docs) for (const n of d.diagram.nodes) nodeLabel.set(n.id, n.label);
  for (const n of [...diff.nodesRemoved, ...diff.nodesAdded]) nodeLabel.set(n.id, n.label);
  for (const c of diff.nodesChanged) nodeLabel.set(c.after.id, c.after.label);
  const ref = (id: string): string => nodeLabel.get(id) ?? id;
  const edge = (e: { id: string; from: string; to: string; label?: string }): string =>
    `${ref(e.from)} → ${ref(e.to)}${e.label ? ` “${e.label}”` : ""}`;
  const parent = (p: string | null): string => (p === null ? "top level" : p);
  const sections: DiffSection[] = [
    {
      title: "Components",
      lines: [
        ...diff.nodesAdded.map((n) => `Added ${label(n)}`),
        ...diff.nodesRemoved.map((n) => `Removed ${label(n)}`),
        ...diff.nodesChanged.map((c) => `Changed ${label(c.after)}: ${c.fields.join(", ")}`),
      ],
    },
    {
      title: "Connections",
      lines: [
        ...diff.edgesAdded.map((e) => `Added ${edge(e)}`),
        ...diff.edgesRemoved.map((e) => `Removed ${edge(e)}`),
        ...diff.edgesChanged.map((c) => `Changed ${edge(c.after)}: ${c.fields.join(", ")}`),
      ],
    },
    {
      title: "Groups and hierarchy",
      lines: [
        ...diff.groupsAdded.map((g) => `Added group ${label(g)}`),
        ...diff.groupsRemoved.map((g) => `Removed group ${label(g)}`),
        ...diff.groupsChanged
          .filter((c) => c.fields.some((f) => f !== "parentId"))
          .map((c) => `Changed group ${label(c.after)}: ${c.fields.join(", ")}`),
        ...diff.hierarchy.map(
          (h) =>
            `Moved ${h.kind} ${h.label || h.id}: ${parent(h.beforeParentId)} → ${parent(h.afterParentId)}`,
        ),
      ],
    },
    {
      title: "Requirements",
      lines: artifactLines(diff.requirements),
    },
    {
      title: "Decisions (ADRs)",
      lines: artifactLines(diff.adrs),
    },
    {
      title: "Other",
      lines: [
        ...(diff.diagramChanged ? ["Diagram name, description or background changed"] : []),
        ...(diff.scenarioChanged ? ["Animation scenario changed"] : []),
        ...(diff.storyChanged ? ["Story changed"] : []),
        ...(diff.presentationChanged ? ["Theme or presentation changed"] : []),
        ...(diff.layoutOnly
          ? [`${diff.layoutOnly} element${diff.layoutOnly === 1 ? "" : "s"} only moved or resized`]
          : []),
      ],
    },
  ];
  return sections.filter((s) => s.lines.length > 0);
}

function artifactLines(d: VersionDiff["requirements"]): string[] {
  return [
    ...d.added.map((e) => `Added ${e.title}`),
    ...d.removed.map((e) => `Removed ${e.title}`),
    ...d.changed.map((c) => `Changed ${c.after.title}: ${c.fields.join(", ")}`),
  ];
}

export function diffHeadline(diff: VersionDiff): string {
  if (diff.identical && describeDiff(diff).every((s) => s.title === "Other")) {
    return diff.layoutOnly ? "Only the layout differs." : "No differences.";
  }
  const n = diff.nodesAdded.length + diff.nodesRemoved.length + diff.nodesChanged.length;
  const e = diff.edgesAdded.length + diff.edgesRemoved.length + diff.edgesChanged.length;
  return `${n} component change${n === 1 ? "" : "s"}, ${e} connection change${e === 1 ? "" : "s"}, ${diff.hierarchy.length} move${diff.hierarchy.length === 1 ? "" : "s"}.`;
}

// --- document identity ------------------------------------------------------------------------

/**
 * A stable text key of a document (sorted keys), used to tell whether the editor's document
 * differs from the stored one. Not a hash: equality only.
 */
export function docKey(value: unknown): string {
  if (Array.isArray(value)) return "[" + value.map(docKey).join(",") + "]";
  if (value !== null && typeof value === "object") {
    const rec = value as Record<string, unknown>;
    return (
      "{" +
      Object.keys(rec)
        .filter((k) => rec[k] !== undefined)
        .sort()
        .map((k) => JSON.stringify(k) + ":" + docKey(rec[k]))
        .join(",") +
      "}"
    );
  }
  return JSON.stringify(value) ?? "null";
}

/** A minimal valid document for a blank project: one component to start from. */
export function blankDocument(name: string): unknown {
  return {
    schema: "archflow/canonical@1",
    diagram: {
      id: "blank",
      name: name.trim().slice(0, 120) || "Untitled architecture",
      nodes: [{ id: "n1", label: "Component", kind: "service", x: 40, y: 60, w: 140, h: 64 }],
      edges: [],
      groups: [],
    },
  };
}
