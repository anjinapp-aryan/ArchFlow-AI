import type { CanonicalDocument } from "@archflow/canonical-model";
import type { Finding, FindingCategory } from "../types.ts";
import { validateArchitecture } from "../validate.ts";
import {
  ASSISTANT_LIMITS,
  type AiObservation,
  type AiReview,
  type Recommendation,
} from "./contracts.ts";

/** Review category a deterministic rule category is shown under. */
const RULE_CATEGORY: Record<FindingCategory, string> = {
  reference: "structure",
  structure: "structure",
  dependency: "scalability",
  coupling: "scalability",
  resilience: "reliability",
  security: "security",
  infrastructure: "operations",
};

/** Rule categories an AI observation category is considered to overlap with (for de-duplication). */
const AI_OVERLAP: Record<AiObservation["category"], readonly FindingCategory[]> = {
  structure: ["reference", "structure"],
  scalability: ["coupling", "dependency", "resilience"],
  reliability: ["resilience", "dependency"],
  performance: ["coupling", "dependency"],
  security: ["security"],
  operations: ["infrastructure", "resilience"],
  data: ["structure", "security", "infrastructure"],
};

const SEVERITY = { error: 0, warning: 1, info: 2 } as const;
const CONFIDENCE = { high: 0, medium: 1, low: 2 } as const;

function fromFinding(f: Finding): Recommendation {
  return {
    id: `rule:${f.id}`,
    origin: "deterministic_rule",
    ruleFindingId: f.id,
    severity: f.severity,
    category: RULE_CATEGORY[f.category],
    title: f.title,
    componentIds: [...f.nodeIds],
    relationshipIds: [...f.edgeIds],
    evidence: f.evidence.map((e) => e.text),
    explanation: f.explanation,
    suggestedChange: f.remediation,
    confidence: f.confidence,
    requirementIds: [],
  };
}

function fromObservation(o: AiObservation): Recommendation {
  return {
    id: `ai:${o.id}`,
    origin: o.basis === "inferred" ? "ai_inferred" : "ai_observation",
    severity: o.severity,
    category: o.category,
    title: o.title,
    componentIds: [...o.componentIds],
    relationshipIds: [...o.relationshipIds],
    evidence: [...o.evidence],
    explanation: o.explanation,
    expectedBenefit: o.expectedBenefit,
    drawbacks: o.drawbacks,
    suggestedChange: o.suggestedChange,
    confidence: o.confidence,
    requirementIds: [...o.requirementIds],
  };
}

/**
 * One prioritised review list: the deterministic Phase 4 rules (`validateArchitecture`, not
 * re-implemented here) merged with the AI's observations. AI observations that cite an id the
 * document does not have are dropped, and so are those that restate a rule finding (shared
 * component or relationship in an overlapping category). AI items that go beyond the diagram are
 * labelled `ai_inferred`. Sorted by severity, then confidence, then rules before AI; capped.
 */
export function buildReviewList(doc: CanonicalDocument, ai?: AiReview): Recommendation[] {
  const findings = validateArchitecture(doc).findings;
  const rules = findings.map(fromFinding);
  const out: Recommendation[] = [...rules];

  if (ai) {
    const nodeIds = new Set(doc.diagram.nodes.map((n) => n.id));
    const edgeIds = new Set(doc.diagram.edges.map((e) => e.id));
    const seen = new Set<string>();
    for (const o of ai.observations) {
      if (seen.has(o.id)) continue;
      if (!o.componentIds.every((i) => nodeIds.has(i))) continue;
      if (!o.relationshipIds.every((i) => edgeIds.has(i))) continue;
      const overlapping = AI_OVERLAP[o.category];
      const duplicate = findings.some(
        (f) =>
          overlapping.includes(f.category) &&
          (f.nodeIds.some((i) => o.componentIds.includes(i)) ||
            f.edgeIds.some((i) => o.relationshipIds.includes(i))),
      );
      if (duplicate) continue;
      seen.add(o.id);
      out.push(fromObservation(o));
    }
  }

  const ORIGIN = { deterministic_rule: 0, ai_observation: 1, ai_inferred: 2 } as const;
  return out
    .map((r, i) => ({ r, i }))
    .sort(
      (a, b) =>
        SEVERITY[a.r.severity] - SEVERITY[b.r.severity] ||
        CONFIDENCE[a.r.confidence] - CONFIDENCE[b.r.confidence] ||
        ORIGIN[a.r.origin] - ORIGIN[b.r.origin] ||
        a.i - b.i,
    )
    .map((x) => x.r)
    .slice(0, ASSISTANT_LIMITS.maxRecommendations);
}
