import type {
  CanonicalDocument,
  CanonicalEdge,
  CanonicalGroup,
  CanonicalNode,
  Provenance,
} from "@archflow/canonical-model";

/** Hand-built canonical documents for architecture-intelligence tests. */

type NodeKind = CanonicalNode["kind"];

export function node(
  id: string,
  kind: NodeKind = "service",
  extra: Partial<CanonicalNode> = {},
): CanonicalNode {
  return { id, label: extra.label ?? id, kind, x: 0, y: 0, w: 120, h: 60, ...extra };
}

let edgeSeq = 0;
export function edge(from: string, to: string, extra: Partial<CanonicalEdge> = {}): CanonicalEdge {
  return {
    id: extra.id ?? `e${++edgeSeq}-${from}-${to}`.slice(0, 64),
    from,
    to,
    direction: "forward",
    arrowHead: "triangle",
    stroke: "solid",
    routing: "curved",
    ...extra,
  };
}

export function prov(
  format: Provenance["format"],
  ref: string,
  type: string,
  attrs?: Record<string, string>,
  extra: Partial<Provenance> = {},
): Provenance {
  return {
    format,
    ref,
    type,
    file: `${format}/main`,
    line: 1,
    ...(attrs ? { attrs } : {}),
    ...extra,
  };
}

export function doc(
  nodes: CanonicalNode[],
  edges: CanonicalEdge[],
  groups: CanonicalGroup[] = [],
): CanonicalDocument {
  return {
    schema: "archflow/canonical@1",
    schemaMinor: 5,
    diagram: { id: "t", name: "test", nodes, edges, groups },
  };
}

/** Recursively freezes a value so any mutation throws in strict mode. */
export function deepFreeze<T>(v: T): T {
  if (v && typeof v === "object") {
    for (const k of Object.keys(v)) deepFreeze((v as Record<string, unknown>)[k]);
    Object.freeze(v);
  }
  return v;
}

/** Client -> Web -> App -> DB: a hand-drawn three-tier diagram (no provenance). */
export function threeTierDoc(): CanonicalDocument {
  return doc(
    [node("client", "client"), node("web", "balancer"), node("app"), node("db", "db")],
    [edge("client", "web"), edge("web", "app"), edge("app", "db", { label: "SQL" })],
  );
}

/** A Compose-like infrastructure document with provenance on every element. */
export function composeDoc(attrs: Record<string, Record<string, string>> = {}): CanonicalDocument {
  const p = (id: string, image: string, base: Record<string, string> = {}) =>
    prov("compose", `service:${id}`, "compose.service", { image, ...base, ...(attrs[id] ?? {}) });
  return doc(
    [
      node("proxy", "service", {
        provenance: p("proxy", "nginx:1.27", { public: "true", ports: "80" }),
      }),
      node("api", "service", {
        provenance: p("api", "shop/api", { healthcheck: "true", ports: "8080" }),
      }),
      node("worker", "service", { provenance: p("worker", "shop/worker") }),
      node("pg", "service", { provenance: p("pg", "postgres:16", { ports: "5432" }) }),
      node("redis", "service", { provenance: p("redis", "redis:7", { ports: "6379" }) }),
    ],
    [
      edge("proxy", "api", {
        id: "proxy-api",
        provenance: prov("compose", "proxy->api", "depends_on"),
      }),
      edge("api", "pg", { id: "api-pg", provenance: prov("compose", "api->pg", "depends_on") }),
      edge("api", "redis", {
        id: "api-redis",
        provenance: prov("compose", "api->redis", "env", undefined, {
          inferred: true,
          evidence: "env REDIS_URL",
        }),
      }),
      edge("api", "worker", {
        id: "api-worker",
        provenance: prov("compose", "api->worker", "depends_on"),
      }),
      edge("worker", "pg", {
        id: "worker-pg",
        provenance: prov("compose", "worker->pg", "depends_on"),
      }),
    ],
  );
}

/** A large random-but-deterministic graph for performance tests. */
export function bigDoc(nodes = 500, edges = 1500): CanonicalDocument {
  const kinds: NodeKind[] = ["service", "service", "service", "db", "cache", "queue", "gateway"];
  const ns = Array.from({ length: nodes }, (_, i) => node(`n${i}`, kinds[i % kinds.length]!));
  let s = 12345;
  const rnd = () => {
    s = (s * 1103515245 + 12345) % 2147483648;
    return s / 2147483648;
  };
  const es: CanonicalEdge[] = [];
  for (let i = 0; i < edges; i++) {
    const a = Math.floor(rnd() * nodes);
    let b = Math.floor(rnd() * nodes);
    if (b === a) b = (a + 1) % nodes;
    es.push(
      edge(`n${a}`, `n${b}`, {
        id: `big${i}`,
        ...(i % 5 === 0 ? { interaction: "async_message" as const } : {}),
      }),
    );
  }
  return doc(ns, es);
}
