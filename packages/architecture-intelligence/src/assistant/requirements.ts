import {
  ASSISTANT_LIMITS,
  type Assumption,
  type Requirement,
  type RequirementGap,
  type RequirementsSpec,
} from "./contracts.ts";

/**
 * Requirements specification logic: cleaning of untrusted model output and the user's decisions
 * on assumptions. Everything here is pure and deterministic; nothing mutates its input.
 */

// --- shared text helpers (also used by generate/alternatives/adr) ----------------------------

/** Removes control characters, normalises line endings and bounds the length. */
export function cleanAssistantText(
  s: string,
  max: number = ASSISTANT_LIMITS.maxText,
  multiline = false,
): string {
  const stripped = String(s ?? "")
    .replace(/\r\n?/g, "\n")
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "");
  const out = multiline ? stripped.trim() : stripped.replace(/\s+/g, " ").trim();
  return out.length > max ? out.slice(0, max).trimEnd() : out;
}

/** Keeps the first entry of every id and reports the later duplicates. */
export function uniqueById<T extends { id: string }>(
  items: readonly T[],
  what: string,
  issues: string[],
): T[] {
  const seen = new Set<string>();
  const out: T[] = [];
  for (const it of items) {
    if (seen.has(it.id)) {
      issues.push(`duplicate ${what} id "${it.id}" dropped`);
      continue;
    }
    seen.add(it.id);
    out.push(it);
  }
  return out;
}

/** Escapes text for Markdown output: no raw HTML, no accidental headings, one line. */
export function mdInline(s: string): string {
  return cleanAssistantText(s, 2000)
    .replace(/</g, "&lt;")
    .replace(/^([#>*+-])/, "\\$1");
}

/** Like `mdInline` but keeps line breaks (lines cannot start a heading, quote or HTML block). */
export function mdBlock(s: string): string {
  return cleanAssistantText(s, 4000, true)
    .split("\n")
    .map((l) => l.replace(/</g, "&lt;").replace(/^(\s*)([#>])/, "$1\\$2"))
    .join("\n");
}

const words = (s: string): string[] => s.toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) ?? [];

// --- sanitising -------------------------------------------------------------------------------

/**
 * Cleans a requirements specification that came from a model:
 * - duplicate ids are dropped (never silently renumbered, because other ids refer to them);
 * - dangling `dependsOn`, assumption and default-assumption references are removed;
 * - an explicit requirement needs `sourceText`, otherwise it is treated as inferred;
 * - an inferred requirement must be linked from a live (not rejected) assumption, otherwise it is
 *   downgraded (low confidence, priority could, open question) rather than presented as fact;
 * - when `userText` is given, an explicit requirement whose source shares almost no words with
 *   it is flagged and set to low confidence.
 */
export function sanitizeRequirementsSpec(
  spec: RequirementsSpec,
  userText?: string,
): { spec: RequirementsSpec; issues: string[] } {
  const issues: string[] = [];
  const requirements = uniqueById(spec.requirements, "requirement", issues).slice(
    0,
    ASSISTANT_LIMITS.maxRequirements,
  );
  const reqIds = new Set(requirements.map((r) => r.id));

  const assumptions: Assumption[] = uniqueById(spec.assumptions, "assumption", issues)
    .slice(0, ASSISTANT_LIMITS.maxAssumptions)
    .map((a) => {
      const ids = [...new Set(a.requirementIds)];
      const kept = ids.filter((id) => reqIds.has(id));
      if (kept.length !== ids.length)
        issues.push(`assumption ${a.id} referenced unknown requirements; removed`);
      return { ...a, text: cleanAssistantText(a.text), requirementIds: kept };
    });
  const asmIds = new Set(assumptions.map((a) => a.id));
  const supported = new Set<string>();
  for (const a of assumptions)
    if (a.status !== "rejected") for (const id of a.requirementIds) supported.add(id);

  const sourceWords = userText === undefined ? undefined : new Set(words(userText));
  const cleaned: Requirement[] = requirements.map((r) => {
    let out: Requirement = {
      ...r,
      description: cleanAssistantText(r.description),
      sourceText: cleanAssistantText(r.sourceText),
      openQuestions: r.openQuestions.map((q) => cleanAssistantText(q)).filter((q) => q !== ""),
    };
    const deps = [...new Set(r.dependsOn)].filter((d) => d !== r.id && reqIds.has(d));
    if (deps.length !== new Set(r.dependsOn).size)
      issues.push(`${r.id}: dependsOn referenced unknown or own requirement; removed`);
    out.dependsOn = deps;

    if (out.origin === "explicit" && out.sourceText === "") {
      issues.push(`${r.id}: explicit requirement without source text treated as inferred`);
      out = { ...out, origin: "inferred" };
    }
    if (out.origin === "explicit" && sourceWords && sourceWords.size > 0) {
      const w = words(out.sourceText);
      const hit = w.filter((x) => sourceWords.has(x)).length;
      if (w.length > 0 && hit / w.length < 0.4) {
        issues.push(`${r.id}: source text does not match the user's input; confidence lowered`);
        out = { ...out, confidence: "low" };
      }
    }
    if (out.origin === "inferred" && !supported.has(out.id)) {
      issues.push(`${r.id}: inferred without a supporting assumption; downgraded`);
      const note = "Unconfirmed inference: confirm or remove.";
      out = {
        ...out,
        confidence: "low",
        priority: "could",
        openQuestions: out.openQuestions.includes(note)
          ? out.openQuestions
          : [...out.openQuestions, note].slice(0, ASSISTANT_LIMITS.maxList),
      };
    }
    return out;
  });

  const gaps: RequirementGap[] = uniqueById(spec.gaps, "gap", issues)
    .slice(0, 10)
    .map((g) => {
      const base = {
        id: g.id,
        question: cleanAssistantText(g.question),
        whyItMatters: cleanAssistantText(g.whyItMatters),
      };
      if (g.defaultAssumptionId === undefined) return base;
      if (asmIds.has(g.defaultAssumptionId))
        return { ...base, defaultAssumptionId: g.defaultAssumptionId };
      issues.push(`gap ${g.id}: unknown default assumption removed`);
      return base;
    });

  return {
    spec: {
      schema: spec.schema,
      title: cleanAssistantText(spec.title, ASSISTANT_LIMITS.maxShort) || "Requirements",
      summary: cleanAssistantText(spec.summary),
      requirements: cleaned,
      assumptions,
      gaps,
      conflicts: spec.conflicts
        .map((c) => cleanAssistantText(c))
        .filter((c) => c !== "")
        .slice(0, 10),
    },
    issues,
  };
}

/**
 * Records the user's decision on one assumption. An unknown id, or `modified` without new text,
 * leaves the specification unchanged. Requirements that depended only on a rejected assumption
 * are downgraded by re-running the sanitiser.
 */
export function decideAssumption(
  spec: RequirementsSpec,
  assumptionId: string,
  decision: { status: "accepted" | "rejected" | "modified"; text?: string },
): RequirementsSpec {
  const target = spec.assumptions.find((a) => a.id === assumptionId);
  if (!target) return spec;
  let text = target.text;
  if (decision.status === "modified") {
    const t = cleanAssistantText(decision.text ?? "");
    if (t === "") return spec;
    text = t;
  }
  const next: RequirementsSpec = {
    ...spec,
    assumptions: spec.assumptions.map((a) =>
      a.id === assumptionId ? { ...a, status: decision.status, text } : a,
    ),
  };
  return sanitizeRequirementsSpec(next).spec;
}

// --- export -----------------------------------------------------------------------------------

/** Markdown view of a specification: requirements by priority, assumptions, gaps, conflicts. */
export function requirementsToMarkdown(spec: RequirementsSpec): string {
  const out: string[] = [`# ${mdInline(spec.title)}`, ""];
  if (spec.summary) out.push(mdBlock(spec.summary), "");
  out.push("## Requirements", "");
  if (spec.requirements.length === 0) out.push("_None recorded._", "");
  for (const p of ["must", "should", "could"] as const) {
    const list = spec.requirements.filter((r) => r.priority === p);
    if (list.length === 0) continue;
    out.push(`### ${p[0]!.toUpperCase()}${p.slice(1)}`, "");
    for (const r of list) {
      out.push(
        `- **${mdInline(r.id)}** (${r.category.replace(/_/g, " ")}, ${r.kind.replace(/_/g, " ")}, ${r.origin}, ${r.confidence} confidence): ${mdInline(r.description)}`,
      );
      if (r.sourceText) out.push(`  - Source: "${mdInline(r.sourceText)}"`);
      if (r.dependsOn.length) out.push(`  - Depends on: ${r.dependsOn.map(mdInline).join(", ")}`);
      for (const q of r.openQuestions) out.push(`  - Open question: ${mdInline(q)}`);
    }
    out.push("");
  }
  if (spec.assumptions.length) {
    out.push("## Assumptions", "");
    for (const a of spec.assumptions)
      out.push(
        `- **${mdInline(a.id)}** [${a.status}]: ${mdInline(a.text)}${a.requirementIds.length ? ` (requirements: ${a.requirementIds.map(mdInline).join(", ")})` : ""}`,
      );
    out.push("");
  }
  if (spec.gaps.length) {
    out.push("## Open questions", "");
    for (const g of spec.gaps)
      out.push(
        `- **${mdInline(g.id)}**: ${mdInline(g.question)} Why it matters: ${mdInline(g.whyItMatters)}${g.defaultAssumptionId ? ` Default: ${mdInline(g.defaultAssumptionId)}.` : ""}`,
      );
    out.push("");
  }
  if (spec.conflicts.length) {
    out.push("## Conflicts", "");
    for (const c of spec.conflicts) out.push(`- ${mdInline(c)}`);
    out.push("");
  }
  return (
    out
      .join("\n")
      .replace(/\n{3,}/g, "\n\n")
      .trimEnd() + "\n"
  );
}
