import {
  edgeInteraction,
  type CanonicalDocument,
  type CanonicalNode,
} from "@archflow/canonical-model";
import type { Role } from "./events.ts";

/**
 * The architecture as the simulation sees it: components with a role and directed connectors
 * traffic can use. Derived from the canonical diagram only; ids are the canonical ids.
 */

export interface SimComponent {
  id: string;
  label: string;
  role: Role;
}

export interface SimLink {
  /** Canonical edge id. */
  id: string;
  /** Caller / producer. */
  from: string;
  /** Callee / consumer. */
  to: string;
  async: boolean;
}

export interface Topology {
  components: SimComponent[];
  links: SimLink[];
  byId: Map<string, SimComponent>;
  out: Map<string, SimLink[]>;
}

const QUEUE_RE = /\b(queue|kafka|rabbitmq|sqs|sns|topic|event ?bus|pub ?sub|stream|broker)\b/i;
const CACHE_RE = /\b(cache|redis|memcached|cdn)\b/i;
const REPLICA_RE = /\b(replica|standby|follower|secondary)\b/i;

export function inferRole(node: CanonicalNode): Role {
  const label = node.label;
  switch (node.kind) {
    case "user":
    case "client":
      return "client";
    case "gateway":
      return "gateway";
    case "balancer":
      return "balancer";
    case "db":
      return REPLICA_RE.test(label) ? "replica" : CACHE_RE.test(label) ? "cache" : "db";
    case "queue":
      return "queue";
    case "cache":
      return "cache";
    case "external":
      return "external";
    default:
      if (REPLICA_RE.test(label) && !/\b(service|api|worker|server)\b/i.test(label))
        return "replica";
      if (QUEUE_RE.test(label) && !/\b(service|api|worker|consumer|producer)\b/i.test(label))
        return "queue";
      return "service";
  }
}

export function buildTopology(
  doc: CanonicalDocument,
  /** Only the role override is read, so a configuration still being edited can be passed. */
  config: Record<string, { role?: Role | undefined }> = {},
): Topology {
  const components = doc.diagram.nodes.map((n) => ({
    id: n.id,
    label: n.label,
    role: (Object.hasOwn(config, n.id) ? config[n.id]!.role : undefined) ?? inferRole(n),
  }));
  const byId = new Map(components.map((c) => [c.id, c]));
  const links: SimLink[] = [];
  for (const e of doc.diagram.edges) {
    const kind = edgeInteraction(e);
    // health checks and drawn return paths are never request hops
    if (kind === "monitoring" || kind === "response") continue;
    const [from, to] = e.direction === "backward" ? [e.to, e.from] : [e.from, e.to];
    if (!byId.has(from) || !byId.has(to)) continue;
    links.push({ id: e.id, from, to, async: kind === "async_message" });
  }
  const out = new Map<string, SimLink[]>(components.map((c) => [c.id, []]));
  for (const l of links) out.get(l.from)!.push(l);
  return { components, links, byId, out };
}
