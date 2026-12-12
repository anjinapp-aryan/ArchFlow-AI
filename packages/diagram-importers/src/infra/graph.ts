import {
  LIMITS,
  PROVENANCE_LIMITS,
  type CanonicalDocument,
  type CanonicalEdge,
  type CanonicalGroup,
  type CanonicalNode,
  type GroupKind,
  type Provenance,
} from "@archflow/canonical-model";
import { applyRoutes, layoutGraph, type LayoutResult, type RankDir } from "../layout.ts";
import { IdMapper, Issues, emptyDocument, finish, fitLabel, type ImportResult } from "../common.ts";

/**
 * Shared back end of the infrastructure importers (Terraform, Kubernetes, Docker Compose,
 * OpenAPI). Each importer parses its own format into an `ArchitectureSpec` (components,
 * relationships and boundaries keyed by their SOURCE identity) and calls `buildArchitecture`,
 * which maps keys to canonical ids, drops dangling references with a stable warning, merges
 * duplicate relationships, enforces the canonical limits, lays the graph out with the existing
 * dagre layout and validates the result. Nothing here executes or fetches anything.
 */

/**
 * Standard `provenance.attrs` keys shared by all infrastructure importers and read by
 * architecture validation and comparison (values are strings; absent = unknown, never guessed):
 * - `public`: "true" when the component is reachable from outside (internet-facing load balancer
 *   or ingress, 0.0.0.0/0 ingress rule, `publicly_accessible`, Service type LoadBalancer/NodePort,
 *   host-published Compose port, public OpenAPI server); "false" when explicitly internal.
 * - `replicas`: declared instance count (Deployment replicas, Compose deploy.replicas, ASG size).
 * - `encrypted`: "true"/"false" when storage/transport encryption is stated.
 * - `tls`: "true"/"false" when TLS is stated (ingress tls, HTTPS listener, https server URL).
 * - `auth`: OpenAPI security requirement names, or "none" when an operation set declares none.
 * - `privileged`: "true" for privileged containers / hostNetwork / hostPath mounts.
 * - `secrets_inline`: "true" when the source contains a literal secret value (always redacted).
 * - `healthcheck`: "true"/"false" (Compose healthcheck, Kubernetes readiness/liveness probe).
 * - `multi_az`: "true"/"false" (databases, caches).
 * - `ports`: comma-separated port list. `image`, `engine`, `instance_type`, `version`, ...: free.
 * - `op:<METHOD> <path>` (OpenAPI only): one entry per operation, value = summary or operationId.
 */
export type InfraFormat = "terraform" | "kubernetes" | "compose" | "openapi" | "cloudformation";

export interface SpecNode {
  /** Source identity, unique within the spec (e.g. `aws_lb.web`). Also the default `provenance.ref`. */
  key: string;
  label: string;
  subtitle?: string;
  kind: CanonicalNode["kind"];
  /** Key of a `SpecGroup` (namespace, VPC, module, network, tag). */
  group?: string;
  /** Typed service id from the AWS catalogue (e.g. `aws.rds`), canonical minor 6. */
  service?: string;
  provenance: Provenance;
}

export interface SpecEdge {
  from: string;
  to: string;
  label?: string;
  /** Default `sync_request`. Use `async_message` for queues/topics, `monitoring` for probes. */
  interaction?: CanonicalEdge["interaction"];
  stroke?: CanonicalEdge["stroke"];
  provenance: Provenance;
}

export interface SpecGroup {
  key: string;
  label: string;
  parent?: string;
  /** Typed container kind (e.g. `aws.vpc`, `aws.subnet.private`), canonical minor 6. */
  kind?: GroupKind;
}

export interface ArchitectureSpec {
  format: InfraFormat;
  /** Diagram id / name defaults. */
  id: string;
  name: string;
  description?: string;
  nodes: SpecNode[];
  edges: SpecEdge[];
  groups?: SpecGroup[];
  /** Layout direction; default LR. */
  rankdir?: RankDir;
}

const REDACTED = "[redacted]";
/** Keys whose values are never copied into a document (passwords, tokens, keys, credentials). */
const SECRET_KEY =
  /(pass(word|wd|phrase)?|pwd|secret|token|api[-_]?key|access[-_]?key|private[-_]?key|(signing|encryption|master|hmac|ssh|client|license|jwt)[-_]?key|jwt|bearer|credential|auth|cert(ificate)?|salt|signature|session|cookie|dsn|connection[-_]?string)/i;
/**
 * Values that look like secrets whatever their key: PEM blocks, URLs with `user:password@` or a
 * token of 16+ characters as user name (short names like `git@` stay), secret-named query / connection-string parameters (`?api_key=`,
 * `;Password=`), long base64/hex, and well-known token formats (AWS, Stripe, OpenAI, GitHub,
 * Slack, Google API keys, JWTs). Every alternative is linear; values are also probed through a
 * bounded prefix (`SECRET_PROBE`), so hostile input cannot make this slow.
 */
const SECRET_VALUE =
  /(-----BEGIN [A-Z ]*(PRIVATE KEY|CERTIFICATE)-----|:\/\/[^/\s:@]+:[^/\s@]+@|:\/\/[^/\s:@]{16,}@|^(?:[A-Za-z0-9+/]{40,}={0,2}|[0-9a-fA-F]{40,})$|\b(AKIA|ASIA)[0-9A-Z]{16}|\b[spr]k_(live|test)_[A-Za-z0-9]{8,}|\bsk-[A-Za-z0-9_-]{20,}|\bgh[pousr]_[A-Za-z0-9]{20,}|\bgithub_pat_\w{20,}|\bxox[abposr]-[A-Za-z0-9-]{10,}|\bAIza[0-9A-Za-z_-]{30,}|\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.)/;
/** Secret-named query or connection-string parameter with a value: `?api_key=x`, `;Password=x`. */
const SECRET_PARAM =
  /[?&;][^?&;=\s#]*(pass|pwd|secret|token|key|auth|credential|sig)[^?&;=\s#]*=[^&;\s#]/i;
/** Only this many leading characters are probed (at most `maxText` of them are ever kept). */
const SECRET_PROBE = 4096;

/** True when a value looks like secret material (checked on a bounded prefix). */
export function looksSecret(text: string): boolean {
  const probe = text.length > SECRET_PROBE ? text.slice(0, SECRET_PROBE) : text;
  return SECRET_VALUE.test(probe) || SECRET_PARAM.test(probe);
}

/**
 * Attribute keys whose values are flags or NAMES (never secret material), although their names
 * contain words like "secret" or "auth": the standard keys, name lists, and OpenAPI operation /
 * security-scheme entries (`op:POST /auth/token`). Their values are still checked against
 * `SECRET_VALUE`.
 */
const NAME_KEYS = new Set([
  "secrets_inline",
  "auth",
  "secrets",
  "secret_refs",
  "configs",
  "tls",
  "encrypted",
  "service_account",
  "security",
  "security_schemes",
]);
const isNameKey = (key: string): boolean =>
  NAME_KEYS.has(key) || key.startsWith("op:") || key.startsWith("security:");

export const isSecretKey = (key: string): boolean => !isNameKey(key) && SECRET_KEY.test(key);

/** A configuration value as it may appear in provenance: secrets replaced, length bounded. */
export function safeValue(key: string, value: unknown): string {
  if (value === null || value === undefined) return "";
  const text =
    typeof value === "string"
      ? value
      : typeof value === "number" || typeof value === "boolean"
        ? String(value)
        : JSON.stringify(value);
  if (isSecretKey(key) || looksSecret(text)) return REDACTED;
  return text.length > PROVENANCE_LIMITS.maxText
    ? text.slice(0, PROVENANCE_LIMITS.maxText - 1) + "…"
    : text;
}

/** Bounded, redacted attribute record (at most `PROVENANCE_LIMITS.maxAttrs` entries). */
export function safeAttrs(
  entries: Iterable<[string, unknown]>,
): Record<string, string> | undefined {
  const out: Record<string, string> = {};
  let n = 0;
  for (const [k, v] of entries) {
    if (n >= PROVENANCE_LIMITS.maxAttrs) break;
    if (!k || v === undefined || v === null) continue;
    const key =
      k.length > PROVENANCE_LIMITS.maxAttrKey ? k.slice(0, PROVENANCE_LIMITS.maxAttrKey) : k;
    if (key === "__proto__" || Object.hasOwn(out, key)) continue;
    out[key] = safeValue(key, v);
    n++;
  }
  return n > 0 ? out : undefined;
}

const bound = (
  s: string | undefined,
  max: number = PROVENANCE_LIMITS.maxText,
): string | undefined =>
  s === undefined ? undefined : s.length > max ? s.slice(0, max - 1) + "…" : s;

function cleanProvenance(p: Provenance): Provenance {
  const out: Provenance = { format: p.format, ref: bound(p.ref) || "unknown" };
  if (p.type) out.type = bound(p.type, 100)!;
  if (p.file) out.file = bound(p.file)!;
  if (p.line !== undefined && Number.isInteger(p.line) && p.line >= 1) out.line = p.line;
  if (p.inferred) out.inferred = true;
  if (p.evidence) out.evidence = bound(p.evidence)!;
  if (p.attrs && Object.keys(p.attrs).length) {
    const a = safeAttrs(Object.entries(p.attrs));
    if (a) out.attrs = a;
  }
  return out;
}

/** Spec -> validated canonical document (no scenario; the synthesizer adds one later). */
export function buildArchitecture(spec: ArchitectureSpec, issues: Issues): ImportResult {
  const f = spec.format;
  const doc: CanonicalDocument = emptyDocument(
    new IdMapper("diagram").assign(spec.id || f),
    fitLabel(spec.name || f, issues, "name"),
  );
  if (spec.description) doc.diagram.description = spec.description.slice(0, 2000);

  // boundaries
  const groupIds = new IdMapper("group");
  const groups: CanonicalGroup[] = [];
  const groupKey = new Map<string, string>();
  for (const g of spec.groups ?? []) {
    if (groupKey.has(g.key)) continue;
    if (groups.length >= LIMITS.maxGroups) {
      issues.warnOnce(
        `${f}.too_many_groups`,
        `more than ${LIMITS.maxGroups} boundaries; the rest are not drawn`,
      );
      break;
    }
    const id = groupIds.assign(`g_${g.key}`);
    groupKey.set(g.key, id);
    groups.push({
      id,
      label: fitLabel(g.label, issues, g.key),
      ...(g.kind ? { kind: g.kind } : {}),
    });
  }
  for (const g of spec.groups ?? []) {
    const id = groupKey.get(g.key);
    const parent = g.parent !== undefined ? groupKey.get(g.parent) : undefined;
    const cg = groups.find((x) => x.id === id);
    if (cg && parent && parent !== id) cg.parentId = parent;
  }

  // components
  const nodeIds = new IdMapper("node");
  const nodes: CanonicalNode[] = [];
  const nodeKey = new Map<string, string>();
  for (const n of spec.nodes) {
    if (nodeKey.has(n.key)) {
      issues.warn(
        `${f}.duplicate_identity`,
        `"${n.key}" is declared more than once; the first declaration is kept`,
        n.key,
      );
      continue;
    }
    if (nodes.length >= LIMITS.maxNodes) {
      issues.warnOnce(
        `${f}.too_many_components`,
        `more than ${LIMITS.maxNodes} components; the rest were not imported`,
      );
      break;
    }
    const id = nodeIds.assign(n.key);
    nodeKey.set(n.key, id);
    const node: CanonicalNode = {
      id,
      label: fitLabel(n.label || n.key, issues, n.key),
      kind: n.kind,
      x: 0,
      y: 0,
      w: 120,
      h: 60,
      provenance: cleanProvenance(n.provenance),
    };
    if (n.subtitle) node.subtitle = fitLabel(n.subtitle, issues, n.key);
    if (n.service) node.service = n.service;
    const gid = n.group !== undefined ? groupKey.get(n.group) : undefined;
    if (gid) node.groupId = gid;
    nodes.push(node);
  }

  // relationships
  const edges: CanonicalEdge[] = [];
  const seen = new Set<string>();
  const edgeIds = new IdMapper("edge");
  for (const e of spec.edges) {
    const from = nodeKey.get(e.from);
    const to = nodeKey.get(e.to);
    if (!from || !to) {
      issues.warn(
        `${f}.dangling_reference`,
        `relationship ${e.from} -> ${e.to} refers to a component that is not in the source (${e.provenance.evidence ?? e.provenance.ref})`,
        e.provenance.ref,
      );
      continue;
    }
    if (from === to) continue;
    const k = `${from}>${to}`;
    if (seen.has(k)) continue;
    if (edges.length >= LIMITS.maxEdges) {
      issues.warnOnce(
        `${f}.too_many_relationships`,
        `more than ${LIMITS.maxEdges} relationships; the rest were not imported`,
      );
      break;
    }
    seen.add(k);
    const edge: CanonicalEdge = {
      id: edgeIds.assign(`e_${from}_${to}`),
      from,
      to,
      direction: "forward",
      arrowHead: "triangle",
      stroke:
        e.stroke ??
        (e.interaction === "async_message" || e.provenance.inferred ? "dashed" : "solid"),
      routing: "orthogonal",
      interaction: e.interaction ?? "sync_request",
      provenance: cleanProvenance(e.provenance),
    };
    if (e.label) edge.label = fitLabel(e.label, issues, e.provenance.ref);
    edges.push(edge);
  }

  // drop empty boundaries (the renderer flattens groups anyway; empty ones only add noise)
  const used = new Set<string>();
  for (const n of nodes) if (n.groupId) used.add(n.groupId);
  for (let changed = true; changed;) {
    changed = false;
    for (const g of groups)
      if (used.has(g.id) && g.parentId && !used.has(g.parentId)) {
        used.add(g.parentId);
        changed = true;
      }
  }
  const keptGroups = groups.filter((g) => used.has(g.id));

  if (nodes.length > 0) {
    const lay = (dir: RankDir) =>
      layoutGraph(
        nodes.map((n) => ({
          id: n.id,
          label: n.label,
          kind: n.kind,
          ...(n.groupId ? { group: n.groupId } : {}),
        })),
        keptGroups.map((g) => ({
          id: g.id,
          label: g.label,
          ...(g.parentId ? { parent: g.parentId } : {}),
        })),
        edges.map((e) => ({
          id: e.id,
          from: e.from,
          to: e.to,
          ...(e.label ? { label: e.label } : {}),
          ...(e.interaction ? { interaction: e.interaction } : {}),
          arrowStart: false,
          arrowEnd: true,
        })),
        dir,
      );
    const first = spec.rankdir ?? "LR";
    let placed = lay(first);
    // Long dependency chains laid out along x can pass the canonical coordinate limit; the
    // other axis is usually far shorter, so try it once before giving up.
    if (layoutExtent(placed) > LIMITS.maxCoordinate) {
      const other = lay(first === "TB" || first === "BT" ? "LR" : "TB");
      if (layoutExtent(other) < layoutExtent(placed)) placed = other;
    }
    if (layoutExtent(placed) > LIMITS.maxCoordinate)
      issues.error(
        `${f}.too_large_to_draw`,
        `the architecture is too large to draw (${nodes.length} components, ${edges.length} relationships); import a smaller part of it`,
      );
    for (const n of nodes) Object.assign(n, placed.nodes.get(n.id)!);
    applyRoutes(edges, placed.edges);
    for (const g of keptGroups) {
      const r = placed.groups.get(g.id);
      if (r) g.frame = r;
    }
  } else {
    issues.error(`${f}.no_components`, "the source contains no components that can be drawn");
  }

  doc.diagram.nodes = nodes;
  doc.diagram.edges = edges;
  doc.diagram.groups = keptGroups;
  const rewritten = nodeIds.rewritten;
  if (rewritten > 0)
    issues.warnOnce(
      "import.ids_rewritten",
      `${rewritten} source id(s) were rewritten to valid canonical ids`,
    );
  return finish(doc, issues);
}

/** Line number (1-based) of character offset `at` in `text`. */
export function lineOf(text: string, at: number): number {
  let line = 1;
  for (let i = 0; i < at && i < text.length; i++) if (text.charCodeAt(i) === 10) line++;
  return line;
}

/** Largest absolute coordinate a layout uses (node and group corners, connector points). */
function layoutExtent(r: LayoutResult): number {
  let m = 0;
  const box = (b: { x: number; y: number; w: number; h: number }) => {
    m = Math.max(m, Math.abs(b.x), Math.abs(b.y), Math.abs(b.x + b.w), Math.abs(b.y + b.h));
  };
  for (const b of r.nodes.values()) box(b);
  for (const b of r.groups.values()) box(b);
  for (const e of r.edges.values())
    for (const p of e.waypoints) m = Math.max(m, Math.abs(p.x), Math.abs(p.y));
  return m;
}
