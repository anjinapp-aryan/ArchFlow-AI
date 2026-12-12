/**
 * Undo/redo history of editor documents. Pure: it stores whole immutable snapshots (the editor
 * never mutates a document in place), so undo is exact. The present snapshot is always part of
 * the history; `push` discards the redo branch; the number of undo steps is bounded.
 */
export class EditorHistory<T> {
  private past: { label: string; value: T }[] = [];
  private future: { label: string; value: T }[] = [];
  private now: { label: string; value: T };
  private readonly max: number;

  constructor(initial: T, label = "Start", max = 100) {
    this.now = { label, value: initial };
    this.max = Math.max(1, Math.floor(max));
  }

  get present(): T {
    return this.now.value;
  }
  get presentLabel(): string {
    return this.now.label;
  }
  get canUndo(): boolean {
    return this.past.length > 0;
  }
  get canRedo(): boolean {
    return this.future.length > 0;
  }
  /** Label of the edit that Undo would take back. */
  get undoLabel(): string | undefined {
    return this.past.length > 0 ? this.now.label : undefined;
  }
  /** Label of the edit that Redo would bring back. */
  get redoLabel(): string | undefined {
    return this.future[this.future.length - 1]?.label;
  }
  get undoDepth(): number {
    return this.past.length;
  }

  /** Record a new present. The redo branch is dropped. */
  push(label: string, value: T): void {
    this.past.push(this.now);
    if (this.past.length > this.max) this.past.shift();
    this.now = { label, value };
    this.future = [];
  }

  /** Replace the present without adding a step (for example after the pipeline normalised it). */
  replacePresent(value: T): void {
    this.now = { label: this.now.label, value };
  }

  undo(): T | undefined {
    const prev = this.past.pop();
    if (!prev) return undefined;
    this.future.push(this.now);
    this.now = prev;
    return this.now.value;
  }

  redo(): T | undefined {
    const next = this.future.pop();
    if (!next) return undefined;
    this.past.push(this.now);
    this.now = next;
    return this.now.value;
  }

  /** Start over from `value` (a new editing session). */
  reset(value: T, label = "Start"): void {
    this.past = [];
    this.future = [];
    this.now = { label, value };
  }
}
