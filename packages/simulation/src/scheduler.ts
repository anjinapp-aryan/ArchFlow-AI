/**
 * Priority queue of future work, ordered by simulation time and then by scheduling order, so
 * work scheduled for the same instant runs in the order it was scheduled. The whole queue is
 * plain data (a binary heap in an array), so a snapshot can hold it.
 */

export interface Scheduled<T> {
  /** Simulation time, ms. */
  at: number;
  /** Scheduling order; also the handle used to cancel. */
  order: number;
  task: T;
}

export interface SchedulerState<T> {
  heap: Scheduled<T>[];
  nextOrder: number;
  /** Cancelled handles not yet popped. */
  cancelled: Record<number, true>;
}

export const createScheduler = <T>(): SchedulerState<T> => ({
  heap: [],
  nextOrder: 0,
  cancelled: {},
});

const before = <T>(a: Scheduled<T>, b: Scheduled<T>): boolean =>
  a.at < b.at || (a.at === b.at && a.order < b.order);

/** Add a task at time `at`; returns a handle for `cancel`. */
export function schedule<T>(s: SchedulerState<T>, at: number, task: T): number {
  if (!Number.isFinite(at) || at < 0) throw new RangeError(`invalid event time ${at}`);
  const item: Scheduled<T> = { at, order: s.nextOrder++, task };
  const h = s.heap;
  let i = h.push(item) - 1;
  while (i > 0) {
    const parent = (i - 1) >> 1;
    if (before(h[parent]!, item)) break;
    h[i] = h[parent]!;
    i = parent;
  }
  h[i] = item;
  return item.order;
}

export function cancel<T>(s: SchedulerState<T>, handle: number): void {
  if (handle >= 0 && handle < s.nextOrder) s.cancelled[handle] = true;
}

function popRaw<T>(s: SchedulerState<T>): Scheduled<T> | undefined {
  const h = s.heap;
  const top = h[0];
  const last = h.pop();
  if (!top || !last) return undefined;
  if (h.length > 0) {
    let i = 0;
    for (;;) {
      let child = 2 * i + 1;
      if (child >= h.length) break;
      if (child + 1 < h.length && before(h[child + 1]!, h[child]!)) child++;
      if (!before(h[child]!, last)) break;
      h[i] = h[child]!;
      i = child;
    }
    h[i] = last;
  }
  return top;
}

/** Next live task without removing it. Cancelled tasks at the front are discarded. */
export function peek<T>(s: SchedulerState<T>): Scheduled<T> | undefined {
  for (let top = s.heap[0]; top; top = s.heap[0]) {
    if (!s.cancelled[top.order]) return top;
    delete s.cancelled[top.order];
    popRaw(s);
  }
  return undefined;
}

export function pop<T>(s: SchedulerState<T>): Scheduled<T> | undefined {
  return peek(s) ? popRaw(s) : undefined;
}
