import {
  ADR_SCHEMA,
  ADR_STATUSES,
  AdrSetSchema,
  ASSISTANT_LIMITS,
  type Adr,
  type AdrSet,
} from "./contracts.ts";
import { cleanAssistantText, mdBlock, mdInline, uniqueById } from "./requirements.ts";

/** Architecture decision records: cleaning, status transitions and export (MADR layout). */

type AdrStatus = Adr["status"];

/** Follows `supersededBy` links; true when they lead back to `start`. */
function leadsBack(byId: Map<string, string | undefined>, start: string): boolean {
  const seen = new Set<string>();
  for (let cur = byId.get(start); cur !== undefined; cur = byId.get(cur)) {
    if (cur === start) return true;
    if (seen.has(cur)) return false;
    seen.add(cur);
  }
  return false;
}

export function sanitizeAdrs(
  set: AdrSet,
  ctx: { requirementIds: string[]; componentIds: string[]; relationshipIds: string[] },
): { adrs: Adr[]; issues: string[] } {
  const parsed = AdrSetSchema.safeParse(set);
  if (!parsed.success)
    return {
      adrs: [],
      issues: parsed.error.issues
        .slice(0, 10)
        .map((i) => `${i.path.map(String).join("/") || "adrs"}: ${i.message}`),
    };
  const issues: string[] = [];
  const known = {
    req: new Set(ctx.requirementIds),
    comp: new Set(ctx.componentIds),
    rel: new Set(ctx.relationshipIds),
  };
  const refs = (adr: string, what: string, ids: string[], ok: Set<string>): string[] => {
    const uniq = [...new Set(ids)];
    const kept = uniq.filter((id) => ok.has(id));
    if (kept.length !== uniq.length) issues.push(`${adr}: unknown ${what} ids dropped`);
    return kept;
  };
  const list = (xs: string[]): string[] =>
    xs.map((x) => cleanAssistantText(x)).filter((x) => x !== "");
  const adrs: Adr[] = uniqueById(parsed.data.adrs, "ADR", issues)
    .slice(0, ASSISTANT_LIMITS.maxAdrs)
    .map((a) => ({
      id: a.id,
      title: cleanAssistantText(a.title, ASSISTANT_LIMITS.maxShort) || a.id,
      status: a.status,
      ...(a.supersededBy !== undefined ? { supersededBy: a.supersededBy } : {}),
      context: cleanAssistantText(a.context),
      problem: cleanAssistantText(a.problem),
      decision: cleanAssistantText(a.decision),
      alternatives: a.alternatives.map((o) => ({
        name: cleanAssistantText(o.name, ASSISTANT_LIMITS.maxShort) || "Option",
        pros: list(o.pros),
        cons: list(o.cons),
      })),
      consequences: list(a.consequences),
      assumptions: list(a.assumptions),
      requirementIds: refs(a.id, "requirement", a.requirementIds, known.req),
      componentIds: refs(a.id, "component", a.componentIds, known.comp),
      relationshipIds: refs(a.id, "relationship", a.relationshipIds, known.rel),
    }));

  // status / supersededBy consistency
  const ids = new Set(adrs.map((a) => a.id));
  const resolve = (a: Adr, why: string): void => {
    issues.push(`${a.id}: ${why}`);
    delete a.supersededBy;
    if (a.status === "superseded") a.status = "proposed";
  };
  for (const a of adrs) {
    if (a.status !== "superseded") {
      if (a.supersededBy !== undefined)
        resolve(a, "supersededBy removed because the status is not superseded");
    } else if (a.supersededBy === undefined)
      resolve(a, "superseded without a replacement; reset to proposed");
    else if (a.supersededBy === a.id) resolve(a, "cannot supersede itself; reset to proposed");
    else if (!ids.has(a.supersededBy)) resolve(a, "replacement does not exist; reset to proposed");
  }
  const links = new Map(adrs.map((a) => [a.id, a.supersededBy]));
  for (const a of adrs)
    if (a.supersededBy !== undefined && leadsBack(links, a.id))
      resolve(a, "supersede cycle; reset to proposed");
  return { adrs, issues };
}

/** Whether a status change is allowed, with the reason when it is not. */
export function canSetAdrStatus(
  adrs: readonly Adr[],
  id: string,
  status: AdrStatus,
  supersededBy?: string,
): { ok: true } | { ok: false; reason: string } {
  if (!adrs.some((a) => a.id === id)) return { ok: false, reason: `unknown ADR "${id}"` };
  if (!(ADR_STATUSES as readonly string[]).includes(status))
    return { ok: false, reason: `unknown status "${String(status)}"` };
  if (status !== "superseded") {
    return supersededBy === undefined
      ? { ok: true }
      : { ok: false, reason: "supersededBy is only allowed with the status superseded" };
  }
  if (supersededBy === undefined)
    return { ok: false, reason: "a superseded ADR needs the id of its replacement" };
  if (supersededBy === id) return { ok: false, reason: "an ADR cannot supersede itself" };
  if (!adrs.some((a) => a.id === supersededBy))
    return { ok: false, reason: `replacement "${supersededBy}" does not exist` };
  const links = new Map(adrs.map((a) => [a.id, a.supersededBy]));
  links.set(id, supersededBy);
  if (leadsBack(links, id)) return { ok: false, reason: "that would create a supersede cycle" };
  return { ok: true };
}

/** Returns a new list with one ADR's status changed. Throws when `canSetAdrStatus` refuses. */
export function setAdrStatus(
  adrs: Adr[],
  id: string,
  status: AdrStatus,
  supersededBy?: string,
): Adr[] {
  const check = canSetAdrStatus(adrs, id, status, supersededBy);
  if (!check.ok) throw new Error(check.reason);
  return adrs.map((a) => {
    if (a.id !== id) return a;
    const { supersededBy: _old, ...rest } = a;
    void _old;
    return status === "superseded"
      ? { ...rest, status, supersededBy: supersededBy! }
      : { ...rest, status };
  });
}

const bullets = (xs: string[]): string[] => xs.map((x) => `* ${mdInline(x)}`);

/** One ADR in MADR layout (status, context and problem, options, outcome, consequences). */
export function adrToMarkdown(adr: Adr): string {
  const out: string[] = [`# ${mdInline(adr.id)}: ${mdInline(adr.title)}`, ""];
  out.push(
    `* Status: ${adr.status}${adr.status === "superseded" && adr.supersededBy ? ` by ${mdInline(adr.supersededBy)}` : ""}`,
    "",
    "## Context and Problem Statement",
    "",
    mdBlock(adr.context),
    "",
    mdBlock(adr.problem),
    "",
    "## Considered Options",
    "",
    ...(adr.alternatives.length
      ? bullets(adr.alternatives.map((o) => o.name))
      : ["* None recorded"]),
    "",
    "## Decision Outcome",
    "",
    mdBlock(adr.decision),
    "",
  );
  if (adr.consequences.length) out.push("### Consequences", "", ...bullets(adr.consequences), "");
  if (adr.alternatives.length) {
    out.push("## Pros and Cons of the Options", "");
    for (const o of adr.alternatives) {
      out.push(`### ${mdInline(o.name)}`, "");
      out.push(...o.pros.map((x) => `* Good, because ${mdInline(x)}`));
      out.push(...o.cons.map((x) => `* Bad, because ${mdInline(x)}`));
      out.push("");
    }
  }
  if (adr.assumptions.length) out.push("## Assumptions", "", ...bullets(adr.assumptions), "");
  const trace = [
    ["Requirements", adr.requirementIds],
    ["Components", adr.componentIds],
    ["Relationships", adr.relationshipIds],
  ] as const;
  if (trace.some(([, v]) => v.length)) {
    out.push("## Links", "");
    for (const [name, v] of trace)
      if (v.length) out.push(`* ${name}: ${v.map(mdInline).join(", ")}`);
    out.push("");
  }
  return (
    out
      .join("\n")
      .replace(/\n{3,}/g, "\n\n")
      .trimEnd() + "\n"
  );
}

/** All ADRs as one document with an index. */
export function adrsToMarkdown(adrs: Adr[]): string {
  if (adrs.length === 0) return "# Architecture Decision Records\n\n_No decisions recorded._\n";
  const index = adrs.map((a) => `* ${mdInline(a.id)}: ${mdInline(a.title)} (${a.status})`);
  return (
    [
      "# Architecture Decision Records",
      "",
      ...index,
      "",
      ...adrs.map((a) => `---\n\n${adrToMarkdown(a)}`),
    ]
      .join("\n")
      .trimEnd() + "\n"
  );
}

export function adrsToJson(adrs: Adr[]): string {
  const set: AdrSet = { schema: ADR_SCHEMA, adrs };
  return JSON.stringify(set, null, 2) + "\n";
}
