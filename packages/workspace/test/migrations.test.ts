import { describe, expect, it } from "vitest";
import {
  META_SCHEMA_VERSION_KEY,
  WORKSPACE_SCHEMA_VERSION,
  checkSchemaVersion,
  migrateRecord,
  type RecordMigrationRegistry,
} from "../src/db-schema.ts";
import { MemoryProvider } from "../src/memory-provider.ts";
import { readRecord, upgradeRecord } from "../src/provider.ts";
import { openWorkspace } from "../src/workspace.ts";
import { WorkspaceEvents } from "../src/events.ts";

describe("record migrations (lazy)", () => {
  it("leaves current records unchanged", () => {
    const r = migrateRecord("projects", { schemaVersion: 1, name: "x" });
    expect(r).toEqual({ ok: true, record: { schemaVersion: 1, name: "x" }, migrated: false });
  });

  it("applies registered steps in order up to the current version", () => {
    const registry: RecordMigrationRegistry = {
      projects: {
        1: (r) => ({ ...r, workspace: "Personal" }),
        2: (r) => ({ ...r, owner: "local", title: undefined, name: r.title }),
      },
    };
    const r = migrateRecord("projects", { schemaVersion: 1, title: "Old" }, registry, 3);
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.migrated).toBe(true);
      expect(r.record).toMatchObject({
        schemaVersion: 3,
        workspace: "Personal",
        owner: "local",
        name: "Old",
      });
    }
  });

  it("refuses future versions, missing steps and malformed records", () => {
    expect(
      migrateRecord("documents", { schemaVersion: WORKSPACE_SCHEMA_VERSION + 1 }),
    ).toMatchObject({
      ok: false,
      code: "record.newer_than_supported",
    });
    expect(migrateRecord("documents", { schemaVersion: 1 }, {}, 2)).toMatchObject({
      ok: false,
      code: "record.no_migration",
    });
    for (const bad of [null, [], "x", {}, { schemaVersion: 0 }, { schemaVersion: 1.5 }])
      expect(migrateRecord("meta", bad)).toMatchObject({ ok: false, code: "record.unrecognized" });
  });

  it("a newer record read through the provider raises 'invalid' instead of being rewritten", async () => {
    const p = new MemoryProvider();
    await p.put("projects", "p_x", { schemaVersion: 99, name: "future" });
    await expect(readRecord(p, "projects", "p_x")).rejects.toMatchObject({ code: "invalid" });
    expect(() => upgradeRecord("projects", { schemaVersion: 99 })).toThrow(/newer/);
    expect((await p.get<{ schemaVersion: number }>("projects", "p_x"))?.schemaVersion).toBe(99);
  });
});

describe("database schema version (meta/workspace/schemaVersion)", () => {
  it("checkSchemaVersion: fresh, current, older and newer", () => {
    expect(checkSchemaVersion(null, 2)).toEqual({
      ok: true,
      stored: null,
      current: 2,
      upgrade: true,
    });
    expect(checkSchemaVersion(1, 2)).toMatchObject({ ok: true, upgrade: true });
    expect(checkSchemaVersion(2, 2)).toMatchObject({ ok: true, upgrade: false });
    expect(checkSchemaVersion(3, 2)).toEqual({ ok: false, stored: 3, current: 2 });
  });

  it("openWorkspace records the schema version on first open", async () => {
    const provider = new MemoryProvider();
    const ws = await openWorkspace({ provider, events: new WorkspaceEvents({ channel: null }) });
    expect(await provider.get("meta", META_SCHEMA_VERSION_KEY)).toMatchObject({
      value: WORKSPACE_SCHEMA_VERSION,
    });
    expect(ws.degraded).toBe(true);
    expect(ws.degradedReason).toBe("explicit-memory");
    ws.close();
  });

  it("openWorkspace refuses a database written by a newer build and leaves it untouched", async () => {
    const provider = new MemoryProvider();
    await provider.put("meta", META_SCHEMA_VERSION_KEY, { schemaVersion: 1, value: 999 });
    await expect(
      openWorkspace({ provider, events: new WorkspaceEvents({ channel: null }) }),
    ).rejects.toMatchObject({ code: "invalid" });
    expect(await provider.get("meta", META_SCHEMA_VERSION_KEY)).toMatchObject({ value: 999 });
  });

  it("openWorkspace without IndexedDB degrades to memory and never throws", async () => {
    // Node has no indexedDB global
    const ws = await openWorkspace({ events: new WorkspaceEvents({ channel: null }) });
    expect(ws.degraded).toBe(true);
    expect(ws.degradedReason).toBe("indexeddb-unavailable");
    expect(ws.persisted).toBeNull();
    const p = await ws.projects.create({ name: "Works in memory" });
    expect((await ws.projects.get(p.id))?.name).toBe("Works in memory");
    ws.close();
  });
});
