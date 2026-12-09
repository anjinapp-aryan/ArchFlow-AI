# Phase 4 architecture validation: rules and patterns

Status: written 2026-12-08 from `packages/architecture-intelligence/src/validate.ts`, `src/rules/*.ts`, `src/patterns.ts`, `src/understand.ts` and their tests (`test/validate.test.ts`, `test/patterns.test.ts`). Where this document and the code disagree, the code is right.

`validateArchitecture(doc, options?)` runs a fixed, extensible set of rules over a canonical document and returns evidence-backed findings. It is pure and deterministic: it never mutates its input, and the same input gives the same findings, in the same order, with the same ids. It works on hand-drawn diagrams, using canonical kinds, labels and connector semantics. On imported infrastructure it also reads the standard `provenance.attrs` written by the Phase 4 importers (see `PHASE4_IMPORTER_SUPPORT_MATRIX.md`, section 9).

**Basic principle**: an attr that is absent means "not stated" and never produces a security or infrastructure finding. Hand-drawn diagrams have no attrs, so they get no security findings.

## 1. Inputs the rules share

- **Roles** (`classifyRole` in `understand.ts`). Each component gets one of these roles: `compute`, `data_store`, `queue`, `cache`, `gateway`, `load_balancer`, `external`, `client`, `storage`, `network`, `security`, `configuration`, `api`, `other`. The role is decided in this order:
  1. the provenance `type` (e.g. `aws_db_instance` -> data_store, `Ingress` -> gateway, `Service` -> network, `openapi.*` -> api);
  2. for generic compute types (a container, a Deployment, a Compose service), the `image`/`engine` attrs, then a canonical kind more specific than `service`;
  3. the canonical kind;
  4. for nodes **without provenance** only, a name keyword (`roleBasis: "name"`).
- **Dependency graph**: edges whose two endpoints exist, of interaction `sync_request` or `async_message`, excluding self-loops. Monitoring probes and responses do not count. Without an explicit interaction, a dashed or dotted stroke means async and anything else means sync.
- **Entry points**: components with no inbound dependency and at least one outbound dependency.
- **Support roles** (plumbing): `network`, `security`, `configuration`.
- **Store roles**: `data_store`, `cache`, `queue`, `storage`.

## 2. Rules

The rules are listed in run order (`VALIDATION_RULES`). "Severity" is the rule's nominal level; individual findings may be lower, as the "When it reports" column says.

| Rule id | Category | Severity | When it reports (exact thresholds) | Evidence it needs | Stays silent when (false-positive safeguards) | Remediation (summary) | Confidence |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `ref.dangling_edge` | reference | error | An edge whose `from` or `to` is not a node id. | Node and edge ids only. | Always silent on a document that passed the canonical validator. | Add the missing component or remove the relationship. | high |
| `structure.orphan_component` | structure | warning | A component with no edge at all. | Edges and roles. | The diagram has no edges, or fewer than 2 nodes; the component has a support role (network/security/configuration plumbing is often drawn standalone). | Connect it to the components that use it, or remove it. | medium when the node has provenance, high otherwise |
| `structure.self_or_invalid_relationship` | structure | warning | (a) An edge from a component to itself: **warning**. (b) An explicit `response` edge with no `sync_request`/`async_message` edge in the opposite direction: **info**. | Edge interactions. | Does not judge direction or labels. | (a) Remove the self-loop or model the step as its own component. (b) Add the request it answers or change the interaction. | (a) high, (b) medium |
| `structure.duplicate_identity` | structure | warning | (a) 2 or more components with the same `provenance.format` + `ref`: **warning**. (b) 2 or more components with the same non-empty label (trimmed, case- and space-insensitive) and the same kind: **info**. | Provenance refs; labels and kinds. | (b) is skipped when every component involved was already reported by (a). Label duplicates are only info because replicas are sometimes drawn deliberately. | Merge them or give them distinct identities; label replicas explicitly (e.g. "API (2)"). | (a) high, (b) medium |
| `dependency.cycle` | dependency | warning | A strongly connected set of 2 or more components. A cycle made only of `sync_request` edges is a **warning**; a cycle that needs at least one `async_message` is **info**. | Edge interactions. | Self-loops (left to `structure.self_or_invalid_relationship`). An async cycle whose members all lie in one sync cycle that was already reported. | Break the cycle (extract shared logic, invert a dependency, make a call async); for async loops, confirm the loop terminates (idempotency keys, hop limits). | sync: high; async: medium |
| `coupling.excessive_fan_in` | coupling | warning | At least **8** distinct direct dependents (`FAN_THRESHOLD = 8`). | The dependency graph. | The role is queue, load_balancer, gateway, network, security or configuration (their job is to receive traffic). | Split responsibilities, put a stable interface or cache in front, or give consumers their own copy of the data. | high |
| `coupling.excessive_fan_out` | coupling | warning | At least **8** distinct direct dependencies. | The dependency graph. | The role is gateway, load_balancer, queue, network, security or configuration (their job is to distribute traffic). | Use a facade, move work to async events, or split the component. | high |
| `resilience.single_point_of_failure` | resilience | warning | Two checks. **(1) Stated**: a data_store, cache or queue whose attrs declare `replicas = 1` or `multi_az = "false"`: **warning**. **(2) Structural**: with entry points present and at least **4** components reachable from them (`SPOF_MIN_CUT = 4`), a component whose removal cuts at least 4 of those components off from every entry point. Its severity is **warning** when it declares `replicas = 1`, otherwise **info**. | (1) the attrs `replicas`, `multi_az`. (2) the dependency graph and entry points; the attrs `replicas`, `multi_az`, `min_replicas` (written by the Kubernetes importer from an HPA), `min_size`, and the provenance `type`. | (1) when `replicas >= 2` or `multi_az = "true"` is also stated. (2) skips: entry points; components already reported by (1); roles client, external, network, security, configuration; stated redundancy (`replicas >= 2`, `multi_az = "true"`, `min_replicas >= 2` or `min_size >= 2`); managed services that are redundant by construction (provenance type matching AWS LB/ALB/ELB, API Gateway, SQS, SNS, CloudFront, Route 53, S3, DynamoDB, Lambda, Kinesis, EventBridge; GCP Pub/Sub, Storage, Cloud Run, Cloud Functions, forwarding rules; Azure Service Bus, Storage, Function App, LB, Application Gateway; Kubernetes `Service` and `Ingress`); components with no outbound dependency (a leaf can only cut itself off). A linear chain A -> B -> C stays silent. | Run with a standby or replicas across zones (`multi_az = true`, `replicas >= 2`); for choke points, run several instances behind a load balancer or add an alternative path. | (1) high. (2) high with `replicas = 1`; otherwise medium with provenance, low on hand-drawn diagrams. |
| `infrastructure.inconsistency` | infrastructure | warning | Only for components that **have provenance** and at least one dependent. (a) The component declares `replicas = 0`: **warning**. (b) The component declares `healthcheck = "false"` or no health check, while another component of the same `format` + `type` declares `healthcheck = "true"`: **info**. | The attrs `replicas`, `healthcheck`; provenance format and type. | No provenance (hand-drawn); nobody depends on the component; (b) when no peer of the same source type has a health check (so the format or the team does not use one). Missing attributes are never guessed. | (a) Scale it to at least one instance or remove the dependencies. (b) Add a health check (Compose healthcheck, readiness/liveness probe) like its peers. | (a) high. (b) high when `healthcheck = "false"` is stated, medium when it is absent. |
| `security.public_exposure` | security | error | `public = "true"` and at least one of these reasons: the role is a store role (**error**); the role is compute and it is also called by a gateway or load balancer (**warning**: direct access bypasses the front door); or `tls = "false"` (**warning**). | The attrs `public`, `tls`; roles; dependents. | `public` is not `"true"`. Public components with none of the reasons are not reported, e.g. a public gateway or load balancer with TLS unstated or `"true"`, or public compute with no front. | Stores: make it private and allow only the services that need it. Others: expose only through the gateway or load balancer and terminate TLS on every public endpoint. | high |
| `security.unauthenticated_api` | security | warning | `auth = "none"` (case-insensitive, exactly). **Warning** when the component is also `public = "true"`, otherwise **info**. | The attrs `auth`, `public` (written by the OpenAPI importer). | `auth` is absent, or names any scheme. A mixed value such as `"bearer,none"` (some operations open) does not match. | Declare a security scheme (OAuth2, API key, mTLS) or document why the operations are intentionally open. | high |
| `security.privileged_workload` | security | warning | `privileged = "true"`. | The attr `privileged`. | The attr is absent or not `"true"`. | Drop privileged mode, hostNetwork and hostPath; grant only the capabilities it needs. | high |
| `security.inline_secret` | security | error | `secrets_inline = "true"`. The secret value itself was redacted by the importer and is never shown. | The attr `secrets_inline`. | The attr is absent or not `"true"`. | Move the value to a secret store (Kubernetes Secret, Vault, AWS Secrets Manager, Compose secrets) and rotate it. | high |
| `security.unencrypted_store` | security | warning | `encrypted = "false"` on a store role (data_store, cache, queue, storage). The evidence names the `engine` attr when present. | The attr `encrypted`; role. | Encryption unstated, or the component is not a store. | Enable encryption at rest (e.g. `storage_encrypted = true`, `at_rest_encryption_enabled = true`, SSE). | high |

The tests pin these behaviours. A clean hand-drawn three-tier diagram yields no findings. A hand-drawn Mermaid diagram yields no security findings. Fan-in and fan-out are tested at exactly 8. A structural choke point is info/low on hand-drawn diagrams and silent when redundancy is stated or the cut is below 4. Validating 500 nodes and 1,500 edges takes **under 500 ms** (`test/validate.test.ts`, measured on a second, warm run).

## 3. The finding contract

`validateArchitecture` returns a `ValidationReport`:

```ts
{ findings: Finding[]; rulesRun: string[]; counts: { error; warning; info }; disclaimer: string }
```

Each `Finding` has these fields:

- `id`: a stable id, `<ruleId>:<affected ids>`. The affected ids are the finding's node ids and edge ids together, de-duplicated, sorted and joined with `,` (e.g. `custom.always:a,b`). If two findings of one rule would get the same id, the later one gets `#2`, `#3`, ... Identical input gives identical ids.
- `ruleId`, `category` (`reference`, `structure`, `dependency`, `coupling`, `resilience`, `security`, `infrastructure`) and `severity` (`error`, `warning`, `info`).
- `title`.
- `nodeIds`, `edgeIds`: both sorted.
- `evidence[]`: each entry has `text`, plus optional `nodeIds`, `edgeIds`, `refs` (provenance refs), `file`, `line`, and an `inferred` flag that is true when the fact is itself a conclusion (an inferred relationship or a name heuristic).
- `explanation`, `remediation`, and `confidence` (`high`, `medium`, `low`).

**Sorting**: by severity (error, warning, info), then `ruleId`, then `id`, using locale-independent string comparison.

**Disclaimer** (`VALIDATION_DISCLAIMER`; always present in the report and shown above the findings in the Analyze panel), verbatim:

> Design review aid: findings come from what the diagram and its source state. This is not a complete security audit.

## 4. How findings reach the UI

- `findingsToIssues(findings)` converts findings into the Diagnostics pane's issue shape: `level` = severity, `code` = `arch.<ruleId>` (e.g. `arch.structure.orphan_component`, `arch.security.public_exposure`), `message` = `<title>: <explanation>`, and `source` = the first node id, when there is one. It is exported and unit-tested.
- In the current web app (`apps/web/src/analyze-ui.ts`), however, `findingsToIssues` is **not** called:
  - The full list of findings is rendered in the Analyze panel's Validate view, with severity toggles and a category filter.
  - The Diagnostics tab shows only one summary line (`reviewLine` in `analyze-model.ts`), e.g. `Architecture review: 2 errors · 1 warning · 3 notes`. A comment there says architecture advice stays out of the source messages.
  - So `arch.*` codes do not currently appear in the Diagnostics list.

## 5. Adding a rule

A rule is a `ValidationRule` object:

```ts
interface ValidationRule {
  id: string;            // unique and stable, e.g. "security.my_check"; becomes arch.<id> in Diagnostics
  category: FindingCategory;
  severity: Severity;    // nominal; each finding sets its own severity
  title: string;
  description: string;   // what it checks and when it deliberately stays silent
  run(ctx: { doc: CanonicalDocument; insight: ArchitectureInsight }): Omit<Finding, "id" | "ruleId" | "category">[];
}
```

- Run it with `validateArchitecture(doc, { rules: [...VALIDATION_RULES, myRule] })`. The `rules` option **replaces** the rule set, so spread the built-ins to keep them.
- Skip rules with `{ disabled: ["rule.id", ...] }`.
- The engine assigns the finding `id`, `ruleId` and `category`, and sorts the node and edge ids.
- `ctx.insight` (from `understandArchitecture`) already carries roles, relationships, boundaries, dependencies, entry points and patterns.
- Inside the package, built-in rules also use the cached `facts(ctx)` helper (`rules/common.ts`: node and component maps, valid edges, dependency graph). It is not exported from the package entry point.
- Uniqueness of rule ids is not enforced at run time. Only the built-in set is checked, by a test.
- A new built-in rule goes into `VALIDATION_RULES` in `validate.ts`. To match the existing rules it must:
  - be deterministic: iterate in sorted id order and avoid locale-dependent comparison;
  - attach evidence through `nodeEvidence` / `edgeEvidence`, which carry the provenance `ref`, `file` and `line`;
  - stay silent when the attrs it needs are absent;
  - come with tests in `test/validate.test.ts`.

## 6. Pattern detectors (`src/patterns.ts`)

Patterns are part of `understandArchitecture(doc).patterns`, not findings. Each detector reports at most one pattern, and nothing unless its threshold is met. They are listed in `PATTERN_IDS` order. Relationships counted are `sync_request` / `async_message` between different components.

**Confidence rule**: when the relevant components' role came from a name heuristic (`roleBasis: "name"`), `confidenceFor` caps confidence at `low`. Detectors that recognise a pattern from names by design (CQRS, and the name variants of event sourcing and service discovery) use `medium` or `low` as stated below. A plain diagram with a couple of boxes, a linear chain of services and an empty diagram yield no patterns (tested).

| Pattern id | Threshold | Confidence |
| --- | --- | --- |
| `three_tier` | A path presentation -> compute -> data_store, where presentation is a client, gateway or load_balancer. The first match is reported. | medium (low if any of the 3 roles came from a name) |
| `microservices` | At least **3** compute components (`MICROSERVICE_MIN`) each own a private data store (used by exactly one compute component, as a caller or callee), at least 3 compute components exist, and **no** data store is used by 2 or more compute components. | high (low if name-based) |
| `event_driven` | A queue with at least 1 non-queue producer and at least 1 non-queue consumer, at least one of those links `async_message`. All such queues are aggregated into one finding. | high when some queue has producers + consumers >= 3, else medium; low if a queue's role came from a name |
| `api_gateway` | A gateway with `sync_request` edges to at least **2** distinct compute or api components. | high (low if the gateway was named) |
| `cqrs` | A write-side component (name or ref matches command/write/writer/cmd and not read words) and a read-side component (query/read/reader/projection/read model/view), of the same role (compute or data_store), not replica-named, whose data stores are non-empty and disjoint. | always medium (name-based by nature; evidence is marked inferred) |
| `event_sourcing` | A data_store, queue, storage or compute component that is an event store (`event store`, `eventstore(db)`, `event log`, `event journal`) by image/type or by name, with at least 1 compute writer. | high by image/type, medium by name |
| `service_discovery` | A registry (Consul, Eureka, etcd, ZooKeeper, Cloud Map, Nacos, "service registry/discovery") by image/type or `aws_service_discovery*` type, or by name. Otherwise, at least **2** Kubernetes Services that route to compute. | registry by image/type: high; by name: medium; Kubernetes Services: medium |
| `cache_aside` | A compute component with direct edges to a cache **and** a data store, where none of its caches has an edge to a data store (that would be read-through). All matches are aggregated. | medium (low if name-based) |
| `read_replicas` | A data_store with a non-empty attr `replicate_source_db`, `replica_of` or `read_replicas` (not `"0"`). Or an explicit relationship whose evidence names a replication reference (`replicate_source_db`, `source_db_instance_identifier`, `master_instance_name`, `replica_of`); this is how the Terraform importer states replication, as a reference edge from the replica to its source. Otherwise, with at least 2 data stores: replica-named stores (replica, read-only, secondary, standby, follower) next to at least one store that is not replica-named. | declared: high; named: low |
| `load_balancing` | A load_balancer with `sync_request` edges to at least **2** distinct targets. Otherwise, a load_balancer or Kubernetes Service with a sync target that declares `replicas >= 2`. | high (the first case is low if the balancer was named) |

Every pattern finding carries `nodeIds` (sorted) and evidence: the role basis of each key component and the relationships involved.
