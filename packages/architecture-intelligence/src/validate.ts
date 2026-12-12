import type { CanonicalDocument } from "@archflow/canonical-model";
import { cmp } from "./graph-utils.ts";
import { dependencyCycle, excessiveFanIn, excessiveFanOut } from "./rules/dependency.ts";
import { AWS_RULES } from "./rules/aws.ts";
import { infrastructureInconsistency } from "./rules/infrastructure.ts";
import { singlePointOfFailure } from "./rules/resilience.ts";
import {
  inlineSecret,
  privilegedWorkload,
  publicExposure,
  unauthenticatedApi,
  unencryptedStore,
} from "./rules/security.ts";
import {
  danglingEdge,
  duplicateIdentity,
  orphanComponent,
  selfOrInvalid,
} from "./rules/structure.ts";
import type { Finding, RuleContext, Severity, ValidationReport, ValidationRule } from "./types.ts";
import { understandArchitecture } from "./understand.ts";

export const VALIDATION_DISCLAIMER =
  "Design review aid: findings come from what the diagram and its source state. This is not a complete security audit.";

/**
 * The built-in rule set. Extensible: pass `rules` to `validateArchitecture` (e.g.
 * `[...VALIDATION_RULES, myRule]`) to add rules; ids must be unique and stable.
 */
export const VALIDATION_RULES: readonly ValidationRule[] = [
  danglingEdge,
  orphanComponent,
  selfOrInvalid,
  duplicateIdentity,
  dependencyCycle,
  excessiveFanIn,
  excessiveFanOut,
  singlePointOfFailure,
  infrastructureInconsistency,
  publicExposure,
  unauthenticatedApi,
  privilegedWorkload,
  inlineSecret,
  unencryptedStore,
  ...AWS_RULES,
];

export interface ValidateOptions {
  rules?: readonly ValidationRule[];
  /** Rule ids to skip. */
  disabled?: readonly string[];
}

const SEVERITY_ORDER: Record<Severity, number> = { error: 0, warning: 1, info: 2 };

/**
 * Runs every enabled rule over the document and returns findings sorted by severity, rule id
 * and finding id. Never mutates the document.
 */
export function validateArchitecture(
  doc: CanonicalDocument,
  options: ValidateOptions = {},
): ValidationReport {
  const disabled = new Set(options.disabled ?? []);
  const rules = (options.rules ?? VALIDATION_RULES).filter((r) => !disabled.has(r.id));
  const ctx: RuleContext = { doc, insight: understandArchitecture(doc) };
  const findings: Finding[] = [];
  const used = new Set<string>();
  for (const rule of rules) {
    for (const raw of rule.run(ctx)) {
      const affected = [...new Set([...raw.nodeIds, ...raw.edgeIds])].sort(cmp);
      let id = `${rule.id}:${affected.join(",")}`;
      for (let k = 2; used.has(id); k++) id = `${rule.id}:${affected.join(",")}#${k}`;
      used.add(id);
      findings.push({
        id,
        ruleId: rule.id,
        category: rule.category,
        severity: raw.severity,
        title: raw.title,
        nodeIds: [...raw.nodeIds].sort(cmp),
        edgeIds: [...raw.edgeIds].sort(cmp),
        evidence: raw.evidence,
        explanation: raw.explanation,
        remediation: raw.remediation,
        confidence: raw.confidence,
        nature: raw.nature ?? rule.nature ?? "check",
      });
    }
  }
  findings.sort(
    (a, b) =>
      SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity] ||
      cmp(a.ruleId, b.ruleId) ||
      cmp(a.id, b.id),
  );
  const counts: Record<Severity, number> = { error: 0, warning: 0, info: 0 };
  for (const f of findings) counts[f.severity]++;
  return { findings, rulesRun: rules.map((r) => r.id), counts, disclaimer: VALIDATION_DISCLAIMER };
}

/** Findings in the shape of the Diagnostics pane's issues. */
export function findingsToIssues(findings: readonly Finding[]): {
  level: "error" | "warning" | "info";
  code: string;
  message: string;
  source?: string;
}[] {
  return findings.map((f) => {
    const issue: { level: Severity; code: string; message: string; source?: string } = {
      level: f.severity,
      code: `arch.${f.ruleId}`,
      message: `${f.title}: ${f.explanation}`,
    };
    if (f.nodeIds[0] !== undefined) issue.source = f.nodeIds[0];
    return issue;
  });
}
