import { describe, expect, it } from "vitest";
import { MemoryProvider } from "../src/memory-provider.ts";
import { WorkspaceError } from "../src/provider.ts";
import { WorkspaceEvents, observeProvider, type WorkspaceChange } from "../src/events.ts";
import { CONFORMANCE_CASES } from "./provider-conformance.ts";

describe("StorageProvider conformance: MemoryProvider", () => {
  for (const c of CONFORMANCE_CASES) it(c.name, () => c.run(new MemoryProvider()));
});

describe("StorageProvider conformance: observed (event-emitting) MemoryProvider", () => {
  for (const c of CONFORMANCE_CASES)
    it(c.name, () =>
      c.run(observeProvider(new MemoryProvider(), new WorkspaceEvents({ channel: null }))),
    );
});

describe("observeProvider events", () => {
  it("reports successful writes with stored revisions, never failed ones", async () => {
    const events = new WorkspaceEvents({ channel: null });
    const seen: WorkspaceChange[] = [];
    events.on((c) => seen.push(c));
    const p = observeProvider(new MemoryProvider(), events);
    await p.put("projects", "a", { x: 1 });
    await p.put("projects", "a", { x: 2 }, 9); // conflict: no event
    await p.batch([
      { store: "projects", key: "a", value: { x: 3 } },
      { store: "documents", deleteWhere: { index: "projectId", value: "a" } },
    ]);
    await p.delete("projects", "a");
    expect(seen).toEqual([
      { store: "projects", key: "a", revision: 1, origin: "local" },
      { store: "projects", key: "a", revision: 2, origin: "local" },
      {
        store: "documents",
        key: "*",
        revision: null,
        cascade: { index: "projectId", value: "a" },
        origin: "local",
      },
      { store: "projects", key: "a", revision: null, origin: "local" },
    ]);
  });

  it("posts changes on the channel and accepts only well-formed remote messages", () => {
    const posted: unknown[] = [];
    const channel = {
      postMessage: (m: unknown) => posted.push(m),
      close: () => undefined,
      onmessage: null as ((ev: MessageEvent) => void) | null,
    };
    const events = new WorkspaceEvents({ channel });
    const seen: WorkspaceChange[] = [];
    events.on((c) => seen.push(c));
    events.emit({ store: "documents", key: "d_1", revision: 3 });
    expect(posted).toEqual([{ store: "documents", key: "d_1", revision: 3 }]);
    channel.onmessage!({ data: { store: "documents", key: "d_2", revision: 4 } } as MessageEvent);
    channel.onmessage!({ data: { store: "evil", key: "x", revision: 1 } } as MessageEvent);
    channel.onmessage!({ data: { store: "documents", key: 5, revision: 1 } } as MessageEvent);
    channel.onmessage!({ data: "nonsense" } as MessageEvent);
    expect(seen.map((c) => `${c.origin}:${c.key}`)).toEqual(["local:d_1", "remote:d_2"]);
    expect(events.crossTab).toBe(true);
    events.close();
    expect(channel.onmessage).toBeNull();
  });

  it("a throwing listener does not break other listeners", () => {
    const events = new WorkspaceEvents({ channel: null });
    let got = 0;
    events.on(() => {
      throw new Error("boom");
    });
    events.on(() => got++);
    events.emit({ store: "meta", key: "k", revision: 1 });
    expect(got).toBe(1);
  });
});

describe("MemoryProvider specifics", () => {
  it("maps a simulated quota overflow to WorkspaceError('quota') and applies nothing", async () => {
    const p = new MemoryProvider({ quotaBytes: 200 });
    expect(await p.put("documents", "small", { v: "x" })).toBe(1);
    const err = await p.put("documents", "big", { v: "x".repeat(500) }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(WorkspaceError);
    expect((err as WorkspaceError).code).toBe("quota");
    expect((err as WorkspaceError).cause).toBeInstanceOf(Error);
    expect(await p.keys("documents")).toEqual(["small"]);
  });

  it("rejects every call after close with 'unavailable'", async () => {
    const p = new MemoryProvider();
    p.close();
    await expect(p.get("meta", "k")).rejects.toMatchObject({ code: "unavailable" });
    await expect(p.put("meta", "k", {})).rejects.toMatchObject({ code: "unavailable" });
    await expect(p.batch([])).rejects.toMatchObject({ code: "unavailable" });
  });
});
