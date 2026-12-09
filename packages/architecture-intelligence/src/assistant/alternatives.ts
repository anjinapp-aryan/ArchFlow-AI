import {
  AlternativeSetSchema,
  TRADEOFF_CRITERIA,
  type AlternativeSet,
  type ArchitectureProposal,
  type RequirementsSpec,
} from "./contracts.ts";
import { sanitizeProposal } from "./generate.ts";
import { cleanAssistantText, uniqueById } from "./requirements.ts";

/** Cleaning of an alternatives set from a model and the qualitative trade-off matrix. */

export function sanitizeAlternatives(
  set: AlternativeSet,
  spec?: RequirementsSpec,
): { ok: true; set: AlternativeSet; issues: string[] } | { ok: false; errors: string[] } {
  const parsed = AlternativeSetSchema.safeParse(set);
  if (!parsed.success)
    return {
      ok: false,
      errors: parsed.error.issues
        .slice(0, 10)
        .map((i) => `${i.path.map(String).join("/") || "alternatives"}: ${i.message}`),
    };
  const issues: string[] = [];
  const alternatives: ArchitectureProposal[] = [];
  for (const alt of uniqueById(parsed.data.alternatives, "alternative", issues)) {
    const r = sanitizeProposal(alt, spec);
    if (!r.ok) {
      issues.push(`alternative ${alt.id} rejected: ${r.errors.join("; ")}`);
      continue;
    }
    for (const i of r.issues) issues.push(`${alt.id}: ${i}`);
    if (alternatives.some((a) => a.style === r.proposal.style))
      issues.push(`alternative ${alt.id} uses the same style as an earlier alternative`);
    alternatives.push(r.proposal);
  }
  const rec = parsed.data.recommendation;
  if (alternatives.length === 0)
    return { ok: false, errors: ["no valid alternative", ...issues.slice(0, 8)] };
  if (!alternatives.some((a) => a.id === rec.alternativeId))
    return {
      ok: false,
      errors: [`the recommendation names "${rec.alternativeId}", which is not a valid alternative`],
    };
  const list = (xs: string[]): string[] =>
    xs.map((x) => cleanAssistantText(x)).filter((x) => x !== "");
  return {
    ok: true,
    issues,
    set: {
      schema: parsed.data.schema,
      alternatives,
      recommendation: {
        alternativeId: rec.alternativeId,
        why: cleanAssistantText(rec.why),
        sacrifices: cleanAssistantText(rec.sacrifices),
        keyAssumptions: list(rec.keyAssumptions),
        betterAlternativeWhen: list(rec.betterAlternativeWhen),
      },
    },
  };
}

export type TradeoffRating = "low" | "medium" | "high" | "unrated";

/**
 * Side-by-side qualitative ratings. Only criteria that at least one alternative rated appear;
 * a missing rating is `unrated` (never filled in). Rows keep the order of the set.
 */
export function tradeoffMatrix(set: AlternativeSet): {
  criteria: string[];
  rows: {
    alternativeId: string;
    name: string;
    cells: Record<string, { rating: TradeoffRating; note: string }>;
  }[];
} {
  const criteria = TRADEOFF_CRITERIA.filter((c) =>
    set.alternatives.some((a) => a.tradeoffs[c] !== undefined),
  );
  return {
    criteria: [...criteria],
    rows: set.alternatives.map((a) => ({
      alternativeId: a.id,
      name: a.name,
      cells: Object.fromEntries(
        criteria.map((c) => {
          const r = a.tradeoffs[c];
          return [
            c,
            r ? { rating: r.rating, note: r.note } : { rating: "unrated" as const, note: "" },
          ];
        }),
      ),
    })),
  };
}
