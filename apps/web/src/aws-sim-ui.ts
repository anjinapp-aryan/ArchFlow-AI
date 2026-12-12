/**
 * AWS simulation presets in the Simulate tab. A picker lists the presets that fit the diagram
 * on screen (`awsPresetOptions`), "Run preset" runs one (`runAwsPreset`), shows the animation and
 * its walkthrough, and lists the headline figures. Every title, caption and figure is labelled
 * "Simulated" and the AWS simulation notice is always shown with the results. All text is set
 * with `textContent`.
 */
import type { CanonicalDocument, Story } from "@archflow/canonical-model";
import { awsPresetOptions, runAwsPreset, type AwsPresetOption } from "./aws-story.ts";

export interface AwsSimHost {
  /** The diagram being edited (never the simulation's animation). */
  diagram(): CanonicalDocument | undefined;
  /** Show a simulation animation and its walkthrough in the player. */
  show(document: CanonicalDocument, story: Story | undefined): boolean;
  /** Back to the edited diagram. */
  restore(): void;
  /** True (and the user is told) while the animation on screen must not be replaced. */
  blocked(): boolean;
  openStory(): void;
}

const byId = <T extends HTMLElement>(id: string): T => {
  const e = document.getElementById(id);
  if (!e) throw new Error(`Missing element #${id}`);
  return e as T;
};

export class AwsSimUi {
  private options: AwsPresetOption[] = [];
  private ticket = 0;
  private shown = false;

  constructor(private readonly host: AwsSimHost) {
    byId("aws-sim-preset").addEventListener("change", () => this.describe());
    byId("aws-sim-run").addEventListener("click", () => void this.run());
    byId("aws-sim-exit").addEventListener("click", () => this.exit());
    this.refresh();
  }

  /** The application loaded another diagram: forget the previous run, offer the matching presets. */
  diagramChanged(): void {
    this.ticket++;
    this.shown = false;
    this.refresh();
  }

  private status(text: string, error = false): void {
    const e = byId("aws-sim-status");
    e.textContent = text;
    e.classList.toggle("error", error);
  }

  private refresh(): void {
    const doc = this.host.diagram();
    this.options = doc ? awsPresetOptions(doc) : [];
    const box = byId("aws-sim");
    box.hidden = this.options.length === 0;
    const select = byId<HTMLSelectElement>("aws-sim-preset");
    select.replaceChildren(...this.options.map((o) => new Option(o.title, o.id)));
    byId("aws-sim-results").replaceChildren();
    byId("aws-sim-results").hidden = true;
    byId("aws-sim-exit").hidden = true;
    this.status("");
    this.describe();
  }

  private describe(): void {
    const id = byId<HTMLSelectElement>("aws-sim-preset").value;
    byId("aws-sim-summary").textContent = this.options.find((o) => o.id === id)?.summary ?? "";
  }

  private async run(): Promise<void> {
    const doc = this.host.diagram();
    const id = byId<HTMLSelectElement>("aws-sim-preset").value;
    if (!doc || id === "" || this.host.blocked()) return;
    const ticket = ++this.ticket;
    const runButton = byId<HTMLButtonElement>("aws-sim-run");
    runButton.disabled = true;
    this.status("Simulating…");
    try {
      const out = await runAwsPreset(doc, id, { cancelled: () => this.ticket !== ticket });
      if (out === undefined || this.ticket !== ticket) return;
      if (!out.ok) return this.status(out.message, true);
      const { value } = out;
      if (!this.host.show(value.document, value.story)) {
        this.status("The animation engine refused the run.", true);
        return;
      }
      this.shown = true;
      this.renderResults(value.presetTitle, value.rows, value.notice);
      byId("aws-sim-exit").hidden = false;
      this.host.openStory();
      this.status(
        `Simulated: ${value.presetTitle}. The walkthrough is in the Story tab; play it from there.`,
      );
    } finally {
      runButton.disabled = false;
    }
  }

  private renderResults(
    title: string,
    rows: readonly { label: string; value: string }[],
    notice: string,
  ): void {
    const box = byId("aws-sim-results");
    box.hidden = false;
    const table = document.createElement("table");
    table.className = "sim-table";
    for (const r of rows) {
      const tr = document.createElement("tr");
      const th = document.createElement("th");
      th.textContent = r.label;
      const td = document.createElement("td");
      td.textContent = r.value;
      tr.append(th, td);
      table.append(tr);
    }
    const h = document.createElement("h3");
    h.textContent = `Simulated results: ${title}`;
    const p = document.createElement("p");
    p.className = "small muted";
    p.textContent = notice;
    box.replaceChildren(h, table, p);
  }

  private exit(): void {
    if (!this.shown || this.host.blocked()) return;
    this.ticket++;
    this.shown = false;
    this.host.restore();
    byId("aws-sim-results").replaceChildren();
    byId("aws-sim-results").hidden = true;
    byId("aws-sim-exit").hidden = true;
    this.status("Back to editing.");
  }
}
