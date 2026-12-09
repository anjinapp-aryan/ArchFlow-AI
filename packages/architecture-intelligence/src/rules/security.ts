import type { CanonicalNode } from "@archflow/canonical-model";
import { attr, attrIs, cmp, nameOf, nodeEvidence } from "../graph-utils.ts";
import type { Confidence, Evidence, Severity, ValidationRule } from "../types.ts";
import { facts, STORE_ROLES, type RuleFinding, type Facts } from "./common.ts";

/**
 * Security rules read only the standard `provenance.attrs` keys written by the infrastructure
 * importers (`public`, `tls`, `auth`, `privileged`, `secrets_inline`, `encrypted`). An absent
 * attribute means "not stated" and never produces a finding: hand-drawn diagrams get none.
 */

function perNode(
  ctx: Parameters<ValidationRule["run"]>[0],
  check: (n: CanonicalNode, f: Facts) => Omit<RuleFinding, "nodeIds" | "edgeIds"> | undefined,
): RuleFinding[] {
  const f = facts(ctx);
  const out: RuleFinding[] = [];
  for (const n of [...f.node.values()].sort((a, b) => cmp(a.id, b.id))) {
    const r = check(n, f);
    if (r) out.push({ ...r, nodeIds: [n.id], edgeIds: [] });
  }
  return out;
}

export const publicExposure: ValidationRule = {
  id: "security.public_exposure",
  category: "security",
  severity: "error",
  title: "Publicly exposed component",
  description:
    'Reports components the source marks public="true" when they are a data store, cache, queue or storage (error), an internal service that is also reached through a gateway or load balancer (warning), or when the source also states tls="false" (warning). Public entry points with TLS unstated are not reported.',
  run(ctx) {
    return perNode(ctx, (n, f) => {
      if (!attrIs(n, "public", "true")) return undefined;
      const role = f.comp.get(n.id)!.role;
      const name = nameOf(n, n.id);
      const evidence: Evidence[] = [nodeEvidence(n, `${name} is marked public=true`)];
      const reasons: string[] = [];
      let severity: Severity = "warning";
      if (STORE_ROLES.has(role)) {
        severity = "error";
        reasons.push(
          `it is a ${role.replace("_", " ")} and should only be reachable from the services that use it`,
        );
      } else if (role === "compute") {
        const fronts = (f.deps.in.get(n.id) ?? []).filter((p) =>
          ["gateway", "load_balancer"].includes(f.comp.get(p)!.role),
        );
        if (fronts.length > 0) {
          reasons.push(
            `it is already reached through ${fronts.map((p) => nameOf(f.node.get(p), p)).join(", ")}, so direct public access bypasses that front door`,
          );
          evidence.push(nodeEvidence(n, `${name} is behind ${fronts.join(", ")}`));
        }
      }
      if (attrIs(n, "tls", "false")) {
        reasons.push("traffic to it is not encrypted (tls=false)");
        evidence.push(nodeEvidence(n, `${name} declares tls=false`));
      }
      if (reasons.length === 0) return undefined;
      return {
        severity,
        title: "Publicly exposed component",
        evidence,
        explanation: `${name} is reachable from outside: ${reasons.join("; ")}.`,
        remediation: STORE_ROLES.has(role)
          ? "Make it private (no public IP / publicly_accessible = false, internal Service) and allow access only from the services that need it."
          : "Expose it only through the gateway or load balancer, and terminate TLS for every public endpoint.",
        confidence: "high",
      };
    });
  },
};

export const unauthenticatedApi: ValidationRule = {
  id: "security.unauthenticated_api",
  category: "security",
  severity: "warning",
  title: "API without authentication",
  description:
    'Reports components whose source states auth="none" (OpenAPI operations with no security requirement). Silent when authentication is unstated.',
  run(ctx) {
    return perNode(ctx, (n) => {
      if (!attrIs(n, "auth", "none")) return undefined;
      const isPublic = attrIs(n, "public", "true");
      const confidence: Confidence = "high";
      return {
        severity: isPublic ? "warning" : "info",
        title: this.title,
        evidence: [
          nodeEvidence(n, `${nameOf(n, n.id)} declares no security requirement (auth=none)`),
          ...(isPublic ? [nodeEvidence(n, `${nameOf(n, n.id)} is marked public=true`)] : []),
        ],
        explanation: `${nameOf(n, n.id)} accepts requests without authentication${isPublic ? " and is publicly reachable" : ""}.`,
        remediation:
          "Declare a security scheme (OAuth2, API key, mTLS) for its operations, or document why they are intentionally open.",
        confidence,
      };
    });
  },
};

export const privilegedWorkload: ValidationRule = {
  id: "security.privileged_workload",
  category: "security",
  severity: "warning",
  title: "Privileged workload",
  description:
    'Reports components whose source states privileged="true" (privileged container, hostNetwork or hostPath mount).',
  run(ctx) {
    return perNode(ctx, (n) =>
      attrIs(n, "privileged", "true")
        ? {
            severity: "warning",
            title: this.title,
            evidence: [nodeEvidence(n, `${nameOf(n, n.id)} runs privileged (privileged=true)`)],
            explanation: `${nameOf(n, n.id)} runs with host-level privileges; a compromise of it is a compromise of the host.`,
            remediation:
              "Drop privileged mode, hostNetwork and hostPath; grant only the specific capabilities it needs.",
            confidence: "high",
          }
        : undefined,
    );
  },
};

export const inlineSecret: ValidationRule = {
  id: "security.inline_secret",
  category: "security",
  severity: "error",
  title: "Secret written in the source",
  description:
    'Reports components whose source contains a literal secret value (secrets_inline="true"). The value itself was redacted by the importer and is never shown.',
  run(ctx) {
    return perNode(ctx, (n) =>
      attrIs(n, "secrets_inline", "true")
        ? {
            severity: "error",
            title: this.title,
            evidence: [
              nodeEvidence(
                n,
                `${nameOf(n, n.id)} has a literal secret in its configuration (value redacted)`,
              ),
            ],
            explanation: `The source of ${nameOf(n, n.id)} contains a password, token or key in plain text; anyone with access to the repository can read it.`,
            remediation:
              "Move the value to a secret store (Kubernetes Secret, Vault, AWS Secrets Manager, Compose secrets) and rotate it.",
            confidence: "high",
          }
        : undefined,
    );
  },
};

export const unencryptedStore: ValidationRule = {
  id: "security.unencrypted_store",
  category: "security",
  severity: "warning",
  title: "Unencrypted data store",
  description:
    'Reports data stores, caches, queues and storage whose source states encrypted="false". Silent when encryption is unstated.',
  run(ctx) {
    return perNode(ctx, (n, f) => {
      if (!attrIs(n, "encrypted", "false") || !STORE_ROLES.has(f.comp.get(n.id)!.role))
        return undefined;
      const engine = attr(n, "engine");
      return {
        severity: "warning",
        title: this.title,
        evidence: [
          nodeEvidence(
            n,
            `${nameOf(n, n.id)} declares encrypted=false${engine ? ` (${engine})` : ""}`,
          ),
        ],
        explanation: `${nameOf(n, n.id)} stores data without encryption at rest.`,
        remediation:
          "Enable encryption at rest (e.g. storage_encrypted = true, at_rest_encryption_enabled = true, SSE).",
        confidence: "high",
      };
    });
  },
};
