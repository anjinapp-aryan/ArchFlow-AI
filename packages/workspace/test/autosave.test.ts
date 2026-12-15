import { describe, expect, it } from "vitest";
import {
  createAutosave,
  outcomeFromError,
  type Clock,
  type SaveOutcome,
  type SaveStatus,
} from "../src/autosave.ts";
import { WorkspaceError } from "../src/provider.ts";

/** Manual clock: timers fire only when the test advances time. */
class FakeClock implements Clock {
  now = 0;
  private timers = new Map<number, { at: number; fn: () => void }>();
  private next = 1;
  setTimeout(fn: () => void, ms: number): unknown {
    const id = this.next++;
    this.timers.set(id, { at: this.now + ms, fn });
    return id;
  }
  clearTimeout(h: unknown): void {
    this.timers.delete(h as number);
  }
  get pending(): number {
    return this.timers.size;
  }
  /** Advance time, firing due timers in order and letting promises settle between them. */
  async advance(ms: number): Promise<void> {
    const end = this.now + ms;
    for (;;) {
      await flush();
      const due = [...this.timers.entries()]
        .filter(([, t]) => t.at <= end)
        .sort((a, b) => a[1].at - b[1].at || a[0] - b[0])[0];
      if (!due) break;
      this.timers.delete(due[0]);
      this.now = due[1].at;
      due[1].fn();
    }
    this.now = end;
    await flush();
  }
}

const flush = async (): Promise<void> => {
  for (let i = 0; i < 20; i++) await Promise.resolve();
};

function harness(results: Array<SaveOutcome | Error> = [], opts: { recovery?: boolean } = {}) {
  const clock = new FakeClock();
  const calls: number[] = [];
  const statuses: SaveStatus[] = [];
  let recoveries = 0;
  let gate: Promise<void> | null = null;
  const ctl = createAutosave({
    clock,
    save: async () => {
      calls.push(clock.now);
      if (gate) await gate;
      const r = results.length > 0 ? results.shift()! : { ok: true as const };
      if (r instanceof Error) throw r;
      return r;
    },
    ...(opts.recovery
      ? {
          recovery: async () => {
            recoveries++;
          },
        }
      : {}),
  });
  ctl.onStatus((s) => statuses.push(s));
  return {
    clock,
    ctl,
    calls,
    statuses,
    recoveries: () => recoveries,
    hold() {
      let release!: () => void;
      gate = new Promise((r) => (release = r));
      return () => {
        gate = null;
        release();
      };
    },
  };
}

describe("autosave", () => {
  it("debounces 1200 ms after the last edit and saves once", async () => {
    const h = harness();
    expect(h.ctl.status()).toBe("idle");
    h.ctl.schedule();
    await h.clock.advance(800);
    h.ctl.schedule();
    await h.clock.advance(800);
    expect(h.calls).toEqual([]);
    expect(h.ctl.status()).toBe("dirty");
    await h.clock.advance(400);
    expect(h.calls).toEqual([2000]);
    expect(h.ctl.status()).toBe("saved");
    expect(h.statuses).toEqual(["dirty", "saving", "saved"]);
  });

  it("an edit during a save triggers a trailing save", async () => {
    const h = harness();
    h.ctl.schedule();
    const release = h.hold();
    await h.clock.advance(1200);
    expect(h.ctl.status()).toBe("saving");
    h.ctl.schedule(); // edit while saving
    await h.clock.advance(1200); // debounce fires while still saving: deferred
    release();
    await h.clock.advance(0);
    expect(h.ctl.status()).toBe("dirty");
    await h.clock.advance(1200);
    expect(h.calls).toHaveLength(2);
    expect(h.ctl.status()).toBe("saved");
  });

  it("retries transient failures with exponential backoff, max 3, then error", async () => {
    const fail = { ok: false as const, reason: "unavailable" as const };
    const h = harness([fail, fail, fail, fail]);
    h.ctl.schedule();
    await h.clock.advance(1200);
    await h.clock.advance(10_000);
    // initial attempt at 1200, retries after 1 s, 2 s, 4 s
    expect(h.calls).toEqual([1200, 2200, 4200, 8200]);
    expect(h.ctl.status()).toBe("error");
    expect(h.ctl.lastFailure()).toBe("unavailable");
    // manual retry succeeds
    expect(await h.ctl.saveNow()).toEqual({ ok: true });
    expect(h.ctl.status()).toBe("saved");
    expect(h.ctl.lastFailure()).toBeNull();
  });

  it("recovers on a retry without reaching error", async () => {
    const h = harness([new WorkspaceError("quota", "full"), { ok: true }]);
    h.ctl.schedule();
    await h.clock.advance(1200);
    expect(h.ctl.status()).toBe("saving");
    await h.clock.advance(1000);
    expect(h.calls).toHaveLength(2);
    expect(h.ctl.status()).toBe("saved");
  });

  it("reports quota after retries so the UI can advise export", async () => {
    const q = { ok: false as const, reason: "quota" as const };
    const h = harness([q, q, q, q]);
    const outcome = h.ctl.saveNow();
    await h.clock.advance(20_000);
    expect(await outcome).toEqual(q);
    expect(h.calls).toHaveLength(4);
    expect(h.ctl.status()).toBe("error");
    expect(h.ctl.lastFailure()).toBe("quota");
  });

  it("a conflict never retries and edits do not auto-save over it", async () => {
    const h = harness([{ ok: false, reason: "conflict" }]);
    h.ctl.schedule();
    await h.clock.advance(1200);
    expect(h.ctl.status()).toBe("conflict");
    await h.clock.advance(60_000);
    expect(h.calls).toHaveLength(1);
    h.ctl.schedule();
    await h.clock.advance(5000);
    expect(h.calls).toHaveLength(1);
    expect(h.ctl.status()).toBe("conflict");
    // the user's explicit choice
    expect(await h.ctl.saveNow()).toEqual({ ok: true });
    expect(h.ctl.status()).toBe("saved");
  });

  it("saveNow cancels the debounce and saves immediately; concurrent saveNow calls serialize", async () => {
    const h = harness();
    h.ctl.schedule();
    const [a, b] = await Promise.all([h.ctl.saveNow(), h.ctl.saveNow()]);
    expect(a).toEqual({ ok: true });
    expect(b).toEqual({ ok: true });
    expect(h.calls).toEqual([0, 0]);
    await h.clock.advance(5000);
    expect(h.calls).toHaveLength(2); // the debounce did not fire a third save
  });

  it("writes a recovery snapshot every 30 s while dirty, and stops once saved", async () => {
    const h = harness([{ ok: false, reason: "conflict" }], { recovery: true });
    h.ctl.schedule();
    await h.clock.advance(1200); // conflict: changes stay unsaved
    await h.clock.advance(60_000);
    expect(h.recoveries()).toBe(2);
    await h.ctl.saveNow();
    await h.clock.advance(120_000);
    expect(h.recoveries()).toBe(2);
    expect(h.clock.pending).toBe(0);
  });

  it("dispose stops timers and ignores later edits", async () => {
    const h = harness([], { recovery: true });
    h.ctl.schedule();
    h.ctl.dispose();
    expect(h.clock.pending).toBe(0);
    h.ctl.schedule();
    await h.clock.advance(60_000);
    expect(h.calls).toEqual([]);
    expect(await h.ctl.saveNow()).toEqual({ ok: false, reason: "unavailable" });
  });

  it("maps thrown errors to outcomes", () => {
    expect(outcomeFromError(new WorkspaceError("conflict", "x"))).toEqual({
      ok: false,
      reason: "conflict",
    });
    expect(outcomeFromError(new WorkspaceError("quota", "x"))).toEqual({
      ok: false,
      reason: "quota",
    });
    expect(outcomeFromError(new Error("x"))).toEqual({ ok: false, reason: "unavailable" });
  });
});
