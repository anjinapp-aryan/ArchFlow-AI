# Phase 4 infrastructure importers: support matrix

Status: written 2026-12-08 from the code in `packages/diagram-importers/src/infra/` and the tests in `packages/diagram-importers/test/infra/`. Where this document and the code disagree, the code is right.

Four importers turn infrastructure source into a canonical document (minor 5, with `provenance` on nodes and edges): Terraform (`terraform.ts` + `hcl.ts`), Kubernetes manifests (`kubernetes.ts`), Docker Compose (`compose.ts`) and OpenAPI 3.0/3.1 (`openapi.ts`). Each parses its own format into an `ArchitectureSpec` (components, relationships and boundaries keyed by their source identity). The shared back end then builds the document: `buildArchitecture` in `graph.ts`, plus `yaml.ts` for safe YAML and `detect.ts` for format detection. The back end:

- maps source keys to canonical ids (rewritten ids reported once as `import.ids_rewritten`);
- drops relationships whose endpoint is not a component (`<format>.dangling_reference`);
- silently drops self-relationships and merges duplicate `from -> to` pairs (the first one wins);
- enforces the canonical limits;
- drops empty boundaries;
- lays the graph out with dagre (left to right) and runs the canonical validator.

Every relationship is drawn `forward` with a triangle arrowhead and orthogonal routing. Its interaction is `sync_request` unless the importer says otherwise. The stroke is dashed when the relationship is `async_message` or inferred, and solid otherwise; an importer can set the stroke explicitly (OpenAPI schema links are dotted).

Legend: **Supported** = drawn or recorded as described. **Partial** = recorded with stated limits. **Not supported** = ignored or refused, with the issue code if one is reported.

## 1. Terraform (`.tf`, `.tf.json`)

Parser: a hand-written, bounded HCL2 parser (`hcl.ts`), used because no permissively licensed pure-JS HCL2 parser exists. It parses the structure: blocks, labels, attributes, literals, lists, objects, strings and heredocs. Every other expression (references, function calls, conditionals, operators, `for` expressions, splats) is kept as opaque text, and only traversal references such as `aws_lb.web.arn`, `module.m.out` or `data.t.n.id` are extracted from it. Nothing is ever evaluated. JSON syntax (`.tf.json`) is converted into the same structure. A file is read as JSON when its name ends in `.json` or its text starts with `{`.

| Construct | Status | Canonical mapping |
| --- | --- | --- |
| `resource` of a known component type (AWS, Azure, GCP tables in `terraform.ts`) | Supported | One component. Kinds: `balancer` (`aws_lb/alb/elb`, `azurerm_lb`, `application_gateway`, `traffic_manager_profile`, `google_compute_(global_)forwarding_rule`); `gateway` (API Gateway REST/v2, CloudFront, AppSync, WAFv2 ACL, Global Accelerator, API Management, Front Door, CDN, Azure WAF policy, GCP API Gateway/Endpoints/Cloud Armor); `db`; `cache`; `queue` (SQS, SNS, Kinesis, MSK, MQ, EventBridge bus/rule, Scheduler, Pipes, Service Bus, Event Hubs, Event Grid, storage queue, Pub/Sub topic, Cloud Tasks); `document` (S3, EFS, EBS, ECR, Glacier, Backup, FSx, storage account/share, container registry, GCS, Filestore, Artifact Registry); `service` (compute); `external` (`aws_route53_record`). Label: `tags.Name`, then `name`, `identifier`, `function_name`, `bucket`, `cluster_identifier`, `replication_group_id`, `cluster_id`, `dataset_id`, then the resource name. Subtitle: the resource type. |
| `resource` of an unknown type | Partial | `service` component. One `terraform.unknown_resource_type` warning with a count and up to 10 type names. |
| Network resources: `aws_(default_)vpc/subnet`, `azurerm_virtual_network/subnet/resource_group`, `google_compute_network/subnetwork` | Supported | **Boundaries**, labelled `network / subnet / resource group <Name tag or name> (<cidr>)`. A subnet nests in the VPC it references; a VPC or VNet nests in the resource group it references. A component goes into the subnet it references, directly or through one hidden resource such as a network interface or DB subnet group. When it references several subnets of one VPC it goes into the VPC; otherwise it goes into a single referenced VPC, or into a resource group when that is the only network item it references. |
| AWS security groups (`aws_(default_)security_group`): inline `ingress`, `aws_security_group_rule` with `type = "ingress"`, `aws_vpc_security_group_ingress_rule` | Supported (not drawn) | Recorded as attrs of the components that use the group, directly or through one hidden resource such as a launch template: `security_groups`, `ingress` (at most 12 rules per group, e.g. `tcp 443 from 0.0.0.0/0`), and `public = "true"` + `public_ports` when a rule admits `0.0.0.0/0` or `::/0`. Ingress from another security group yields an **inferred** edge from every component using the source group to every component using the target group (evidence `security group X allows ingress from Y`). Egress rules are not analysed. |
| Azure NSGs, GCP firewalls | Not supported | Treated as hidden plumbing; their rules are not analysed. |
| Plumbing (IAM, routes, gateways, EIPs, endpoints, listeners, target groups, launch templates, subnet/parameter groups, ECS cluster/task definition, policies, attachments, associations, Azure NICs/public IPs/Key Vault/DNS, GCP URL maps/backends/health checks/service accounts, `random_*`, `null_resource`, `terraform_data`, ...) | Supported (hidden) | Not drawn, but still used to connect components, place them in boundaries and fill attrs. One `terraform.plumbing_hidden` warning with a count. |
| Attribute references (also in nested blocks, `dynamic` blocks, object/list values, string templates and heredocs) | Supported | **Explicit** edge from the dependent to the thing it uses, with evidence `reference: <attribute path>`. A reference to a hidden resource is followed through up to 5 hidden resources to the drawn components behind it (evidence `reference: <path> via <address>`). References to network items, security groups, connector resources and target groups do not make edges. |
| `depends_on` (HCL references or `.tf.json` address strings) | Supported | Explicit edge, evidence `depends_on`. |
| Connector resources: `aws_lb_listener(_rule)`, `aws_lb_target_group_attachment`, `aws_autoscaling_attachment`, `aws_lambda_event_source_mapping`, `aws_sns_topic_subscription`, `aws_api_gateway_integration`, `aws_apigatewayv2_integration`, `aws_cloudwatch_event_target`, `aws_s3_bucket_notification`, `aws_wafv2_web_acl_association` (and the `aws_alb_*` aliases) | Supported | An explicit edge between the two components they link, with evidence `<type>.<name>`, e.g. load balancer -> the instances or ASG behind its target group. Event source mapping, SNS subscription, EventBridge target and S3 notification edges are `async_message`. Only references resolve; plain names such as `function_name = "fn"` do not. |
| Load balancer listeners | Supported | Attrs on the load balancer: `ports` from listener ports; `tls` is `"true"` when any listener uses HTTPS/TLS or has a certificate. A target group `health_check` that is not disabled sets `healthcheck = "true"` on its members. |
| Edges to a `queue` component | Supported | `async_message`. Any other edge is `sync_request`. |
| `locals` | Supported | References inside locals are expanded where a local is used. The expansion is bounded and stops on cycles. |
| `data` sources | Partial | Drawn only when the type maps to a component kind AND a drawn component references the data source. Subtitle `data.<type>`, ref `data.<type>.<name>`. |
| `module` blocks | Partial | One `cloud` component per module, subtitle `module`, with attrs `source` and `version`. The module source is never read or fetched. Warning `terraform.modules_not_expanded`. |
| `variable` | Partial | The names and descriptions of the first 40 go into the diagram description. Defaults are never copied. A variable with a non-empty literal default that is `sensitive = true` or has a secret-like name marks every component that uses it with `secrets_inline = "true"`. |
| `output` | Partial | Output names are listed in the `outputs` attr (about 150 characters at most) of the drawn components they reference. |
| `provider`, `terraform { required_providers }` | Partial | `terraform.providers` warning (an informational list) and a mention in the description. |
| `count`, `for_each` | Partial | Not expanded: one component per block. A literal `count` fills `replicas` if nothing more specific does. A non-literal `count` sets `count = "dynamic"`; `for_each` sets `for_each = "true"`. |
| Non-literal values (functions, conditionals, interpolated strings) | Partial | Never evaluated. Only their references are used; attrs come from literal values only. |
| `provisioner`, `connection`, `lifecycle` blocks; `provider`, `providers`, `lifecycle`, `count` attributes | Not supported | Ignored when references are collected. |
| Several files of one module directory | Supported | `importTerraformFiles`: at most 500 files, sorted by name (so the result does not depend on the order they are given in), at most 4,000,000 characters in total. The web app joins files with `# archflow-file: <name>` markers. |
| `.tfvars` on its own | Not supported | Detected as Terraform, but it declares no resources, so the import fails with `terraform.no_components`. |
| Terraform state or plan JSON | Not supported | Not detected as Terraform: the JSON content check only accepts top-level `resource`, `module`, `provider`, `data`, `variable`, `output`, `terraform` or `locals`. |

**Attrs written** (literal values only, never defaults):

- Copied as stated: `instance_type` (from `instance_type`, `instance_class`, `node_type`, `machine_type`, `vm_size`, `size`), `engine`, `version` (`engine_version`, `database_version`, `kubernetes_version`; modules: `version`), `runtime`, `image` (`image`, `ami`), `sku`, `tier`, `launch_type`, `billing_mode`, `lb_type`, `memory_mb`, `storage_gb`, `location`, `fifo`, `source` (modules only).
- `public` comes from `internal` (inverted), `publicly_accessible`, `associate_public_ip_address`, `public_network_access_enabled`, `load_balancing_scheme` (`EXTERNAL*`), `settings.ip_configuration.ipv4_enabled`, `acl = public-read*`, an `aws_s3_bucket_acl` with `public-read*`, an `aws_s3_bucket_public_access_block` with all four flags `true` (sets `"false"`), and security groups.
- `encrypted` comes from `storage_encrypted`, `encrypted`, `at_rest_encryption_enabled`, `sqs_managed_sse_enabled`, `server_side_encryption.enabled`, `encrypt_at_rest.enabled`, `encryption_at_rest.enabled`, any KMS key attribute, a `server_side_encryption_configuration` block, or an `aws_s3_bucket_server_side_encryption_configuration` resource.
- `tls` comes from `transit_encryption_enabled`, `https_only`, `enable_https_traffic_only`, `https_traffic_only_enabled`, `min_tls_version`/`minimum_tls_version`, a CloudFront `viewer_protocol_policy` other than `allow-all`, and listeners.
- `ports` comes from `port` or listeners. `multi_az` comes from `multi_az`, `multi_az_enabled` or `zone_redundant`.
- `replicas` comes from `desired_count`, `desired_capacity`, `min_size`, `scaling_config.desired_size`, `num_cache_nodes`, `num_cache_clusters`, `target_size`, `node_count`, `instances`, `number_of_broker_nodes` or a literal `count`; the number of RDS/DocDB/Neptune cluster instances overrides these. `min_replicas` comes from `min_size`/`min_capacity`, `max_replicas` from `max_size`/`max_capacity`.
- Also written: `healthcheck` (`health_check_type = "ELB"`, target groups), `count`, `for_each`, `security_groups`, `public_ports`, `ingress`, `secrets_inline`, `outputs`.

**Provenance**: node `ref` is the address (`aws_lb.web`, `data.aws_ami.x`, `module.vpc`), `type` is the resource type (or `module`), plus `file` and `line`. Edge `ref` is `<from>-><to>`, with `evidence`, and `inferred: true` only for security-group edges. `.tf.json` line numbers are approximate (the first occurrence of the quoted key).

## 2. Kubernetes manifests (YAML, multi-document, `kind: List`)

| Construct | Status | Canonical mapping |
| --- | --- | --- |
| `Deployment`, `StatefulSet`, `DaemonSet`, `ReplicaSet`, `Pod`, `Job`, `CronJob` | Supported | One component each. The kind is a heuristic on the main container's image base name, then on the object name: postgres/mysql/mongo/... (also minio) -> `db`; redis/memcache/valkey/... -> `cache`; kafka/rabbitmq/nats/... -> `queue`; anything else -> `service`. The basis is recorded in `evidence` (`roleBasis: image postgres -> db`). |
| `Service` | Supported | A `balancer` component (`ExternalName` Services: `external`), subtitle `Service <type>`. **Explicit** edges Service -> workload from selector/label matching in the same namespace (evidence `selector app=x`, label `:<ports>`). A selector that matches nothing gives `kubernetes.selector_matches_nothing`. |
| `Ingress` (`networking.k8s.io/v1` and the legacy `serviceName`/`servicePort` backend) | Supported | A `gateway` component with `public = "true"`, `tls` (`"true"` when `spec.tls` is non-empty, otherwise `"false"`), `ingress_class` (from `ingressClassName` or the annotation) and `hosts`. Edges go to the default backend and to every rule-path backend Service (evidence `rule <host><path>`). |
| `ConfigMap`, `Secret` | Partial | `document` components, drawn **only** when a workload references them through `envFrom`, `env.valueFrom`, a volume or a projected volume (edges labelled `config` / `secret`). Unreferenced ones are counted in `kubernetes.unreferenced_config`. ConfigMap: only key names (`keys`), plus `secrets_inline` when a key/value looks secret. Secret: name and `type` (attr `variant`) only; `data`/`stringData` are never read. |
| `PersistentVolumeClaim`, `PersistentVolume`, StatefulSet `volumeClaimTemplates` | Supported | `db` (storage) components. Edges: workload -> PVC (`volume`), PVC -> PV and PV `claimRef` -> PVC (`bound`). PersistentVolumes are cluster-scoped and have no boundary. Attrs: `storage`, `access_modes`, `storage_class`, `reclaim_policy`, `host_path`. |
| `StorageClass` | Partial | Not drawn. Its `provisioner` and its `parameters.encrypted` (`"true"`/`"false"`) become attrs of the claims that use it. |
| `HorizontalPodAutoscaler` | Partial | Not drawn. Attrs `autoscaler`, `min_replicas`, `max_replicas` on the target workload. An unknown target gives `kubernetes.dangling_reference`. |
| `NetworkPolicy` | Partial | Not drawn and no edges (an allowed source is not a call). Attrs on the selected workloads: `network_policy` (names), `default_deny_ingress`, `default_deny_egress`. |
| `ServiceAccount` | Partial | Attrs `service_account` and `automount_sa` (pod setting first, then the ServiceAccount object). |
| `Namespace` | Supported | A boundary `namespace <name>`. Namespaced objects without a namespace belong to `default`. |
| Inferred calls | Supported | Env values, values of ConfigMaps the workload consumes (scanned, never stored) and command/args that name a Service give an **inferred** edge workload -> Service (evidence `env X names service y`). A Service can be named by DNS name (`orders`, `orders.shop`, `orders.shop.svc...`) inside a URL, as `host:port`, as the whole value, or through `$(ORDERS_SERVICE_HOST/PORT)`. No inferred edge is made to a Service that already selects the workload. |
| RBAC, Endpoints/EndpointSlice, PDB, LimitRange, ResourceQuota, PriorityClass, CRD, webhooks, IngressClass, ReplicationController, VPA, APIService, RuntimeClass, CSIDriver, VolumeSnapshotClass | Not supported | One `kubernetes.kind_not_drawn` warning with counts. |
| Any other kind (custom resources, Gateway API, ...) | Not supported | One `kubernetes.unknown_kind` warning with counts. |
| Helm templates (`{{ .Values... }}`, `{{- include ...}}`, ...) | Not supported | The import is refused with the error `kubernetes.template_unsupported`. Import the output of `helm template` instead. |
| Kustomization files | Not supported | Skipped with the **warning** `kubernetes.template_unsupported`. Import the output of `kubectl kustomize` instead. |
| `kind: List` / `*List` with `items` | Supported | Items are imported, one level deep. |

**Workload attrs**: `replicas` (as stated; `Pod` = `"1"`; never defaulted), `ports`, `image` (main containers), `privileged` (`"true"` for a privileged container, a `hostPath` volume, `hostNetwork` or `hostPID`, otherwise `"false"`), `allow_privilege_escalation`, `host_path`, `host_network`, `healthcheck` (a readiness or liveness probe on a main container; not set for Job/CronJob), `secrets_inline` (a literal env value that would be redacted, except `$(VAR)` references), `schedule` (CronJob), `run_as_non_root`, plus the HPA, NetworkPolicy and ServiceAccount attrs above. Service attrs: `service_type`, `ports`, `public` (`LoadBalancer` -> `"true"` unless an internal-LB annotation is present; `NodePort` -> `"true"`; `ClusterIP` -> `"false"`), `headless`, `external_name`, `selector`.

**Provenance**: `ref` is `<Kind>/<namespace>/<name>` (cluster-scoped: `<Kind>/<name>`; claim templates: `<workload ref>/volumeClaimTemplates/<name>`). `type` is the kind. `line` is the line of `metadata.name`; `file` is set when a file name is given.

## 3. Docker Compose (Compose Specification)

| Construct | Status | Canonical mapping |
| --- | --- | --- |
| `services.<name>` | Supported | One component, ref `service:<name>`, type `service`, subtitle = image (or `build`). The kind comes from the image base name or its `-`/`_`/`.` parts, then the service name: database names -> `db`; redis/memcached/valkey/... -> `cache`; rabbitmq/kafka/nats/... -> `queue`; haproxy/lb -> `balancer`; nginx/traefik/envoy/kong/caddy/gateway/proxy/ingress -> `gateway`; anything else -> `service`. Tooling images (names ending in `exporter`, `admin`, `ui`, `commander`, `dashboard`, ...) are not classified by product. The basis goes into `evidence`. |
| `depends_on` (list or map with `condition` / `required: false`), `links`, `volumes_from` (`container:` ignored), `network_mode: service:x` | Supported | **Explicit** edges (evidence e.g. `depends_on (service_healthy)`). Edges to a `queue` service are `async_message`. |
| `environment` (list or map) and `build.args` values naming another service | Supported | An **inferred** edge (evidence `env KEY -> host`). The host can appear in URLs (several hosts allowed), or as a plain `host[:port]` value when the key ends in HOST, SERVER, ADDR, URL, URI, ENDPOINT, BROKER(S), NODES, SERVICE, ... Hosts resolve through service names, `container_name`, `hostname` and network aliases. When both an explicit and an inferred edge exist between the same pair, the explicit one is kept. |
| Top-level `volumes` | Supported | `document` components `volume:<name>` (attrs `driver`, `external`, `volume_name`). Named-volume mounts give edges service -> volume (evidence `volumes: mounted at <target>`). An undeclared volume gives `compose.undeclared_volume` (and the edge is dropped as dangling). |
| Bind mounts, anonymous volumes | Partial | Bind mounts are listed in `binds`. A sensitive host path (`docker.sock`, `/`, `/etc`, `/proc`, `/var/lib/docker`, ...) sets `privileged = "true"`. Anonymous volumes are ignored. |
| Top-level `networks` / service `networks` | Partial | Boundaries `network: <name>` (with `internal` / `external` notes). A service is placed in its **first** network only; all its networks are listed in `networks` and `internal_networks`. An undeclared network gives `compose.undeclared_network`. |
| `ports`, `expose` | Supported | Attrs `ports`, `expose`. `public` is `"true"` when any published port binds a non-loopback interface, and `"false"` when all published ports are loopback-only. |
| `deploy.replicas`, `scale`, `deploy.mode` | Supported | `replicas`, `deploy_mode`. |
| `healthcheck` | Supported | `healthcheck = "true"`, or `"false"` when disabled or `NONE`. Absent when the key is absent. |
| `privileged`, `cap_add`, `network_mode/pid/ipc: host` | Supported | `privileged` (`cap_add` or host namespaces make it `"true"`), `cap_add`, `network_mode`, `pid`. |
| `build` | Partial | `build_context`, `build_dockerfile`, `build_target`, `build_arg:<K>` (redacted), and `source = "build"` when there is no image. **The Dockerfile is never read.** |
| `secrets`, `configs` | Partial | Names only (`secrets`, `configs` attrs). The files are never read. Undeclared names give `compose.undeclared_secret` / `compose.undeclared_config`. |
| `env_file` | Partial | File names only (`env_file`). The files are never read. |
| `${VAR}` interpolation | Partial | Kept literally and never resolved from the host. A variable without a value is recorded as `(from host)`. |
| YAML anchors and merge keys (`<<`) | Supported | Through the YAML parser (alias expansion is capped). |
| `extends` | Not supported | `compose.extends_unsupported`; inherited settings are missing. |
| `include` | Not supported | `compose.include_unsupported`; other files are never read. |
| Top-level `version` | Not supported | Ignored, with `compose.version_ignored`. |
| Several YAML documents | Partial | Only the first non-empty one is imported (`compose.multiple_documents`). |
| `profiles`, `container_name`, `hostname`, `restart` | Partial | Copied into attrs. |

Attrs per service are written in this order: standard ones, then the others, then `env:<KEY>` and `build_arg:<KEY>` entries. The canonical cap of 40 attrs per component applies, so further entries are dropped with one `compose.attributes_truncated` warning. Environment values are redacted (see section 7).

**Provenance**: node `ref` is `service:<name>` / `volume:<name>`, `type` is `service` / `volume`, plus `file`, `line` and `evidence`. Edge `ref` is `<from>-><to>`; inferred edges carry `inferred: true`.

## 4. OpenAPI 3.0.x / 3.1.x (YAML or JSON)

Model: `API client` -> API (gateway) -> one service per tag (untagged operations are grouped by their first literal path segment, e.g. `/users`) -> request/response schemas. OAuth2/OpenID Connect schemes add identity providers; callbacks and 3.1 webhooks add "Webhook subscribers".

| Construct | Status | Canonical mapping |
| --- | --- | --- |
| `info.title` / `info.version` | Supported | API component label, diagram name, boundary label. |
| Operations (`get` ... `trace`) under `paths` | Supported | Grouped into `service` components (ref `tag:<name>` or `path:/<segment>`; `grouped_by = "path"` for the latter). Each operation becomes an attr `op:<METHOD> <path>` = summary or operationId (`[deprecated]` appended), sorted by path then method, at most 34 per component (`operations_omitted` + `openapi.operations_truncated`). Keys longer than 64 characters are shortened with an FNV hash suffix. A path-item `$ref` is resolved. |
| More than 150 tag/path groups | Partial | The largest 149 are kept; the rest are merged into "Other operations" (`openapi.too_many_tags`). |
| `servers` | Partial | API attrs `servers` (the URLs, as inert text), `public` (`"true"` when any host is not private/loopback/single-label/`.local`/`.internal`/...; `"false"` when all are private), `tls` (`"true"` for any https/wss server, `"false"` for http only). Templated hosts count as unknown. Path- and operation-level `servers` are ignored. |
| `security` (global and per operation), `components.securitySchemes` | Supported | `auth` on the API (global requirements, or `"none"`) and on each group (the names used by its operations, with `none` appended when some operation is open; `"none"` when all are open). `security_schemes` describes each scheme (type, scheme, bearerFormat, `in`, `name`). |
| OAuth2 / OpenID Connect schemes | Supported | At most 5 `external` "Identity provider" components (ref `security:<name>`, attrs `type`, `flows`, `urls`), with an edge API -> IdP `token validation`. More gives `openapi.too_many_identity_providers`. |
| Request bodies and response content schemas | Supported | `document` components `schema:<name>` for the **40 most referenced** component schemas (`openapi.schemas_truncated`). Attrs: `referenced_by`, `type`, `properties` (count), `required` (count). Dotted edges group -> schema labelled `request`, `response` or `request/response`, at most 8 per group (`openapi.schema_links_truncated`). Component-schema refs are not followed further, so recursive schemas cannot loop. |
| Callbacks, 3.1 `webhooks` | Supported | One `external` "Webhook subscribers" component (attrs `webhooks`, `callbacks`, `webhook:`/`callback:` entries, at most 32, then `omitted`) with an `async_message` edge from the API and dotted `payload` edges to their schemas. |
| Internal `$ref` | Supported | Resolved with JSON Pointer, at most 32 hops, cycle-protected (`openapi.ref_cycle`). References to nothing give `openapi.unresolved_ref`. |
| External `$ref` (files, URLs) | Not supported | **Never fetched.** Counted in `openapi.external_ref`; whatever they describe is missing. |
| `example`, `examples`, `default`, `enum`, `const` | Not supported (by design) | Never read into the document. |
| Parameters, headers, links, response codes, schema properties | Not supported | Only counts of properties and required fields are recorded. |
| Swagger 2.0 | Not supported | Error `openapi.unsupported_version`. Convert to 3.x first. |
| OpenAPI versions other than 3.0/3.1 | Not supported | Error `openapi.unsupported_version`. |
| JSON input | Supported | Same model; **no line numbers** (provenance `line` is absent). |

**API attrs**: `openapi`, `operations`, `version`, `servers`, `public`, `tls`, `auth`, `security_schemes`, `deprecated_operations`, `webhooks`, `callbacks`.

**Provenance**: refs are `client`, `api`, `tag:<name>`, `path:/<segment>`, `other`, `schema:<name>`, `security:<name>`, `webhooks`, and edge refs `api->tag:x` and so on. Types are `openapi.client`, `openapi.api`, `openapi.tag`, `openapi.path_group`, `openapi.schema`, `openapi.oauth2`/`openapi.openIdConnect`, `openapi.webhooks`; edge types are `openapi.call`, `openapi.route`, `openapi.schema_use`, `openapi.security`, `openapi.webhook`. The client and the client -> API edge are `inferred: true`. Boundary: one group titled with the API title that contains the API, the groups and the schemas.

## 5. Issue codes (complete)

Errors make the import fail (`ok: false`); warnings are informational and the import succeeds. Every format can also emit the shared codes listed at the end of each row.

| Format | Errors | Warnings |
| --- | --- | --- |
| Terraform | `terraform.empty` (no files, or empty text), `terraform.not_text`, `terraform.too_large`, `terraform.too_many_files`, `terraform.syntax_error`, `terraform.too_complex` (a depth/token/template limit was hit), `terraform.no_components` | `terraform.duplicate_identity`, `terraform.providers`, `terraform.plumbing_hidden`, `terraform.unknown_resource_type`, `terraform.modules_not_expanded`, `terraform.dangling_reference`, `terraform.too_many_groups`, `terraform.too_many_components`, `terraform.too_many_relationships` |
| Kubernetes | `kubernetes.not_text`, `kubernetes.too_large`, `kubernetes.empty`, `kubernetes.template_unsupported` (Helm), `kubernetes.yaml_error`, `kubernetes.too_many_documents`, `kubernetes.too_deep`, `kubernetes.no_components` | `kubernetes.yaml_warning`, `kubernetes.not_a_resource`, `kubernetes.template_unsupported` (Kustomization), `kubernetes.missing_name`, `kubernetes.too_many_objects`, `kubernetes.selector_matches_nothing`, `kubernetes.dangling_reference`, `kubernetes.unreferenced_config`, `kubernetes.unknown_kind`, `kubernetes.kind_not_drawn`, `kubernetes.duplicate_identity`, `kubernetes.too_many_groups`, `kubernetes.too_many_components`, `kubernetes.too_many_relationships` |
| Compose | `compose.not_text`, `compose.too_large`, `compose.empty`, `compose.yaml_error`, `compose.too_many_documents`, `compose.too_deep`, `compose.no_services`, `compose.not_a_mapping`, `compose.invalid_services`, `compose.no_components` | `compose.yaml_warning`, `compose.multiple_documents`, `compose.version_ignored`, `compose.include_unsupported`, `compose.invalid_service`, `compose.extends_unsupported`, `compose.undeclared_network`, `compose.undeclared_secret`, `compose.undeclared_config`, `compose.undeclared_volume`, `compose.dangling_reference`, `compose.duplicate_identity`, `compose.too_many_groups`, `compose.too_many_components`, `compose.too_many_relationships`, `compose.attributes_truncated` |
| OpenAPI | `openapi.not_text`, `openapi.too_large`, `openapi.empty`, `openapi.syntax_error` (JSON), `openapi.not_an_object`, `openapi.too_deep`, `openapi.yaml_error`, `openapi.too_many_documents`, `openapi.unsupported_version`, `openapi.missing_version`, `openapi.missing_paths`, `openapi.no_operations`, `openapi.no_components` | `openapi.yaml_warning`, `openapi.multiple_documents`, `openapi.operations_truncated`, `openapi.too_many_tags`, `openapi.schemas_truncated`, `openapi.schema_links_truncated`, `openapi.too_many_identity_providers`, `openapi.external_ref`, `openapi.unresolved_ref`, `openapi.ref_cycle`, `openapi.dangling_reference`, `openapi.duplicate_identity`, `openapi.too_many_groups`, `openapi.too_many_components`, `openapi.too_many_relationships` |
| Shared (all four) | `<format>.too_large_to_draw` (layout passes the coordinate limit in both directions), `validation.<code>` (the importer produced an invalid document, i.e. a bug) | `import.ids_rewritten`, `import.label_truncated`, `validation.<warning code>` |

Notes:

- The `*.duplicate_identity`, `*.too_many_*`, `*.dangling_reference` and `*.no_components` codes come from the shared builder (`graph.ts`). Some of them cannot occur in practice for some formats: Compose service names are unique YAML keys, and OpenAPI keys are generated.
- `kubernetes.template_unsupported` is the only code used at both levels: an error for Helm templates, a warning for kustomizations.
- The YAML codes (`yaml_error`, `yaml_warning`, `too_many_documents`, `too_deep`) are prefixed with the format.

## 6. Source detection

`detectFormat(text, fileName?)` in `src/index.ts`:

1. A diagram file extension decides first: `drawio`, `xml`, `dio`, `svg` -> draw.io; `mmd`, `mermaid` -> Mermaid; `puml`, `plantuml`, `pu`, `iuml` -> PlantUML.
2. Otherwise `detectInfraFormat` runs, and when it returns nothing the diagram content checks run.

`detectInfraFormat(text, fileName?)` in `infra/detect.ts` reads only the first 64 KB and never parses. The checks run in this order:

| Order | Rule | Result |
| --- | --- | --- |
| 1 | Name ends in `.tf`, `.tf.json` or `.tfvars` | `terraform` |
| 2 | Name matches `(docker-)compose(.<suffix>).yml/.yaml` (e.g. `compose.yaml`, `docker-compose.override.yml`) | `compose` |
| 3 | Content starts with `{`: contains `"openapi": "3.x"` | `openapi` |
| 4 | Content starts with `{`: the first key is `resource`, `module`, `provider`, `data`, `variable`, `output`, `terraform` or `locals` | `terraform` |
| 5 | Content starts with `{`: ArchFlow canonical JSON (`"schema": "archflow/..."`) | undefined (it keeps its own path) |
| 6 | Content starts with `{`: `"apiVersion"` and `"kind"` (e.g. `kubectl get -o json`) | `kubernetes` |
| 7 | Content starts with `{`: a `"services": {` mapping | `compose` |
| 8 | Content starts with `{` and matches none of these | undefined |
| 9 | A line `openapi: 3.` | `openapi` |
| 10 | Lines starting with `apiVersion:` and `kind:` | `kubernetes` |
| 11 | A line exactly `services:`, and the text does not start with `flowchart` / `graph` / `sequenceDiagram` | `compose` |
| 12 | A line `resource\|data\|module\|provider "..." ("...") {` or `terraform {` | `terraform` |

The web app (`apps/web/src/pipeline.ts`, `detectKind`) first recognises the multi-file Terraform marker `# archflow-file: ` and saved ArchFlow canonical JSON, then calls `detectInfraFormat`.

## 7. Security and resource limits

**Nothing from the source is executed, evaluated or fetched.**

- Terraform expressions are never evaluated; module sources, providers and files are never read.
- Dockerfiles, `env_file`s, secret/config files, `extends` and `include` targets are never opened.
- Kubernetes manifests are never applied, Helm templates are not rendered and kustomizations are not built.
- OpenAPI server URLs and external `$ref`s are never requested.
- Compose `${VAR}` is never resolved from the host.
- URLs, paths and module sources appear in attrs as inert text only.

| Limit | Value | Where |
| --- | --- | --- |
| Input size | 4,000,000 characters per importer (Terraform: in total across files); empty input refused | `common.ts` `MAX_INPUT_CHARS`, `checkInput` |
| Terraform files | 500 per import | `terraform.ts` |
| HCL nesting (blocks, brackets, interpolations together) | 64 | `HCL_LIMITS.maxDepth` |
| HCL tokens | 1,000,000 | `HCL_LIMITS.maxTokens` |
| HCL template interpolation nesting | 16 | `HCL_LIMITS.maxTemplateDepth` |
| `.tf.json` nesting | 64, checked before `JSON.parse` | `parseTfJson` |
| Terraform reference collapse through hidden resources | 5 hops, at most 2,000 visited | `MAX_COLLAPSE_HOPS` |
| Terraform edges per source component | 200 | `MAX_EDGES_PER_SOURCE` |
| YAML schema | YAML 1.2 core only; no custom or language tags (`!!js/function`, `!!python/object` are never resolved: they stay plain strings or the document fails); duplicate keys are an error; merge keys allowed | `yaml.ts` |
| YAML documents per stream | 1,000 | `YAML_LIMITS.maxDocuments` |
| YAML alias expansion | `maxAliasCount: 100` (alias bombs refused; tested) | `YAML_LIMITS.maxAliasCount` |
| YAML / OpenAPI JSON nesting | 64 (OpenAPI JSON: iterative check after parsing) | `YAML_LIMITS.maxDepth`, `tooDeep` |
| Kubernetes objects | 5,000; `List` items one level deep; 50 containers per pod | `MAX_OBJECTS` |
| Kubernetes value scanning | at most 500 values per workload, each truncated to 2,000 characters; values are scanned, never stored | `MAX_SCANNED_VALUES`, `MAX_SCAN_VALUE` |
| OpenAPI `$ref` chain | 32 hops, cycle detection | `MAX_REF_HOPS` |
| OpenAPI schema walk | 5,000 nodes per schema | `MAX_SCHEMA_WALK` |
| OpenAPI output | 150 tag components, 40 schemas, 8 schema links per component, 5 IdPs, 34 operations per component | `openapi.ts` |
| Canonical output | 500 nodes, 1,500 edges, 100 groups, labels 200 characters, ids 64 | `LIMITS` |
| Provenance | at most 40 attrs; keys at most 64 characters; `ref`/`file`/`evidence`/attr values at most 200 characters (longer values truncated with `…`); `type` at most 100 | `PROVENANCE_LIMITS`, `cleanProvenance` |
| Issue messages from parsers | truncated to 200 characters | `yaml.ts`, `openapi.ts` |

**Secret redaction** (`graph.ts`). Every attr value passes through `safeValue` and is replaced by `[redacted]` when:

- the key matches `SECRET_KEY` (case-insensitive): `pass`, `password`, `passwd`, `passphrase`, `secret`, `token`, `api_key`/`api-key`/`apikey`, `access_key`, `private_key`, `credential`, `auth`, `cert`/`certificate`, `salt`, `signature`, `session`, `cookie`, `dsn`, `connection_string`; or
- the value matches `SECRET_VALUE` or `SECRET_PARAM` (`looksSecret`, probed on the first 4,096 characters): a PEM `BEGIN ... PRIVATE KEY/CERTIFICATE` block, a URL with `user:password@` or a 16+ character token as user name (short names such as `git@` stay), a secret-named query or connection-string parameter (`?api_key=`, `;Password=`), a whole value of 40+ base64 or hex characters, or a well-known token format (AWS `AKIA`/`ASIA`, Stripe, OpenAI `sk-`, GitHub, Slack, Google API keys, JWTs).

Detection is pattern-based: a plain value under an innocent key (`FOO: hunter2`) is not recognised.

The **`NAME_KEYS` exception**: the standard keys whose values are flags or names (`secrets_inline`, `auth`, `secrets`, `secret_refs`, `configs`, `tls`, `encrypted`, `service_account`, `security`, `security_schemes`) and keys starting with `op:` or `security:` are not treated as secret keys, although they contain words such as "secret" or "auth". Their values are **still** checked against `SECRET_VALUE`, e.g. `safeValue("secrets_inline", "postgres://u:p@db/x")` is `[redacted]` (tested).

Per-importer rules on top of that:

- **Terraform**: only allow-listed literal attributes are copied. Variable defaults are never copied. A literal value in any secret-named attribute, at any depth, or a reference to a sensitive or secret-named variable with a literal default, sets `secrets_inline = "true"`.
- **Kubernetes**: Secret `data`/`stringData` are never read. ConfigMap values are never copied (key names only). Env values are scanned for service names but never stored.
- **Compose**: env and build-arg values with a secret key become `[redacted]`. URL userinfo (also with an empty user name) is replaced by `[redacted]@`, keeping the rest of the URL. A value with a secret-looking query parameter (`pass`, `secret`, `token`, `key`, `auth`, `credential`) is redacted entirely. `secrets_inline` is set only when the literal part outside `${...}` is non-empty.
- **OpenAPI**: `example`, `examples`, `default`, `enum` and `const` are never read into the document.

## 8. Performance stated by the tests

| Test | Input | Asserted limit |
| --- | --- | --- |
| `terraform.test.ts` "imports ~400 resources quickly" | 411 resources (VPC, 10 subnets, 100 each of queue, table, Lambda, IAM role) -> 300 nodes, 300 edges | < 2,000 ms |
| `hcl.test.ts` "never throws or hangs on garbage" | 2,000 random token strings through `parseHcl` and `parseTfJson` | < 5,000 ms in total |
| `kubernetes.test.ts` "imports ~300 objects quickly and deterministically" | 300 objects (100 Deployments, Services, ConfigMaps in 5 namespaces) -> 300 nodes, 95 inferred edges | < 4,000 ms |
| `compose.test.ts` "imports ~300 generated services quickly" | 300 services, 5 networks | < 5,000 ms (about 0.6 s alone; the bound allows for the full parallel suite) |
| `openapi.test.ts` "keeps a large spec readable and fast (1000 operations)" | 1,000 operations, 40 tags, 120 schemas -> 40 services, 40 schemas, at most 500 nodes, at most 40 attrs per node | < 2,000 ms |
| `openapi.test.ts` "handles recursive and circular $refs without hanging" | recursive and circular schemas | < 2,000 ms |

| `compose.test.ts` "lays out 300 services with 3 dependencies each" / "falls back to a top-to-bottom layout for 500 chained services" | long `depends_on` chains | document valid, coordinates within the canonical limit |
| `security.test.ts` (QA) | slow-input regressions (Compose env, HCL interpolation, `.tf.json` escaped keys, self-referencing security group, 1 MB YAML) and 4 MB inputs per format | see the file; times are logged |

**Layout extent.** When the left-to-right layout of an imported graph passes the canonical coordinate limit (100,000), `buildArchitecture` lays it out once more top to bottom and keeps the smaller one; if both are too large the import fails with `<format>.too_large_to_draw` in plain language instead of a schema error.

All four importers are also tested to be deterministic (the same input gives a byte-identical document). Terraform is additionally tested to be independent of the order of its input files.

## 9. Standard provenance attrs

Defined in `graph.ts`. They are read by architecture validation and comparison. Values are strings; an absent attr means "unknown" and is never guessed.

| Attr | Meaning | Written by |
| --- | --- | --- |
| `public` | `"true"`: reachable from outside; `"false"`: explicitly internal | Terraform, Kubernetes (Service, Ingress), Compose (published ports), OpenAPI (servers) |
| `replicas` | declared instance count | Terraform, Kubernetes, Compose |
| `encrypted` | storage/transport encryption stated | Terraform, Kubernetes (claims, via StorageClass) |
| `tls` | TLS stated | Terraform, Kubernetes (Ingress), OpenAPI |
| `auth` | security requirement names, or `"none"` | OpenAPI |
| `privileged` | privileged container / hostNetwork / hostPath (Compose: also `cap_add`, host namespaces, sensitive bind mounts) | Kubernetes, Compose |
| `secrets_inline` | `"true"` when the source contains a literal secret (always redacted) | Terraform, Kubernetes (workloads, ConfigMaps), Compose |
| `healthcheck` | `"true"`/`"false"` | Terraform, Kubernetes, Compose |
| `multi_az` | `"true"`/`"false"` | Terraform |
| `ports` | comma-separated ports | Terraform, Kubernetes, Compose |
| `image`, `engine`, `instance_type`, `version`, ... | free descriptive values | per importer (see above) |
| `op:<METHOD> <path>` | one per operation; value = summary or operationId | OpenAPI |

Provenance fields (canonical minor 5, `ProvenanceSchema`):

- `format`: `terraform`, `kubernetes`, `compose` or `openapi`.
- `ref`: the stable source identity; comparison matches elements by `format` + `ref`.
- `type`, `file`, `line` (1-based).
- `inferred`: true for conclusions, such as relationships derived from environment values or security groups.
- `evidence`: a short reason.
- `attrs`.

## 10. Bundle size

The browser bundle size test (`packages/diagram-importers/test/browser.browser.test.ts`) measures each importer family on its own:

| Family | Gzip size | Budget |
| --- | --- | --- |
| Diagram importers (draw.io, Mermaid, PlantUML) | 63,519 B | 64,000 (unchanged) |
| Infrastructure importers (added on top) | 62,489 B (measured 2026-12-09); about 30 KB of it is `yaml` 2.9.1 (ISC) | 64,000, approved by the owner 2026-12-09 (enforced separately) |
