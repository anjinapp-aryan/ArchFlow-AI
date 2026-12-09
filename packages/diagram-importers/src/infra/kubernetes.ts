import type { CanonicalNode } from "@archflow/canonical-model";
import { Issues, checkInput, type ImportOptions, type ImportResult } from "../common.ts";
import {
  buildArchitecture,
  safeValue,
  type SpecEdge,
  type SpecGroup,
  type SpecNode,
} from "./graph.ts";
import { asArray, asString, isRecord, parseYamlStream, type YamlDoc } from "./yaml.ts";

/**
 * Kubernetes manifest importer (multi-document YAML and `kind: List`). The manifests are
 * UNTRUSTED data: nothing is applied, fetched or executed, Helm templates and kustomizations are
 * refused rather than rendered, and Secret `data`/`stringData` is never read (only the Secret's
 * name and type). ConfigMap values are never copied: only key names are recorded, and values of
 * ConfigMaps a workload consumes are scanned (not stored) for service names.
 *
 * Mapping (chosen for a readable request path Ingress -> Service -> workload -> data):
 * - Deployment, StatefulSet, DaemonSet, ReplicaSet, Pod, Job, CronJob: one component each. The
 *   kind is a heuristic on the main container image and the name (postgres/mysql/mongo/... ->
 *   db, redis/memcached -> cache, kafka/rabbitmq/nats -> queue, else service); the basis is
 *   recorded in `provenance.evidence` (`roleBasis: ...`).
 * - Service: kept as its own component of kind `balancer` (a Service is an L4 load balancer in
 *   front of the selected pods; keeping it preserves the `Service/<ns>/<name>` identity that
 *   ingress rules and comparison refer to). `ExternalName` Services are `external`. Edges
 *   Service -> workload come from explicit selector/label matching.
 * - Ingress: `gateway`, `public: "true"`, `tls` from `spec.tls`; edges to backend Services.
 * - ConfigMap / Secret: `document` components, drawn only when a workload references them
 *   (envFrom, env valueFrom, volumes, projected volumes).
 * - PersistentVolumeClaim / PersistentVolume and StatefulSet volumeClaimTemplates: `db`
 *   (storage) components; edges workload -> PVC -> PV. StorageClass is not drawn: its
 *   provisioner and stated `encrypted` parameter become attrs of the claims that use it.
 * - HorizontalPodAutoscaler: not drawn; `autoscaler`, `min_replicas`, `max_replicas` attrs on
 *   the target workload.
 * - NetworkPolicy: not drawn and no edges (an allowed source is not a call); `network_policy`
 *   names and `default_deny_ingress` / `default_deny_egress` attrs on the selected workloads.
 * - ServiceAccount: `service_account` (and `automount_sa` when stated) attrs on workloads.
 * - Namespace: boundary; namespaced objects without a namespace belong to `default`.
 *   Cluster-scoped objects (PersistentVolume) have no boundary and ref `<Kind>/<name>`.
 * - Inferred edges workload -> Service from env values / ConfigMap values / command args that
 *   name a Service by DNS name (`orders`, `orders.shop`, `orders.shop.svc.cluster.local`, in a
 *   URL or as `host:port`) or use `$(ORDERS_SERVICE_HOST)`; `provenance.inferred` is true.
 *
 * Provenance ref: `<Kind>/<namespace>/<name>`; line of `metadata.name`.
 */

/** Options of the infrastructure importers: the file name is used for provenance and ids. */
export interface KubernetesOptions extends ImportOptions {
  fileName?: string;
}

const F = "kubernetes" as const;
const MAX_OBJECTS = 5000;
const MAX_SCAN_VALUE = 2000;
const MAX_SCANNED_VALUES = 500;

const WORKLOAD_KINDS = new Set([
  "Deployment",
  "StatefulSet",
  "DaemonSet",
  "ReplicaSet",
  "Pod",
  "Job",
  "CronJob",
]);
/** Kinds that are understood but carry nothing drawable (reported once with a count). */
const NOT_DRAWN_KINDS = new Set([
  "Role",
  "RoleBinding",
  "ClusterRole",
  "ClusterRoleBinding",
  "Endpoints",
  "EndpointSlice",
  "PodDisruptionBudget",
  "LimitRange",
  "ResourceQuota",
  "PriorityClass",
  "CustomResourceDefinition",
  "MutatingWebhookConfiguration",
  "ValidatingWebhookConfiguration",
  "IngressClass",
  "ReplicationController",
  "VerticalPodAutoscaler",
  "APIService",
  "RuntimeClass",
  "CSIDriver",
  "VolumeSnapshotClass",
]);
const CLUSTER_SCOPED = new Set([
  "Namespace",
  "PersistentVolume",
  "StorageClass",
  "ClusterRole",
  "ClusterRoleBinding",
  "CustomResourceDefinition",
  "PriorityClass",
  "IngressClass",
  "MutatingWebhookConfiguration",
  "ValidatingWebhookConfiguration",
  "APIService",
  "RuntimeClass",
  "CSIDriver",
  "VolumeSnapshotClass",
]);

/** Helm/Go template actions. A literal `{{` alone is not enough; an action keyword or `.` must follow. */
const TEMPLATE =
  /\{\{-?\s*(?:\.|\$|include\b|template\b|if\b|else\b|end\b|range\b|with\b|define\b|toYaml\b|tpl\b|required\b|default\b|printf\b|\/\*)/;

const ROLE_PATTERNS: [CanonicalNode["kind"], RegExp][] = [
  [
    "db",
    /(postgres|postgis|mysql|mariadb|mongo|cockroach|cassandra|scylla|couchdb|couchbase|neo4j|elasticsearch|opensearch|clickhouse|influxdb|timescale|mssql|oracle|yugabyte|tidb|percona|minio)/i,
  ],
  ["cache", /(redis|memcache|valkey|keydb|hazelcast|dragonfly|varnish)/i],
  ["queue", /(kafka|rabbitmq|\bnats\b|^nats|activemq|pulsar|redpanda|\bnsq|emqx|mosquitto)/i],
];

interface Obj {
  kind: string;
  name: string;
  /** undefined for cluster-scoped kinds */
  ns: string | undefined;
  raw: Record<string, unknown>;
  doc: YamlDoc;
  /** Path of the object inside its YAML document (`[]`, or `["items", i]` inside a List). */
  path: (string | number)[];
}

interface Workload {
  obj: Obj;
  key: string;
  labels: Record<string, string>;
  pod: Record<string, unknown>;
  attrs: Map<string, string>;
  roleKind: CanonicalNode["kind"];
  roleBasis: string;
}

const refOf = (kind: string, ns: string | undefined, name: string): string =>
  ns === undefined ? `${kind}/${name}` : `${kind}/${ns}/${name}`;

const rec = (v: unknown): Record<string, unknown> => (isRecord(v) ? v : {});

function stringMap(v: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (!isRecord(v)) return out;
  for (const [k, x] of Object.entries(v)) {
    const s = asString(x);
    if (s !== undefined) out[k] = s;
  }
  return out;
}

/** Label selector (`matchLabels` + `matchExpressions`, or a plain Service selector map). */
function selects(selector: unknown, labels: Record<string, string>, plain: boolean): boolean {
  if (!isRecord(selector)) return false;
  const matchLabels = plain ? stringMap(selector) : stringMap(selector.matchLabels);
  for (const [k, v] of Object.entries(matchLabels)) if (labels[k] !== v) return false;
  if (plain) return true;
  for (const e of asArray(selector.matchExpressions)) {
    if (!isRecord(e)) return false;
    const key = asString(e.key) ?? "";
    const op = asString(e.operator) ?? "";
    const values = asArray(e.values).map(asString);
    const has = Object.prototype.hasOwnProperty.call(labels, key);
    if (op === "In" && !(has && values.includes(labels[key]))) return false;
    if (op === "NotIn" && has && values.includes(labels[key])) return false;
    if (op === "Exists" && !has) return false;
    if (op === "DoesNotExist" && has) return false;
    if (!["In", "NotIn", "Exists", "DoesNotExist"].includes(op)) return false;
  }
  return true;
}

function podTemplatePath(kind: string): (string | number)[] {
  switch (kind) {
    case "Pod":
      return [];
    case "CronJob":
      return ["spec", "jobTemplate", "spec", "template"];
    default:
      return ["spec", "template"];
  }
}

function getIn(v: unknown, path: readonly (string | number)[]): unknown {
  let cur = v;
  for (const p of path) {
    if (typeof p === "number") cur = Array.isArray(cur) ? cur[p] : undefined;
    else cur = isRecord(cur) ? cur[p] : undefined;
  }
  return cur;
}

const containersOf = (pod: Record<string, unknown>): Record<string, unknown>[] =>
  [...asArray(pod.initContainers), ...asArray(pod.containers)].filter(isRecord).slice(0, 50);

/** Image without registry and tag: `docker.io/library/postgres:15` -> `postgres`. */
function imageBase(image: string): string {
  const last = image.split("/").pop() ?? image;
  return last.split("@")[0]!.split(":")[0]!;
}

function roleOf(
  name: string,
  mainImage: string | undefined,
): { kind: CanonicalNode["kind"]; basis: string } {
  if (mainImage !== undefined) {
    const base = imageBase(mainImage);
    for (const [kind, re] of ROLE_PATTERNS)
      if (re.test(base)) return { kind, basis: `roleBasis: image ${base} -> ${kind}` };
  }
  for (const [kind, re] of ROLE_PATTERNS)
    if (re.test(name)) return { kind, basis: `roleBasis: name ${name} -> ${kind}` };
  return {
    kind: "service",
    basis: "roleBasis: default service (no database/cache/queue image or name)",
  };
}

const looksLikeVarRef = (v: string): boolean => /^\$\([A-Za-z_][A-Za-z0-9_]*\)$/.test(v);

/** Host-like tokens in a value: in a URL, after `@`, or as `host:port`, or the whole value. */
const HOST_IN_VALUE =
  /(?:^|:\/\/|@|[\s,;=])([a-z0-9](?:[-a-z0-9]*[a-z0-9])?(?:\.[a-z0-9](?:[-a-z0-9]*[a-z0-9])?)*)(?::(\d{1,5}))?(?=$|[/\s,;?#])/g;
const SERVICE_ENV_REF = /\b([A-Z][A-Z0-9_]*)_SERVICE_(?:HOST|PORT)\b/g;

export function importKubernetes(text: string, options: KubernetesOptions = {}): ImportResult {
  const issues = new Issues();
  if (!checkInput(text, issues, F))
    return { ok: false, errors: issues.errors, warnings: issues.warnings };
  if (TEMPLATE.test(text)) {
    issues.error(
      `${F}.template_unsupported`,
      "the input contains Helm/Go template actions ({{ ... }}); templates are not rendered. Import the output of `helm template` instead",
    );
    return { ok: false, errors: issues.errors, warnings: issues.warnings };
  }
  const docs = parseYamlStream(text, issues, F);
  if (issues.errors.length > 0)
    return { ok: false, errors: issues.errors, warnings: issues.warnings };

  const file = options.fileName;
  const prov = (kind: string, ref: string, line: number | undefined) => ({
    format: F,
    ref,
    type: kind,
    ...(file !== undefined ? { file } : {}),
    ...(line !== undefined ? { line } : {}),
  });

  // ---------------------------------------------------------------- collect objects
  const objects: Obj[] = [];
  const notDrawn = new Map<string, number>();
  const unknown = new Map<string, number>();
  let missingMeta = 0;
  let tooMany = false;
  const take = (raw: unknown, doc: YamlDoc, path: (string | number)[], depth: number): void => {
    if (raw === null || raw === undefined) return;
    if (objects.length >= MAX_OBJECTS) {
      tooMany = true;
      return;
    }
    const where = `line ${doc.lineAt(path) ?? doc.line}`;
    if (!isRecord(raw)) {
      issues.warn(`${F}.not_a_resource`, "a YAML document is not a mapping; skipped", where);
      return;
    }
    const kind = asString(raw.kind);
    const apiVersion = asString(raw.apiVersion);
    if (
      kind === "Kustomization" ||
      (kind === undefined &&
        ("resources" in raw || "bases" in raw || "patchesStrategicMerge" in raw))
    ) {
      issues.warn(
        `${F}.template_unsupported`,
        "kustomization files are not built; import the output of `kubectl kustomize` instead",
        where,
      );
      return;
    }
    if (kind === undefined || apiVersion === undefined) {
      missingMeta++;
      if (missingMeta <= 20)
        issues.warn(`${F}.not_a_resource`, "a document has no apiVersion or kind; skipped", where);
      return;
    }
    if ((kind === "List" || kind.endsWith("List")) && Array.isArray(raw.items)) {
      if (depth > 0) return;
      raw.items.forEach((item, i) => take(item, doc, [...path, "items", i], depth + 1));
      return;
    }
    const meta = rec(raw.metadata);
    const name = asString(meta.name);
    if (name === undefined || name.length === 0) {
      issues.warn(
        `${F}.missing_name`,
        `a ${kind.slice(0, 60)} has no metadata.name; skipped`,
        where,
      );
      return;
    }
    const ns = CLUSTER_SCOPED.has(kind) ? undefined : (asString(meta.namespace) ?? "default");
    objects.push({ kind, name, ns, raw, doc, path });
  };
  for (const d of docs) take(d.value, d, [], 0);
  if (tooMany)
    issues.warn(
      `${F}.too_many_objects`,
      `more than ${MAX_OBJECTS} Kubernetes objects; the rest were not imported`,
    );

  const lineOfObj = (o: Obj, sub: (string | number)[] = ["metadata", "name"]) =>
    o.doc.lineAt([...o.path, ...sub]) ?? o.doc.lineAt(o.path) ?? o.doc.line;

  // ---------------------------------------------------------------- index
  const groups: SpecGroup[] = [];
  const groupSeen = new Set<string>();
  const addGroup = (ns: string | undefined): string | undefined => {
    if (ns === undefined) return undefined;
    const key = `ns:${ns}`;
    if (!groupSeen.has(key)) {
      groupSeen.add(key);
      groups.push({ key, label: `namespace ${ns}` });
    }
    return key;
  };

  const workloads: Workload[] = [];
  const services: Obj[] = [];
  const ingresses: Obj[] = [];
  const configMaps = new Map<string, Obj>();
  const secrets = new Map<string, Obj>();
  const pvcs: Obj[] = [];
  const pvs: Obj[] = [];
  const storageClasses = new Map<string, Record<string, unknown>>();
  const hpas: Obj[] = [];
  const netpols: Obj[] = [];
  const serviceAccounts = new Map<string, Record<string, unknown>>();

  for (const o of objects) {
    if (o.kind === "Namespace") {
      addGroup(o.name);
      continue;
    }
    if (WORKLOAD_KINDS.has(o.kind)) {
      const tplPath = podTemplatePath(o.kind);
      const tpl = rec(getIn(o.raw, tplPath));
      const pod = rec(o.kind === "Pod" ? o.raw.spec : tpl.spec);
      const labels = stringMap(rec(o.kind === "Pod" ? o.raw.metadata : tpl.metadata).labels);
      const main = asArray(pod.containers).find(isRecord);
      const mainImage = main ? asString(main.image) : undefined;
      const role = roleOf(o.name, mainImage);
      workloads.push({
        obj: o,
        key: refOf(o.kind, o.ns, o.name),
        labels,
        pod,
        attrs: new Map(),
        roleKind: role.kind,
        roleBasis: role.basis,
      });
      continue;
    }
    const key = `${o.ns ?? ""}/${o.name}`;
    switch (o.kind) {
      case "Service":
        services.push(o);
        break;
      case "Ingress":
        ingresses.push(o);
        break;
      case "ConfigMap":
        configMaps.set(key, o);
        break;
      case "Secret":
        secrets.set(key, o);
        break;
      case "PersistentVolumeClaim":
        pvcs.push(o);
        break;
      case "PersistentVolume":
        pvs.push(o);
        break;
      case "StorageClass":
        storageClasses.set(o.name, o.raw);
        break;
      case "HorizontalPodAutoscaler":
        hpas.push(o);
        break;
      case "NetworkPolicy":
        netpols.push(o);
        break;
      case "ServiceAccount":
        serviceAccounts.set(key, o.raw);
        break;
      default:
        if (NOT_DRAWN_KINDS.has(o.kind)) notDrawn.set(o.kind, (notDrawn.get(o.kind) ?? 0) + 1);
        else unknown.set(o.kind, (unknown.get(o.kind) ?? 0) + 1);
    }
  }

  const nodes: SpecNode[] = [];
  const edges: SpecEdge[] = [];
  const nodeKeys = new Set<string>();
  const pushNode = (n: SpecNode): void => {
    nodeKeys.add(n.key);
    nodes.push(n);
  };
  const workloadByKey = new Map(workloads.map((w) => [w.key, w]));

  // ---------------------------------------------------------------- services
  /** `${ns}/${name}` -> Service node key */
  const serviceIndex = new Map<string, string>();
  /** Service key -> keys of workloads it selects */
  const serviceTargets = new Map<string, Set<string>>();
  for (const s of services) {
    const key = refOf("Service", s.ns, s.name);
    serviceIndex.set(`${s.ns}/${s.name}`, key);
    const spec = rec(s.raw.spec);
    const type = asString(spec.type) ?? "ClusterIP";
    const annotations = stringMap(rec(s.raw.metadata).annotations);
    const attrs = new Map<string, string>([["service_type", type]]);
    const ports = asArray(spec.ports)
      .filter(isRecord)
      .map((p) => asString(p.port))
      .filter((p): p is string => p !== undefined);
    if (ports.length) attrs.set("ports", ports.join(","));
    const internalLb = Object.entries(annotations).some(
      ([k, v]) =>
        (/load-balancer-internal$/.test(k) && v !== "false") ||
        (/load-balancer-type$/.test(k) && /internal/i.test(v)) ||
        (/load-balancer-scheme$/.test(k) && /internal/i.test(v)),
    );
    if (type === "LoadBalancer") attrs.set("public", internalLb ? "false" : "true");
    else if (type === "NodePort") attrs.set("public", "true");
    else if (type === "ClusterIP") attrs.set("public", "false");
    if (asString(spec.clusterIP) === "None") attrs.set("headless", "true");
    const external = type === "ExternalName" ? asString(spec.externalName) : undefined;
    if (external !== undefined) attrs.set("external_name", safeValue("external_name", external));
    const selector = stringMap(spec.selector);
    const selText = Object.entries(selector)
      .map(([k, v]) => `${k}=${v}`)
      .join(",");
    if (selText) attrs.set("selector", selText);
    pushNode({
      key,
      label: s.name,
      subtitle: `Service ${type}`,
      kind: external !== undefined ? "external" : "balancer",
      group: addGroup(s.ns),
      provenance: { ...prov("Service", key, lineOfObj(s)), attrs: Object.fromEntries(attrs) },
    });
    const targets = new Set<string>();
    serviceTargets.set(key, targets);
    if (Object.keys(selector).length === 0) continue;
    for (const w of workloads) {
      if (w.obj.ns !== s.ns || Object.keys(w.labels).length === 0) continue;
      if (!selects(selector, w.labels, true)) continue;
      targets.add(w.key);
      edges.push({
        from: key,
        to: w.key,
        ...(ports.length ? { label: `:${ports.join(",")}` } : {}),
        provenance: {
          ...prov("Service", `${key}->${w.key}`, lineOfObj(s, ["spec", "selector"])),
          evidence: `selector ${selText}`.slice(0, 200),
        },
      });
    }
    if (targets.size === 0)
      issues.warn(
        `${F}.selector_matches_nothing`,
        `Service ${s.ns}/${s.name} selects no workload in the manifests (${selText})`.slice(0, 300),
        key,
      );
  }

  // ---------------------------------------------------------------- ingresses
  for (const ing of ingresses) {
    const key = refOf("Ingress", ing.ns, ing.name);
    const spec = rec(ing.raw.spec);
    const tls = asArray(spec.tls);
    const hosts = new Set<string>();
    const attrs = new Map<string, string>([
      ["public", "true"],
      ["tls", tls.length > 0 ? "true" : "false"],
    ]);
    const cls =
      asString(spec.ingressClassName) ??
      asString(stringMap(rec(ing.raw.metadata).annotations)["kubernetes.io/ingress.class"]);
    if (cls !== undefined) attrs.set("ingress_class", cls);
    const backends: { svc: string; port?: string; path: (string | number)[]; what: string }[] = [];
    const backendOf = (b: unknown, path: (string | number)[], what: string): void => {
      if (!isRecord(b)) return;
      const svc = rec(b.service);
      const name = asString(svc.name) ?? asString(b.serviceName);
      if (name === undefined) return;
      const port =
        asString(rec(svc.port).number) ?? asString(rec(svc.port).name) ?? asString(b.servicePort);
      backends.push({ svc: name, ...(port !== undefined ? { port } : {}), path, what });
    };
    backendOf(spec.defaultBackend ?? spec.backend, ["spec", "defaultBackend"], "defaultBackend");
    asArray(spec.rules).forEach((r, ri) => {
      if (!isRecord(r)) return;
      const host = asString(r.host);
      if (host !== undefined) hosts.add(host);
      asArray(rec(r.http).paths).forEach((p, pi) => {
        if (!isRecord(p)) return;
        const pathText = asString(p.path) ?? "/";
        backendOf(
          p.backend,
          ["spec", "rules", ri, "http", "paths", pi],
          `rule ${host ?? "*"}${pathText}`,
        );
      });
    });
    if (hosts.size) attrs.set("hosts", [...hosts].join(","));
    pushNode({
      key,
      label: ing.name,
      subtitle: "Ingress",
      kind: "gateway",
      group: addGroup(ing.ns),
      provenance: { ...prov("Ingress", key, lineOfObj(ing)), attrs: Object.fromEntries(attrs) },
    });
    for (const b of backends) {
      const to = refOf("Service", ing.ns, b.svc);
      edges.push({
        from: key,
        to,
        ...(b.port !== undefined ? { label: `:${b.port}` } : {}),
        provenance: {
          ...prov(
            "Ingress",
            `${key}->${to}`,
            ing.doc.lineAt([...ing.path, ...b.path]) ?? lineOfObj(ing),
          ),
          evidence: b.what.slice(0, 200),
        },
      });
    }
  }

  // ---------------------------------------------------------------- workloads: references
  const usedConfig = new Set<string>();
  const usedSecrets = new Set<string>();
  for (const w of workloads) {
    const o = w.obj;
    const ns = o.ns!;
    const spec = rec(o.raw.spec);
    const pod = w.pod;
    const tplPath = podTemplatePath(o.kind);
    const podLine = (sub: (string | number)[]) =>
      o.doc.lineAt([...o.path, ...tplPath, "spec", ...sub]) ?? lineOfObj(o);
    /** Values (scanned for service names, never stored) the workload's containers see. */
    const scan: { label: string; value: string }[] = [];
    const ref = (
      kind: "ConfigMap" | "Secret" | "PersistentVolumeClaim",
      name: string,
      label: string,
      evidence: string,
      line: number,
    ) => {
      const to = refOf(kind, ns, name);
      if (kind === "ConfigMap") usedConfig.add(`${ns}/${name}`);
      if (kind === "Secret") usedSecrets.add(`${ns}/${name}`);
      edges.push({
        from: w.key,
        to,
        label,
        provenance: { ...prov(o.kind, `${w.key}->${to}`, line), evidence: evidence.slice(0, 200) },
      });
    };
    const scanConfigMap = (name: string, onlyKey?: string) => {
      const cm = configMaps.get(`${ns}/${name}`);
      if (!cm) return;
      for (const [k, v] of Object.entries(stringMap(cm.raw.data)))
        if (onlyKey === undefined || k === onlyKey)
          scan.push({ label: `ConfigMap ${name} key ${k}`, value: v });
    };

    const images: string[] = [];
    const ports: string[] = [];
    let privileged = false;
    let probes = false;
    let secretsInline = false;
    const containers = containersOf(pod);
    const initCount = asArray(pod.initContainers).filter(isRecord).length;
    containers.forEach((c, ci) => {
      const cPath: (string | number)[] =
        ci < initCount ? ["initContainers", ci] : ["containers", ci - initCount];
      const image = asString(c.image);
      if (image !== undefined && ci >= initCount) images.push(image);
      for (const p of asArray(c.ports)) {
        const port = isRecord(p) ? asString(p.containerPort) : undefined;
        if (port !== undefined && !ports.includes(port)) ports.push(port);
      }
      const sc = rec(c.securityContext);
      if (sc.privileged === true) privileged = true;
      if (sc.allowPrivilegeEscalation === true) w.attrs.set("allow_privilege_escalation", "true");
      if (ci >= initCount && (isRecord(c.readinessProbe) || isRecord(c.livenessProbe)))
        probes = true;
      asArray(c.envFrom).forEach((e, ei) => {
        if (!isRecord(e)) return;
        const line = podLine([...cPath, "envFrom", ei]);
        const cm = asString(rec(e.configMapRef).name);
        if (cm !== undefined) {
          ref("ConfigMap", cm, "config", `envFrom configMapRef ${cm}`, line);
          scanConfigMap(cm);
        }
        const sec = asString(rec(e.secretRef).name);
        if (sec !== undefined) ref("Secret", sec, "secret", `envFrom secretRef ${sec}`, line);
      });
      asArray(c.env).forEach((e, ei) => {
        if (!isRecord(e)) return;
        const name = asString(e.name) ?? "";
        const line = podLine([...cPath, "env", ei]);
        const value = asString(e.value);
        if (value !== undefined && value.length > 0) {
          if (!looksLikeVarRef(value) && safeValue(name, value) === "[redacted]")
            secretsInline = true;
          scan.push({ label: `env ${name}`, value });
        }
        const vf = rec(e.valueFrom);
        const cmk = rec(vf.configMapKeyRef);
        const cmName = asString(cmk.name);
        if (cmName !== undefined) {
          ref("ConfigMap", cmName, "config", `env ${name} configMapKeyRef ${cmName}`, line);
          scanConfigMap(cmName, asString(cmk.key));
        }
        const sk = asString(rec(vf.secretKeyRef).name);
        if (sk !== undefined) ref("Secret", sk, "secret", `env ${name} secretKeyRef ${sk}`, line);
      });
      for (const a of [...asArray(c.command), ...asArray(c.args)]) {
        const s = asString(a);
        if (s !== undefined) scan.push({ label: "command/args", value: s });
      }
    });
    asArray(pod.volumes).forEach((v, vi) => {
      if (!isRecord(v)) return;
      const line = podLine(["volumes", vi]);
      const cm = asString(rec(v.configMap).name);
      if (cm !== undefined) ref("ConfigMap", cm, "config", `volume configMap ${cm}`, line);
      const sec = asString(rec(v.secret).secretName);
      if (sec !== undefined) ref("Secret", sec, "secret", `volume secret ${sec}`, line);
      const claim = asString(rec(v.persistentVolumeClaim).claimName);
      if (claim !== undefined)
        ref(
          "PersistentVolumeClaim",
          claim,
          "volume",
          `volume persistentVolumeClaim ${claim}`,
          line,
        );
      for (const src of asArray(rec(v.projected).sources)) {
        if (!isRecord(src)) continue;
        const pc = asString(rec(src.configMap).name);
        if (pc !== undefined)
          ref("ConfigMap", pc, "config", `projected volume configMap ${pc}`, line);
        const ps = asString(rec(src.secret).name);
        if (ps !== undefined) ref("Secret", ps, "secret", `projected volume secret ${ps}`, line);
      }
      if (isRecord(v.hostPath)) {
        privileged = true;
        w.attrs.set("host_path", "true");
      }
    });
    if (pod.hostNetwork === true) {
      privileged = true;
      w.attrs.set("host_network", "true");
    }
    if (pod.hostPID === true) privileged = true;

    // StatefulSet volumeClaimTemplates
    if (o.kind === "StatefulSet") {
      asArray(spec.volumeClaimTemplates).forEach((t, ti) => {
        if (!isRecord(t)) return;
        const tName = asString(rec(t.metadata).name);
        if (tName === undefined) return;
        const key = `${w.key}/volumeClaimTemplates/${tName}`;
        const tSpec = rec(t.spec);
        const line = o.doc.lineAt([...o.path, "spec", "volumeClaimTemplates", ti]) ?? lineOfObj(o);
        pushNode({
          key,
          label: `${tName}-${o.name}`,
          subtitle: "VolumeClaimTemplate",
          kind: "db",
          group: addGroup(ns),
          provenance: {
            ...prov("VolumeClaimTemplate", key, line),
            attrs: Object.fromEntries(claimAttrs(tSpec, storageClasses)),
          },
        });
        edges.push({
          from: w.key,
          to: key,
          label: "volume",
          provenance: {
            ...prov("StatefulSet", `${w.key}->${key}`, line),
            evidence: `volumeClaimTemplates ${tName}`,
          },
        });
      });
    }

    // standard attrs
    const replicas = asString(spec.replicas);
    if (replicas !== undefined && o.kind !== "Pod") w.attrs.set("replicas", replicas);
    else if (o.kind === "Pod") w.attrs.set("replicas", "1");
    if (ports.length) w.attrs.set("ports", ports.join(","));
    if (images.length) w.attrs.set("image", images.join(","));
    if (privileged) w.attrs.set("privileged", "true");
    else if (containers.length) w.attrs.set("privileged", "false");
    if (containers.length && o.kind !== "Job" && o.kind !== "CronJob")
      w.attrs.set("healthcheck", probes ? "true" : "false");
    if (secretsInline) w.attrs.set("secrets_inline", "true");
    if (o.kind === "CronJob") {
      const sched = asString(spec.schedule);
      if (sched !== undefined) w.attrs.set("schedule", sched);
    }
    const sa = asString(pod.serviceAccountName) ?? asString(pod.serviceAccount);
    if (sa !== undefined) w.attrs.set("service_account", sa);
    const saObj = serviceAccounts.get(`${ns}/${sa ?? "default"}`);
    const automount =
      typeof pod.automountServiceAccountToken === "boolean"
        ? pod.automountServiceAccountToken
        : saObj && typeof saObj.automountServiceAccountToken === "boolean"
          ? saObj.automountServiceAccountToken
          : undefined;
    if (automount !== undefined) w.attrs.set("automount_sa", String(automount));
    const psc = rec(pod.securityContext);
    if (typeof psc.runAsNonRoot === "boolean")
      w.attrs.set("run_as_non_root", String(psc.runAsNonRoot));

    // inferred workload -> Service edges
    const own = new Set<string>();
    for (const [svcKey, targets] of serviceTargets) if (targets.has(w.key)) own.add(svcKey);
    const inferred = new Map<string, string>();
    for (const { label, value } of scan.slice(0, MAX_SCANNED_VALUES)) {
      const v = value.slice(0, MAX_SCAN_VALUE);
      for (const svc of servicesNamedIn(v, ns, serviceIndex))
        if (!own.has(svc) && !inferred.has(svc)) inferred.set(svc, label);
    }
    for (const [svc, label] of inferred) {
      const svcName = svc.split("/").pop()!;
      edges.push({
        from: w.key,
        to: svc,
        provenance: {
          ...prov(o.kind, `${w.key}->${svc}`, lineOfObj(o)),
          inferred: true,
          evidence: `${label} names service ${svcName}`.slice(0, 200),
        },
      });
    }
  }

  // ---------------------------------------------------------------- HPA
  for (const h of hpas) {
    const spec = rec(h.raw.spec);
    const target = rec(spec.scaleTargetRef);
    const tKind = asString(target.kind) ?? "";
    const tName = asString(target.name) ?? "";
    const w = workloadByKey.get(refOf(tKind, h.ns, tName));
    if (!w) {
      issues.warn(
        `${F}.dangling_reference`,
        `HorizontalPodAutoscaler ${h.ns}/${h.name} targets ${tKind}/${tName}, which is not in the source`,
        refOf("HorizontalPodAutoscaler", h.ns, h.name),
      );
      continue;
    }
    w.attrs.set("autoscaler", h.name);
    const min = asString(spec.minReplicas);
    const max = asString(spec.maxReplicas);
    if (min !== undefined) w.attrs.set("min_replicas", min);
    if (max !== undefined) w.attrs.set("max_replicas", max);
  }

  // ---------------------------------------------------------------- NetworkPolicy
  for (const np of netpols) {
    const spec = rec(np.raw.spec);
    const types = asArray(spec.policyTypes).map(asString);
    const hasIngress = types.length === 0 || types.includes("Ingress");
    const hasEgress = types.includes("Egress") || (types.length === 0 && "egress" in spec);
    const denyIn = hasIngress && asArray(spec.ingress).length === 0;
    const denyOut = hasEgress && asArray(spec.egress).length === 0;
    const sel = spec.podSelector;
    const all = !isRecord(sel) || Object.keys(sel).length === 0;
    let matched = 0;
    for (const w of workloads) {
      if (w.obj.ns !== np.ns) continue;
      if (!all && !selects(sel, w.labels, false)) continue;
      matched++;
      const prev = w.attrs.get("network_policy");
      w.attrs.set("network_policy", prev ? `${prev},${np.name}` : np.name);
      if (denyIn) w.attrs.set("default_deny_ingress", "true");
      if (denyOut) w.attrs.set("default_deny_egress", "true");
    }
    if (matched === 0 && !all)
      issues.warn(
        `${F}.selector_matches_nothing`,
        `NetworkPolicy ${np.ns}/${np.name} selects no workload in the manifests`,
        refOf("NetworkPolicy", np.ns, np.name),
      );
  }

  // ---------------------------------------------------------------- workload nodes
  for (const w of workloads) {
    const o = w.obj;
    pushNode({
      key: w.key,
      label: o.name,
      subtitle: o.kind,
      kind: w.roleKind,
      group: addGroup(o.ns),
      provenance: {
        ...prov(o.kind, w.key, lineOfObj(o)),
        evidence: w.roleBasis,
        attrs: Object.fromEntries(w.attrs),
      },
    });
  }

  // ---------------------------------------------------------------- ConfigMaps / Secrets (referenced only)
  let skippedConfig = 0;
  for (const [k, cm] of configMaps) {
    if (!usedConfig.has(k)) {
      skippedConfig++;
      continue;
    }
    const key = refOf("ConfigMap", cm.ns, cm.name);
    const data = { ...stringMap(cm.raw.data), ...stringMap(cm.raw.binaryData) };
    const keys = Object.keys(data);
    const attrs = new Map<string, string>();
    if (keys.length) attrs.set("keys", keys.join(","));
    if (
      Object.entries(data).some(([dk, dv]) => dv.length > 0 && safeValue(dk, dv) === "[redacted]")
    )
      attrs.set("secrets_inline", "true");
    pushNode({
      key,
      label: cm.name,
      subtitle: "ConfigMap",
      kind: "document",
      group: addGroup(cm.ns),
      provenance: { ...prov("ConfigMap", key, lineOfObj(cm)), attrs: Object.fromEntries(attrs) },
    });
  }
  for (const [k, s] of secrets) {
    if (!usedSecrets.has(k)) {
      skippedConfig++;
      continue;
    }
    const key = refOf("Secret", s.ns, s.name);
    // Only the name and type: `data` / `stringData` are never read.
    const type = asString(s.raw.type);
    pushNode({
      key,
      label: s.name,
      subtitle: "Secret",
      kind: "document",
      group: addGroup(s.ns),
      provenance: {
        ...prov("Secret", key, lineOfObj(s)),
        ...(type !== undefined ? { attrs: { variant: type } } : {}),
      },
    });
  }
  if (skippedConfig > 0)
    issues.warn(
      `${F}.unreferenced_config`,
      `${skippedConfig} ConfigMap/Secret object(s) are not referenced by any workload and are not drawn`,
    );

  // ---------------------------------------------------------------- storage
  for (const c of pvcs) {
    const key = refOf("PersistentVolumeClaim", c.ns, c.name);
    const spec = rec(c.raw.spec);
    pushNode({
      key,
      label: c.name,
      subtitle: "PersistentVolumeClaim",
      kind: "db",
      group: addGroup(c.ns),
      provenance: {
        ...prov("PersistentVolumeClaim", key, lineOfObj(c)),
        attrs: Object.fromEntries(claimAttrs(spec, storageClasses)),
      },
    });
    const vol = asString(spec.volumeName);
    if (vol !== undefined) {
      const to = refOf("PersistentVolume", undefined, vol);
      edges.push({
        from: key,
        to,
        label: "bound",
        provenance: {
          ...prov("PersistentVolumeClaim", `${key}->${to}`, lineOfObj(c, ["spec", "volumeName"])),
          evidence: `volumeName ${vol}`,
        },
      });
    }
  }
  for (const v of pvs) {
    const key = refOf("PersistentVolume", undefined, v.name);
    const spec = rec(v.raw.spec);
    const attrs = new Map<string, string>();
    const cap = asString(rec(spec.capacity).storage);
    if (cap !== undefined) attrs.set("storage", cap);
    const sc = asString(spec.storageClassName);
    if (sc !== undefined) attrs.set("storage_class", sc);
    if (isRecord(spec.hostPath)) attrs.set("host_path", "true");
    const reclaim = asString(spec.persistentVolumeReclaimPolicy);
    if (reclaim !== undefined) attrs.set("reclaim_policy", reclaim);
    pushNode({
      key,
      label: v.name,
      subtitle: "PersistentVolume",
      kind: "db",
      provenance: {
        ...prov("PersistentVolume", key, lineOfObj(v)),
        attrs: Object.fromEntries(attrs),
      },
    });
    const claim = rec(spec.claimRef);
    const cName = asString(claim.name);
    if (cName !== undefined) {
      const from = refOf("PersistentVolumeClaim", asString(claim.namespace) ?? "default", cName);
      edges.push({
        from,
        to: key,
        label: "bound",
        provenance: {
          ...prov("PersistentVolume", `${from}->${key}`, lineOfObj(v, ["spec", "claimRef"])),
          evidence: `claimRef ${cName}`,
        },
      });
    }
  }

  // ---------------------------------------------------------------- summaries
  const summary = (m: Map<string, number>) =>
    [...m.entries()]
      .slice(0, 20)
      .map(([k, n]) => `${k.slice(0, 60)} (${n})`)
      .join(", ");
  if (unknown.size > 0) {
    const n = [...unknown.values()].reduce((a, b) => a + b, 0);
    issues.warn(
      `${F}.unknown_kind`,
      `${n} object(s) of unsupported kinds are not drawn: ${summary(unknown)}`,
    );
  }
  if (notDrawn.size > 0) {
    const n = [...notDrawn.values()].reduce((a, b) => a + b, 0);
    issues.warn(
      `${F}.kind_not_drawn`,
      `${n} object(s) carry no components or relationships: ${summary(notDrawn)}`,
    );
  }
  if (missingMeta > 20)
    issues.warn(
      `${F}.not_a_resource`,
      `${missingMeta} documents in total have no apiVersion or kind`,
    );

  const base =
    file !== undefined ? file.replace(/^.*[\\/]/, "").replace(/\.(ya?ml|json)$/i, "") : "";
  return buildArchitecture(
    {
      format: F,
      id: options.diagramId ?? (base || "kubernetes"),
      name: options.name ?? (base || "Kubernetes manifests"),
      nodes,
      edges,
      groups,
    },
    issues,
  );
}

function claimAttrs(
  spec: Record<string, unknown>,
  storageClasses: Map<string, Record<string, unknown>>,
): Map<string, string> {
  const attrs = new Map<string, string>();
  const size = asString(rec(rec(spec.resources).requests).storage);
  if (size !== undefined) attrs.set("storage", size);
  const modes = asArray(spec.accessModes)
    .map(asString)
    .filter((m): m is string => m !== undefined);
  if (modes.length) attrs.set("access_modes", modes.join(","));
  const sc = asString(spec.storageClassName);
  if (sc !== undefined) {
    attrs.set("storage_class", sc);
    const cls = storageClasses.get(sc);
    if (cls) {
      const prov = asString(cls.provisioner);
      if (prov !== undefined) attrs.set("provisioner", prov);
      const enc = asString(rec(cls.parameters).encrypted);
      if (enc === "true" || enc === "false") attrs.set("encrypted", enc);
    }
  }
  return attrs;
}

/** Service node keys a value names (DNS name, URL host, `host:port`, `$(X_SERVICE_HOST)`). */
function servicesNamedIn(value: string, ns: string, index: Map<string, string>): string[] {
  const out: string[] = [];
  const add = (k: string | undefined) => {
    if (k !== undefined && !out.includes(k)) out.push(k);
  };
  const lower = value.toLowerCase();
  for (const m of lower.matchAll(HOST_IN_VALUE)) {
    const host = m[1]!;
    const parts = host.split(".");
    if (parts.length >= 3 && parts[2] === "svc") add(index.get(`${parts[1]}/${parts[0]}`));
    else if (parts.length === 2) add(index.get(`${parts[1]}/${parts[0]}`));
    else if (parts.length === 1) {
      // A bare word only counts as a host when it is the whole value, in a URL, or host:port.
      const whole = m[0] === lower;
      const urlish = m[0].startsWith("://") || m[0].startsWith("@");
      if (whole || urlish || m[2] !== undefined) add(index.get(`${ns}/${host}`));
    }
  }
  for (const m of value.matchAll(SERVICE_ENV_REF))
    add(index.get(`${ns}/${m[1]!.toLowerCase().replace(/_/g, "-")}`));
  return out;
}
