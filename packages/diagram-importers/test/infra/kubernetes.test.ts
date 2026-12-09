import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type { CanonicalDocument } from "@archflow/canonical-model";
import { importKubernetes } from "../../src/infra/kubernetes.ts";

const fixture = (name: string): string =>
  readFileSync(
    fileURLToPath(new URL(`../../../../fixtures/infra/kubernetes/${name}`, import.meta.url)),
    "utf8",
  );

function ok(text: string, fileName = "manifests.yaml") {
  const r = importKubernetes(text, { fileName });
  if (!r.ok) throw new Error(JSON.stringify(r.errors));
  return { doc: r.document, warnings: r.warnings };
}

const byRef = (doc: CanonicalDocument, ref: string) =>
  doc.diagram.nodes.find((n) => n.provenance?.ref === ref);
const edgeRefs = (doc: CanonicalDocument) =>
  doc.diagram.edges.map((e) => {
    const f = doc.diagram.nodes.find((n) => n.id === e.from)!.provenance!.ref;
    const t = doc.diagram.nodes.find((n) => n.id === e.to)!.provenance!.ref;
    return `${f} -> ${t}`;
  });
const codes = (w: { code: string }[]) => w.map((x) => x.code);

describe("Kubernetes importer", () => {
  it("imports a small Deployment + Service + Ingress", () => {
    const { doc } = ok(fixture("small.yaml"), "small.yaml");
    const dep = byRef(doc, "Deployment/shop/web")!;
    expect(dep.kind).toBe("service");
    expect(dep.provenance?.line).toBe(4);
    expect(dep.provenance?.file).toBe("small.yaml");
    expect(dep.provenance?.attrs).toMatchObject({
      replicas: "3",
      ports: "8080",
      image: "ghcr.io/example/web:1.4.2",
      healthcheck: "true",
      privileged: "false",
    });
    expect(dep.provenance?.evidence).toMatch(/^roleBasis:/);
    expect(byRef(doc, "Service/shop/web")!.kind).toBe("balancer");
    const ing = byRef(doc, "Ingress/shop/public")!;
    expect(ing.kind).toBe("gateway");
    expect(ing.provenance?.attrs).toMatchObject({ public: "true", tls: "true" });
    expect(edgeRefs(doc)).toEqual(
      expect.arrayContaining([
        "Service/shop/web -> Deployment/shop/web",
        "Ingress/shop/public -> Service/shop/web",
      ]),
    );
    expect(doc.diagram.groups.map((g) => g.label)).toEqual(["namespace shop"]);
  });

  it("imports the medium fixture: storage, config, hpa, netpol, sa, cronjob, 2 namespaces", () => {
    const { doc, warnings } = ok(fixture("medium.yaml"));
    const edges = edgeRefs(doc);
    expect(doc.diagram.groups.map((g) => g.label).sort()).toEqual([
      "namespace data",
      "namespace shop",
    ]);
    const orders = byRef(doc, "Deployment/shop/orders")!;
    expect(orders.provenance?.attrs).toMatchObject({
      replicas: "2",
      autoscaler: "orders-hpa",
      min_replicas: "2",
      max_replicas: "10",
      service_account: "orders-sa",
      automount_sa: "false",
      network_policy: "default-deny,allow-orders",
      default_deny_ingress: "true",
      healthcheck: "true",
      secrets_inline: "true",
    });
    expect(byRef(doc, "Service/shop/orders")!.provenance?.attrs?.public).toBe("true");
    const payments = byRef(doc, "Deployment/shop/payments")!;
    expect(payments.provenance?.attrs).toMatchObject({ privileged: "true", host_network: "true" });
    const pg = byRef(doc, "StatefulSet/data/postgres")!;
    expect(pg.kind).toBe("db");
    expect(pg.provenance?.evidence).toContain("image postgres");
    const cron = byRef(doc, "CronJob/shop/nightly-report")!;
    expect(cron.provenance?.attrs?.schedule).toBe("0 2 * * *");
    expect(byRef(doc, "ConfigMap/shop/orders-config")!.kind).toBe("document");
    expect(byRef(doc, "ConfigMap/shop/unused-config")).toBeUndefined();
    const secret = byRef(doc, "Secret/shop/orders-db")!;
    expect(secret.kind).toBe("document");
    expect(byRef(doc, "PersistentVolume/pv-backups")!.kind).toBe("db");
    const claim = byRef(doc, "PersistentVolumeClaim/data/pg-backups")!;
    expect(claim.provenance?.attrs).toMatchObject({
      storage: "50Gi",
      encrypted: "true",
      provisioner: "ebs.csi.aws.com",
    });
    expect(edges).toEqual(
      expect.arrayContaining([
        "Deployment/shop/orders -> ConfigMap/shop/orders-config",
        "Deployment/shop/orders -> Secret/shop/orders-db",
        "StatefulSet/data/postgres -> PersistentVolumeClaim/data/pg-backups",
        "StatefulSet/data/postgres -> StatefulSet/data/postgres/volumeClaimTemplates/pgdata",
        "PersistentVolumeClaim/data/pg-backups -> PersistentVolume/pv-backups",
        "Service/data/postgres -> StatefulSet/data/postgres",
        // inferred: env DNS name, ConfigMap host:port, CronJob URL arg
        "Deployment/shop/orders -> Service/data/postgres",
        "Deployment/shop/orders -> Service/shop/payments",
        "CronJob/shop/nightly-report -> Service/shop/orders",
      ]),
    );
    const inferred = doc.diagram.edges.filter((e) => e.provenance?.inferred);
    expect(inferred.length).toBe(3);
    for (const e of inferred) expect(e.stroke).toBe("dashed");
    expect(codes(warnings)).toEqual(
      expect.arrayContaining(["kubernetes.unknown_kind", "kubernetes.unreferenced_config"]),
    );
    expect(warnings.find((w) => w.code === "kubernetes.unknown_kind")!.message).toContain(
      "ServiceMonitor (1)",
    );
  });

  it("never copies secret values", () => {
    const { doc } = ok(fixture("medium.yaml"));
    const json = JSON.stringify(doc);
    expect(json).not.toContain("hunter2");
    expect(json).not.toContain("tok_live_9f8e7d6c5b4a39281706f5e4d3c2b1a0");
    expect(json).not.toContain("info"); // ConfigMap values are not copied
    expect(byRef(doc, "ConfigMap/shop/orders-config")!.provenance?.attrs?.keys).toBe(
      "PAYMENTS_ADDR,LOG_LEVEL",
    );
  });

  it("reads kind: List and multi-document streams alike", () => {
    const list = `apiVersion: v1
kind: List
items:
  - apiVersion: apps/v1
    kind: Deployment
    metadata: { name: api }
    spec:
      template:
        metadata: { labels: { app: api } }
        spec:
          containers: [{ name: api, image: api:1 }]
  - apiVersion: v1
    kind: Service
    metadata: { name: api }
    spec: { selector: { app: api }, ports: [{ port: 80 }] }
`;
    const { doc } = ok(list);
    expect(edgeRefs(doc)).toEqual(["Service/default/api -> Deployment/default/api"]);
    expect(byRef(doc, "Service/default/api")!.provenance?.line).toBe(14);
    const multi = ok(
      `---\n# empty\n---\napiVersion: v1\nkind: Pod\nmetadata: {name: p}\nspec: {containers: [{name: c, image: redis:7}]}\n---\nfoo: bar\n`,
    );
    expect(byRef(multi.doc, "Pod/default/p")!.kind).toBe("cache");
    expect(codes(multi.warnings)).toContain("kubernetes.not_a_resource");
  });

  it("reports missing references", () => {
    const { doc, warnings } = ok(`apiVersion: v1
kind: Service
metadata: { name: lonely }
spec: { selector: { app: nobody } }
---
apiVersion: networking.k8s.io/v1
kind: Ingress
metadata: { name: ing }
spec:
  rules:
    - http:
        paths:
          - path: /
            backend: { service: { name: ghost, port: { number: 80 } } }
`);
    expect(doc.diagram.edges).toHaveLength(0);
    expect(codes(warnings)).toEqual(
      expect.arrayContaining([
        "kubernetes.selector_matches_nothing",
        "kubernetes.dangling_reference",
      ]),
    );
  });

  it("rejects malformed YAML, Helm templates, alias bombs and empty input", () => {
    const bad = importKubernetes("apiVersion: v1\nkind: Pod\nmetadata: [unclosed\n");
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(codes(bad.errors)).toContain("kubernetes.yaml_error");
    const helm = importKubernetes(`apiVersion: apps/v1
kind: Deployment
metadata:
  name: {{ include "chart.fullname" . }}
spec:
  replicas: {{ .Values.replicaCount }}
`);
    expect(helm.ok).toBe(false);
    if (!helm.ok) expect(codes(helm.errors)).toEqual(["kubernetes.template_unsupported"]);
    let bomb = "a: &a [x, x, x, x, x, x, x, x, x, x]\n";
    for (let i = 0; i < 8; i++) {
      const prev = String.fromCharCode(97 + i);
      const next = String.fromCharCode(98 + i);
      bomb += `${next}: &${next} [${Array(10).fill(`*${prev}`).join(", ")}]\n`;
    }
    const b = importKubernetes(
      `apiVersion: v1\nkind: ConfigMap\nmetadata: {name: x}\ndata:\n  ${bomb.replace(/\n/g, "\n  ")}`,
    );
    expect(b.ok).toBe(false);
    const empty = importKubernetes("  ");
    expect(empty.ok).toBe(false);
    const kust = importKubernetes(
      "apiVersion: kustomize.config.k8s.io/v1beta1\nkind: Kustomization\nresources: [a.yaml]\n",
    );
    expect(kust.ok).toBe(false);
    expect([...codes(kust.warnings)]).toContain("kubernetes.template_unsupported");
  });

  it("imports ~300 objects quickly and deterministically", { timeout: 30_000 }, () => {
    const parts: string[] = [];
    for (let i = 0; i < 100; i++) {
      const ns = `team${i % 5}`;
      parts.push(`apiVersion: apps/v1
kind: Deployment
metadata: { name: svc${i}, namespace: ${ns} }
spec:
  replicas: 2
  template:
    metadata: { labels: { app: svc${i} } }
    spec:
      containers:
        - name: app
          image: example/svc${i}:1
          ports: [{ containerPort: 8080 }]
          env:
            - { name: NEXT_URL, value: "http://svc${i + 5}:8080" }
            - { name: CFG, valueFrom: { configMapKeyRef: { name: cfg${i}, key: k } } }`);
      parts.push(`apiVersion: v1
kind: Service
metadata: { name: svc${i}, namespace: ${ns} }
spec: { selector: { app: svc${i} }, ports: [{ port: 8080 }] }`);
      parts.push(`apiVersion: v1
kind: ConfigMap
metadata: { name: cfg${i}, namespace: ${ns} }
data: { k: v }`);
    }
    const text = parts.join("\n---\n");
    const t0 = performance.now();
    const a = ok(text);
    const ms = performance.now() - t0;
    expect(a.doc.diagram.nodes).toHaveLength(300);
    expect(a.doc.diagram.edges.filter((e) => e.provenance?.inferred).length).toBe(95);
    expect(ms).toBeLessThan(4000);
    const b = ok(text);
    expect(JSON.stringify(b.doc)).toBe(JSON.stringify(a.doc));
    expect(JSON.stringify(ok(fixture("medium.yaml")).doc)).toBe(
      JSON.stringify(ok(fixture("medium.yaml")).doc),
    );
  });
});
