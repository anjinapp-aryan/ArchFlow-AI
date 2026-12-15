import { isWorkspaceError } from "./provider.ts";

/**
 * Autosave controller (contract section 5).
 *
 * - `schedule()` after every edit: status `dirty`, save 1200 ms after the last edit (debounce).
 *   Edits made while a save runs are saved by a trailing save afterwards.
 * - Transient failures (`quota`, `unavailable`) retry automatically with exponential backoff
 *   (base, 2x, 4x), at most `retries` (3) times, then status `error`. The next edit or
 *   `saveNow()` (manual retry) starts again.
 * - `conflict` (the stored document changed elsewhere) never retries: status `conflict` until
 *   `saveNow()` (the user's explicit choice) succeeds. Edits keep the conflict visible.
 * - While there are unsaved changes, `recovery()` runs every 30 s (recovery snapshot).
 * - All timing goes through the injected `Clock`, so tests are deterministic.
 */
export type SaveStatus = "idle" | "dirty" | "saving" | "saved" | "error" | "conflict";
export type SaveFailure = "conflict" | "quota" | "unavailable";
export type SaveOutcome = { ok: true } | { ok: false; reason: SaveFailure };

export interface Clock {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export const systemClock: Clock = {
  setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
  clearTimeout: (h) => globalThis.clearTimeout(h as ReturnType<typeof globalThis.setTimeout>),
};

export interface AutosaveOptions {
  save: () => Promise<SaveOutcome>;
  debounceMs?: number;
  retries?: number;
  /** First retry delay; doubles per retry. */
  backoffMs?: number;
  recovery?: () => Promise<void>;
  recoveryIntervalMs?: number;
  clock?: Clock;
}

export interface AutosaveController {
  schedule(): void;
  saveNow(): Promise<SaveOutcome>;
  status(): SaveStatus;
  /** Reason of the last failure (`quota` = show export advice), or null. */
  lastFailure(): SaveFailure | null;
  onStatus(listener: (s: SaveStatus) => void): () => void;
  dispose(): void;
}

export const AUTOSAVE_DEFAULTS = {
  debounceMs: 1200,
  retries: 3,
  backoffMs: 1000,
  recoveryIntervalMs: 30_000,
} as const;

/** Map a thrown error to a save outcome (for `save` implementations). */
export function outcomeFromError(err: unknown): SaveOutcome {
  if (isWorkspaceError(err, "conflict")) return { ok: false, reason: "conflict" };
  if (isWorkspaceError(err, "quota")) return { ok: false, reason: "quota" };
  return { ok: false, reason: "unavailable" };
}

export function createAutosave(options: AutosaveOptions): AutosaveController {
  const clock = options.clock ?? systemClock;
  const debounceMs = options.debounceMs ?? AUTOSAVE_DEFAULTS.debounceMs;
  const retries = options.retries ?? AUTOSAVE_DEFAULTS.retries;
  const backoffMs = options.backoffMs ?? AUTOSAVE_DEFAULTS.backoffMs;
  const recoveryMs = options.recoveryIntervalMs ?? AUTOSAVE_DEFAULTS.recoveryIntervalMs;

  let status: SaveStatus = "idle";
  let failure: SaveFailure | null = null;
  /** Edits not yet covered by a successful save. */
  let dirty = false;
  /** An edit arrived after the running save read the content. */
  let editedDuringSave = false;
  let debounceTimer: unknown = null;
  let recoveryTimer: unknown = null;
  let running: Promise<SaveOutcome> | null = null;
  let disposed = false;
  const listeners = new Set<(s: SaveStatus) => void>();

  const setStatus = (s: SaveStatus): void => {
    if (s === status) return;
    status = s;
    for (const l of [...listeners]) {
      try {
        l(s);
      } catch {
        // listener errors never break saving
      }
    }
  };

  const clearDebounce = (): void => {
    if (debounceTimer !== null) clock.clearTimeout(debounceTimer);
    debounceTimer = null;
  };

  const ensureRecoveryTimer = (): void => {
    if (!options.recovery || recoveryTimer !== null || disposed) return;
    recoveryTimer = clock.setTimeout(() => {
      recoveryTimer = null;
      if (disposed || !dirty) return;
      options.recovery!().catch(() => undefined);
      ensureRecoveryTimer();
    }, recoveryMs);
  };

  const stopRecoveryTimer = (): void => {
    if (recoveryTimer !== null) clock.clearTimeout(recoveryTimer);
    recoveryTimer = null;
  };

  const sleep = (ms: number): Promise<void> =>
    new Promise((resolve) => {
      clock.setTimeout(resolve, ms);
    });

  const attempt = async (): Promise<SaveOutcome> => {
    try {
      return await options.save();
    } catch (err) {
      return outcomeFromError(err);
    }
  };

  /** One save, with automatic retries for transient failures. */
  const runSave = async (): Promise<SaveOutcome> => {
    setStatus("saving");
    let outcome: SaveOutcome = { ok: false, reason: "unavailable" };
    for (let i = 0; i <= retries; i++) {
      editedDuringSave = false;
      outcome = await attempt();
      if (disposed) return outcome;
      if (outcome.ok || outcome.reason === "conflict") break;
      if (i < retries) await sleep(backoffMs * 2 ** i);
      if (disposed) return outcome;
    }
    if (outcome.ok) {
      failure = null;
      dirty = editedDuringSave;
      if (dirty) {
        setStatus("dirty");
        arm(); // trailing save for edits made during the save
      } else {
        stopRecoveryTimer();
        setStatus("saved");
      }
    } else {
      failure = outcome.reason;
      setStatus(outcome.reason === "conflict" ? "conflict" : "error");
    }
    return outcome;
  };

  const start = (): Promise<SaveOutcome> => {
    const p = runSave().finally(() => {
      if (running === p) running = null;
    });
    running = p;
    return p;
  };

  function arm(): void {
    clearDebounce();
    if (disposed) return;
    debounceTimer = clock.setTimeout(() => {
      debounceTimer = null;
      if (running) {
        editedDuringSave = true; // the running save's trailing step re-arms
        return;
      }
      void start();
    }, debounceMs);
  }

  return {
    schedule() {
      if (disposed) return;
      dirty = true;
      if (running) editedDuringSave = true;
      ensureRecoveryTimer();
      if (status === "conflict") return; // never auto-save over a conflict
      if (!running) setStatus("dirty");
      arm();
    },
    async saveNow() {
      if (disposed) return { ok: false, reason: "unavailable" };
      clearDebounce();
      while (running) {
        editedDuringSave = true;
        await running.catch(() => undefined);
        clearDebounce(); // the trailing save is this explicit save
      }
      if (disposed) return { ok: false, reason: "unavailable" };
      return start();
    },
    status: () => status,
    lastFailure: () => failure,
    onStatus(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    dispose() {
      disposed = true;
      clearDebounce();
      stopRecoveryTimer();
      listeners.clear();
    },
  };
}
