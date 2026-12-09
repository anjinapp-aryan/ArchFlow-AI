import type {
  CanonicalDocument,
  CanonicalEdge,
  CanonicalGroup,
  CanonicalNode,
  Provenance,
} from "@archflow/canonical-model";

/** Small builders for comparison tests: canonical documents with optional provenance. */

export interface NodeSpec {
  id: string;
  label?: string;
  kind?: CanonicalNode["kind"];
  groupId?: string;
  x?: number;
  y?: number;
  provenance?: Provenance;
}

export interface EdgeSpec {
  id: string;
  from: string;
  to: string;
  label?: string;
  interaction?: CanonicalEdge["interaction"];
  waypoints?: { x: number; y: number }[];
  provenance?: Provenance;
}

export function node(spec: NodeSpec): CanonicalNode {
  const n: CanonicalNode = {
    id: spec.id,
    label: spec.label ?? spec.id,
    kind: spec.kind ?? "service",
    x: spec.x ?? 0,
    y: spec.y ?? 0,
    w: 120,
    h: 60,
  };
  if (spec.groupId !== undefined) n.groupId = spec.groupId;
  if (spec.provenance) n.provenance = spec.provenance;
  return n;
}

export function edge(spec: EdgeSpec): CanonicalEdge {
  const e: CanonicalEdge = {
    id: spec.id,
    from: spec.from,
    to: spec.to,
    direction: "forward",
    arrowHead: "triangle",
    stroke: "solid",
    routing: "curved",
  };
  if (spec.label !== undefined) e.label = spec.label;
  if (spec.interaction) e.interaction = spec.interaction;
  if (spec.waypoints) e.waypoints = spec.waypoints;
  if (spec.provenance) e.provenance = spec.provenance;
  return e;
}

export function doc(
  nodes: CanonicalNode[],
  edges: CanonicalEdge[] = [],
  groups: CanonicalGroup[] = [],
): CanonicalDocument {
  return {
    schema: "archflow/canonical@1",
    schemaMinor: 5,
    diagram: { id: "d", name: "Diagram", nodes, edges, groups },
  };
}

/** Terraform-like provenance. */
export function tf(ref: string, attrs?: Record<string, string>): Provenance {
  const type = ref.split(".")[0] ?? ref;
  const p: Provenance = { format: "terraform", ref, type, file: "main.tf", line: 1 };
  if (attrs) p.attrs = attrs;
  return p;
}

/** A small Terraform-like web stack: lb -> web -> db, web -> cache, inside a VPC. */
export function webStack(overrides: { webAttrs?: Record<string, string> } = {}): CanonicalDocument {
  return doc(
    [
      node({
        id: "lb",
        label: "web-lb",
        kind: "balancer",
        groupId: "vpc",
        provenance: tf("aws_lb.web"),
      }),
      node({
        id: "web",
        label: "web",
        groupId: "vpc",
        provenance: tf(
          "aws_instance.web",
          overrides.webAttrs ?? { instance_type: "t3.small", public: "false" },
        ),
      }),
      node({
        id: "db",
        label: "orders-db",
        kind: "db",
        groupId: "vpc",
        provenance: tf("aws_db_instance.orders"),
      }),
      node({
        id: "cache",
        label: "sessions",
        kind: "cache",
        provenance: tf("aws_elasticache_cluster.sessions"),
      }),
    ],
    [
      edge({
        id: "e1",
        from: "lb",
        to: "web",
        provenance: {
          format: "terraform",
          ref: "aws_lb.web->aws_instance.web",
          evidence: "target_group",
        },
      }),
      edge({
        id: "e2",
        from: "web",
        to: "db",
        provenance: {
          format: "terraform",
          ref: "aws_instance.web->aws_db_instance.orders",
          evidence: "depends_on",
        },
      }),
      edge({ id: "e3", from: "web", to: "cache" }),
    ],
    [{ id: "vpc", label: "main VPC" }],
  );
}

/** Synthetic large architecture: `n` services in a chain with fan-out, all with provenance. */
export function bigStack(n: number, prefix = "svc"): CanonicalDocument {
  const nodes: CanonicalNode[] = [];
  const edges: CanonicalEdge[] = [];
  for (let i = 0; i < n; i++) {
    nodes.push(
      node({
        id: `${prefix}${i}`,
        label: `service ${i}`,
        x: i * 10,
        provenance: {
          format: "kubernetes",
          ref: `Deployment/shop/svc${i}`,
          type: "Deployment",
          attrs: { replicas: "2" },
        },
      }),
    );
    if (i > 0)
      edges.push(
        edge({
          id: `${prefix}e${i}`,
          from: `${prefix}${Math.floor((i - 1) / 2)}`,
          to: `${prefix}${i}`,
        }),
      );
  }
  return doc(nodes, edges);
}

/** Deterministic shuffle (reverse + rotate) of every array in the diagram. */
export function shuffled(d: CanonicalDocument): CanonicalDocument {
  const mix = <T>(xs: T[]): T[] => {
    const r = [...xs].reverse();
    return r.length > 2 ? [...r.slice(2), ...r.slice(0, 2)] : r;
  };
  return {
    ...d,
    diagram: {
      ...d.diagram,
      nodes: mix(d.diagram.nodes),
      edges: mix(d.diagram.edges),
      groups: mix(d.diagram.groups),
    },
  };
}

export function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const v of Object.values(value)) deepFreeze(v);
  }
  return value;
}

export function clone<T>(value: T): T {
  return structuredClone(value);
}
