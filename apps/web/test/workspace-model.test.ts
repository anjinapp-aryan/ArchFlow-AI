import { compareVersions, type ProjectRecord, type VersionRecord } from "@archflow/workspace";
import { describe, expect, it } from "vitest";
import { validateCanonical } from "@archflow/canonical-model";
import {
  DEFAULT_QUERY,
  architectureOf,
  blankDocument,
  bundleFileName,
  conflictPlan,
  deleteConfirmed,
  describeDiff,
  diffHeadline,
  docKey,
  judgeChange,
  persistText,
  previousOf,
  queryRows,
  relativeTime,
  rowsFor,
  saveIndicator,
  undoableRestore,
  versionRows,
  workspaceLabels,
} from "../src/workspace-model.ts";

const P = (id: string, over: Partial<ProjectRecord> = {}): ProjectRecord => ({
  schemaVersion: 1,
  revision: 1,
  id,
  name: id,
  description: "",
  workspace: "Personal",
  owner: "local",
  status: "active",
  favorite: false,
  createdAt: "2026-12-01T00:00:00.000Z",
  updatedAt: "2026-12-01T00:00:00.000Z",
  lastOpenedAt: null,
  documentCount: 1,
  ...over,
});

const doc = (labels: string[], edges: Array<[string, string]> = []) => ({
  schema: "archflow/canonical@1" as const,
  diagram: {
    id: "d",
    name: "D",
    nodes: labels.map((l, i) => ({
      id: l.toLowerCase(),
      label: l,
      kind: "service" as const,
      x: 40 + i * 200,
      y: 60,
      w: 140,
      h: 64,
    })),
    edges: edges.map(([a, b]) => ({ id: `${a}-${b}`, from: a, to: b })),
    groups: [],
  },
});

const V = (id: string, over: Partial<VersionRecord> = {}): VersionRecord => ({
  schemaVersion: 1,
  revision: 1,
  id,
  projectId: "p_1",
  documentId: "d_1",
  createdAt: "2026-12-01T10:00:00.000Z",
  summary: id,
  source: "manual-edit",
  parentVersionId: null,
  contentHash: "",
  canonical: doc(["A"]) as unknown as VersionRecord["canonical"],
  ...over,
});

describe("dashboard model", () => {
  const rows = rowsFor(
    [
      P("alpha", { name: "Alpha shop", updatedAt: "2026-12-03T00:00:00.000Z", favorite: true }),
      P("beta", {
        name: "beta orders",
        description: "Kafka pipeline",
        updatedAt: "2026-12-05T00:00:00.000Z",
        lastOpenedAt: "2026-12-01T00:00:00.000Z",
        workspace: "Team",
      }),
      P("gamma", {
        name: "Gamma",
        status: "archived",
        updatedAt: "2026-12-04T00:00:00.000Z",
        lastOpenedAt: "2026-12-06T00:00:00.000Z",
      }),
    ],
    [
      { projectId: "alpha", architectureType: "aws" },
      { projectId: "beta", architectureType: "canonical" },
      { projectId: "beta", architectureType: "aws" },
    ],
  );
  const names = (q: Partial<typeof DEFAULT_QUERY>) =>
    queryRows(rows, { ...DEFAULT_QUERY, ...q }).map((r) => r.project.id);

  it("derives the architecture type from the documents", () => {
    expect(rows.map((r) => r.architecture)).toEqual(["AWS", "Mixed", "Empty"]);
    expect(architectureOf(["canonical"])).toBe("Canonical");
  });

  it("filters by status, favorites and workspace label", () => {
    expect(names({})).toEqual(["beta", "alpha"]);
    expect(names({ filter: "archived" })).toEqual(["gamma"]);
    expect(names({ filter: "favorites" })).toEqual(["alpha"]);
    expect(names({ filter: "all", workspace: "Team" })).toEqual(["beta"]);
    expect(workspaceLabels(rows)).toEqual(["Personal", "Team"]);
  });

  it("searches name, description and label, case-insensitively", () => {
    expect(names({ search: "KAFKA" })).toEqual(["beta"]);
    expect(names({ search: "team" })).toEqual(["beta"]);
    expect(names({ search: "  alpha " })).toEqual(["alpha"]);
    expect(names({ search: "nothing" })).toEqual([]);
  });

  it("sorts by updated, name (case-insensitive) and last opened", () => {
    expect(names({ filter: "all" })).toEqual(["beta", "gamma", "alpha"]);
    expect(names({ filter: "all", sort: "name" })).toEqual(["alpha", "beta", "gamma"]);
    expect(names({ filter: "all", sort: "opened" })).toEqual(["gamma", "beta", "alpha"]);
  });

  it("formats times, file names, delete confirmation and storage text", () => {
    const now = Date.parse("2026-12-15T12:00:00.000Z");
    expect(relativeTime(null, now)).toBe("never");
    expect(relativeTime("2026-12-15T11:59:50.000Z", now)).toBe("just now");
    expect(relativeTime("2026-12-15T11:30:00.000Z", now)).toBe("30 min ago");
    expect(relativeTime("2026-12-15T07:00:00.000Z", now)).toBe("5 h ago");
    expect(relativeTime("2026-12-14T12:00:00.000Z", now)).toBe("1 day ago");
    expect(relativeTime("2026-10-01T12:00:00.000Z", now)).toBe("2026-10-01");
    expect(bundleFileName("My shop / v2")).toBe("My-shop-v2.archflow-project.json");
    expect(bundleFileName("***")).toBe("project.archflow-project.json");
    expect(deleteConfirmed(" Alpha ", "Alpha")).toBe(true);
    expect(deleteConfirmed("alpha", "Alpha")).toBe(false);
    expect(deleteConfirmed("", "")).toBe(false);
    expect(persistText(true, false)).toContain("persistent");
    expect(persistText(false, false)).toContain("best effort");
    expect(persistText(null, true)).toContain("memory only");
  });

  it("a blank project document is a valid canonical document", () => {
    expect(validateCanonical(blankDocument("Shop")).ok).toBe(true);
  });
});

describe("save indicator", () => {
  it("maps every status to a text, and offers retry only after an error", () => {
    expect(saveIndicator("scratch", null, false).text).toMatch(/not saved in a project/);
    expect(saveIndicator("saved", null, false).text).toBe("All changes saved");
    expect(saveIndicator("saved", null, true).text).toContain("memory only");
    expect(saveIndicator("dirty", null, false).retry).toBe(false);
    const err = saveIndicator("error", "quota", false);
    expect(err.retry).toBe(true);
    expect(err.text).toContain("Export");
    expect(saveIndicator("error", "unavailable", false).text).toContain("unavailable");
    expect(saveIndicator("conflict", "conflict", false).text).toContain("another tab");
    expect(saveIndicator("readonly", null, false).state).toBe("readonly");
  });
});

describe("conflict decisions", () => {
  const open = { documentId: "d_1", projectId: "p_1", revision: 4 };
  it("ignores local writes, unrelated records and the revision this tab holds", () => {
    expect(
      judgeChange({ store: "documents", key: "d_1", revision: 5, origin: "local" }, open),
    ).toBe("ignore");
    expect(
      judgeChange({ store: "documents", key: "d_2", revision: 9, origin: "remote" }, open),
    ).toBe("ignore");
    expect(
      judgeChange({ store: "documents", key: "d_1", revision: 4, origin: "remote" }, open),
    ).toBe("ignore");
    expect(judgeChange({ store: "meta", key: "x", revision: 1, origin: "remote" }, null)).toBe(
      "ignore",
    );
  });
  it("a newer revision from another tab is a conflict; deletions detach", () => {
    expect(
      judgeChange({ store: "documents", key: "d_1", revision: 5, origin: "remote" }, open),
    ).toBe("conflict");
    expect(
      judgeChange({ store: "documents", key: "d_1", revision: null, origin: "remote" }, open),
    ).toBe("deleted");
    expect(
      judgeChange({ store: "projects", key: "p_1", revision: null, origin: "remote" }, open),
    ).toBe("deleted");
    expect(
      judgeChange(
        {
          store: "documents",
          key: "*",
          revision: null,
          origin: "remote",
          cascade: { index: "projectId", value: "p_1" },
        },
        open,
      ),
    ).toBe("deleted");
  });
  it("keep mine preserves theirs as a version first; reload theirs only loads", () => {
    expect(conflictPlan("keep-mine")).toEqual(["snapshot-theirs", "save-mine", "snapshot-mine"]);
    expect(conflictPlan("reload-theirs")).toEqual(["load-theirs"]);
  });
});

describe("version history model", () => {
  const versions = [
    V("v3", {
      source: "restore",
      parentVersionId: "v1",
      restore: { role: "result", restoredFromVersionId: "v1", preRestoreVersionId: "v2" },
    }),
    V("v2", {
      source: "restore",
      parentVersionId: "v1",
      restore: { role: "pre-restore", restoredFromVersionId: "v1" },
    }),
    V("v1", { source: "template", parentVersionId: "v0-pruned" }),
  ];
  it("labels sources, marks the current version and pruned parents", () => {
    const rows = versionRows(versions, "v3");
    expect(rows.map((r) => r.source)).toEqual(["Restore", "Restore", "Template"]);
    expect(rows[0]!.current).toBe(true);
    expect(rows[0]!.parent).toBe("after #1");
    expect(rows[2]!.parent).toBe("parent pruned");
    expect(rows[0]!.author).toBe("You");
  });
  it("finds the restore to undo and the previous version", () => {
    expect(undoableRestore(versions)).toEqual({ preRestoreVersionId: "v2", newVersionId: "v3" });
    expect(undoableRestore(versions.slice(1))).toBeNull();
    expect(previousOf(versions, "v2")?.id).toBe("v1");
    expect(previousOf(versions, "v1")).toBeUndefined();
  });
  it("describes a comparison as readable sections", () => {
    const before = V("a", {
      canonical: doc(["Api", "Db"], [["api", "db"]]) as unknown as VersionRecord["canonical"],
      artifacts: { requirements: { requirements: [{ id: "R1", description: "Fast" }] } },
    });
    const after = V("b", {
      canonical: doc(
        ["Api", "Db", "Cache"],
        [["api", "cache"]],
      ) as unknown as VersionRecord["canonical"],
      artifacts: {
        requirements: {
          requirements: [
            { id: "R1", description: "Fast" },
            { id: "R2", description: "Cheap" },
          ],
        },
      },
    });
    const diff = compareVersions(before, after);
    const sections = describeDiff(diff, [before.canonical, after.canonical]);
    const by = Object.fromEntries(sections.map((s) => [s.title, s.lines]));
    expect(by["Components"]).toEqual(["Added Cache (cache)"]);
    expect(by["Connections"]).toEqual(["Added Api → Cache", "Removed Api → Db"]);
    expect(by["Requirements"]).toEqual(["Added Cheap"]);
    expect(diffHeadline(diff)).toBe("1 component change, 2 connection changes, 0 moves.");
    expect(diffHeadline(compareVersions(before, before))).toBe("No differences.");
  });
  it("document keys ignore key order and undefined fields", () => {
    expect(docKey({ b: 1, a: [1, { y: undefined, x: 2 }] })).toBe(
      docKey({ a: [1, { x: 2 }], b: 1 }),
    );
    expect(docKey({ a: 1 })).not.toBe(docKey({ a: 2 }));
  });
});
