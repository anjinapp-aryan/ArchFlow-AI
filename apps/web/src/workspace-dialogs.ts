/**
 * Small DOM helpers for the Phase 6 project dialogs: focus return, a generic modal (confirm,
 * prompt, form) and element construction. Native `<dialog>.showModal()` makes the rest of the
 * page inert (focus stays inside), closes on Escape (`cancel`), and focus goes back to the control
 * that opened it. Every text is set with `textContent`.
 */

export const $ = <T extends HTMLElement>(id: string): T => {
  const e = document.getElementById(id);
  if (!e) throw new Error(`missing #${id}`);
  return e as T;
};

export const el = <K extends keyof HTMLElementTagNameMap>(
  tag: K,
  cls?: string,
  text?: string,
): HTMLElementTagNameMap[K] => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
};

export function button(
  text: string,
  onClick: () => void,
  opts: { cls?: string; id?: string; label?: string; title?: string; disabled?: boolean } = {},
): HTMLButtonElement {
  const b = el("button", opts.cls, text);
  b.type = "button";
  if (opts.id) b.id = opts.id;
  if (opts.label) b.setAttribute("aria-label", opts.label);
  if (opts.title) b.title = opts.title;
  if (opts.disabled) b.disabled = true;
  b.addEventListener("click", onClick);
  return b;
}

let fieldIds = 0;
/** A labelled text field (label element wraps the input, so it is named for assistive tech). */
export function textField(
  label: string,
  value: string,
  opts: { max?: number; id?: string; type?: string } = {},
): { field: HTMLLabelElement; input: HTMLInputElement } {
  const field = el("label", "field");
  const input = el("input");
  input.type = opts.type ?? "text";
  input.id = opts.id ?? `ws-field-${++fieldIds}`;
  input.value = value;
  input.autocomplete = "off";
  if (opts.max) input.maxLength = opts.max;
  field.append(el("span", "field-label", label), input);
  return { field, input };
}

const openers = new WeakMap<HTMLDialogElement, HTMLElement | null>();

/** Open a dialog modally, remembering where focus was so that closing returns it there. */
export function showDialog(d: HTMLDialogElement, focus?: HTMLElement): void {
  if (d.open) {
    focus?.focus();
    return;
  }
  const active = document.activeElement;
  openers.set(d, active instanceof HTMLElement && active !== document.body ? active : null);
  d.showModal();
  focus?.focus();
}

/** Call once per dialog: on close, focus goes back to the opener (when it is still usable). */
export function returnFocusOnClose(d: HTMLDialogElement, fallback: () => HTMLElement): void {
  d.addEventListener("close", () => {
    const back = openers.get(d);
    openers.delete(d);
    const target =
      back &&
      back.isConnected &&
      !back.closest("[hidden], dialog:not([open])") &&
      !(back as HTMLButtonElement).disabled
        ? back
        : fallback();
    target.focus({ preventScroll: true });
  });
}

export interface ModalAction {
  value: string;
  label: string;
  kind?: "primary" | "danger" | "";
  /** Disabled until `enable()` returns true (checked on every input in the body). */
  enable?: () => boolean;
}

export interface ModalOptions {
  title: string;
  body: Array<Node | string>;
  actions: ModalAction[];
  /** Element to focus first (default: the first input, else the first enabled action). */
  focus?: HTMLElement;
  /** Validate before closing with a non-cancel action; return an error text to stay open. */
  check?: (value: string) => string | undefined;
}

let pending: ((v: string) => void) | undefined;

/**
 * Show the shared modal and resolve with the chosen action's value, or "cancel" (Escape or the
 * Cancel action). A second request while one is open cancels the first.
 */
export function modal(opts: ModalOptions): Promise<string> {
  const d = $<HTMLDialogElement>("ws-modal");
  if (pending) {
    const p = pending;
    pending = undefined;
    p("cancel");
    if (d.open) d.close();
  }
  $("ws-modal-h").textContent = opts.title;
  const body = $("ws-modal-body");
  body.replaceChildren(
    ...opts.body.map((b) => (typeof b === "string" ? el("p", undefined, b) : b)),
  );
  const err = $("ws-modal-error");
  err.textContent = "";
  const foot = $("ws-modal-foot");
  const buttons: Array<[ModalAction, HTMLButtonElement]> = [];
  return new Promise<string>((resolve) => {
    let done = false;
    const finish = (v: string): void => {
      if (done) return;
      done = true;
      if (pending === resolveOnce) pending = undefined;
      d.removeEventListener("cancel", onCancel);
      body.removeEventListener("input", sync);
      body.removeEventListener("keydown", onKey);
      if (d.open) d.close();
      resolve(v);
    };
    const resolveOnce = (v: string): void => finish(v);
    pending = resolveOnce;
    const onCancel = (e: Event): void => {
      e.preventDefault();
      finish("cancel");
    };
    const sync = (): void => {
      for (const [a, b] of buttons) if (a.enable) b.disabled = !a.enable();
    };
    foot.replaceChildren(el("span", "spacer"));
    for (const a of opts.actions) {
      const b = button(
        a.label,
        () => {
          if (a.value !== "cancel" && opts.check) {
            const problem = opts.check(a.value);
            if (problem) {
              err.textContent = problem;
              return;
            }
          }
          finish(a.value);
        },
        { cls: a.kind === "primary" ? "primary" : a.kind === "danger" ? "danger" : "" },
      );
      b.dataset["value"] = a.value;
      buttons.push([a, b]);
      foot.append(b);
    }
    d.addEventListener("cancel", onCancel);
    body.addEventListener("input", sync);
    sync();
    const first =
      opts.focus ??
      body.querySelector<HTMLElement>("input, select, textarea") ??
      buttons.find(([a, b]) => a.kind === "primary" && !b.disabled)?.[1] ??
      buttons.find(([, b]) => !b.disabled)?.[1];
    body.addEventListener("keydown", onKey);
    showDialog(d, first);
  });

  // Enter in a text field chooses the primary action
  function onKey(e: KeyboardEvent): void {
    if (e.key !== "Enter" || !(e.target instanceof HTMLInputElement)) return;
    if (e.target.type === "checkbox") return;
    const primary = foot.querySelector<HTMLButtonElement>("button.primary");
    if (primary && !primary.disabled) {
      e.preventDefault();
      primary.click();
    }
  }
}

/** Trigger a file download of `text` (Blob URL, no network). */
export function downloadText(name: string, text: string, type: string): void {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}
