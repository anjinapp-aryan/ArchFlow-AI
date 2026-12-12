# AWS phase 4: intelligence rule pack and importers

Date: 2026-12-12. Scope: `packages/architecture-intelligence` (rule pack, typed boundaries, finding nature) and `packages/diagram-importers` (Terraform enrichment, CloudFormation, draw.io service ids). No commit, deploy or network call.

## Rule pack (`rules/aws.ts`, registered in `VALIDATION_RULES`)

Every finding now carries `nature`: `fact` (validated structure), `check` (deterministic architecture check), `advisory` (Well-Architected-inspired recommendation) or `unknown` (deployment configuration the diagram cannot show). Existing rules report `check`. The pack stays silent on documents without typed AWS groups or `aws.*` service ids. Results are design-review aids, not a security audit. Categories reuse the existing union.

| Rule id | Nature | Reports |
| --- | --- | --- |
| `aws.hierarchy` | fact | issues of `validateAwsHierarchy` (error / warning); `aws.single_az` is left to `aws.single_az_workload` |
| `aws.subnet_placement` | check | DB or cache in a public subnet; app compute in a public subnet with no load balancer (warning if called directly by users, else info) |
| `aws.load_balancer_placement` | check | internet-facing LB in a private/isolated subnet; LB whose targets (all with known zone) sit in one AZ |
| `aws.auto_scaling_single_az` | check | ASG container or node confined to one subnet / AZ (same-label ASG groups in several zones count as spanning) |
| `aws.database_multi_az` | advisory (check if `multiAz=false`) | RDS/Aurora without `multiAz=true` and without standby/replica in another AZ |
| `aws.network_boundary` | check | users/internet connector straight to a component in a private/isolated subnet |
| `aws.traffic_flow` | check | users straight to a database/cache; request into a private subnet from outside its VPC, not via LB/API/NAT/endpoint/private connectivity (Lambda targets excluded) |
| `aws.single_az_workload` | advisory | VPC workload in one AZ; single EC2 instance on a request path |
| `aws.backup_recovery` | unknown (check if disabled) | stores with no backup setting and no AWS Backup component; backups stated off |
| `aws.security_group_unverified` | unknown | flows entering a security group container whose rules the diagram does not carry |

`understand.ts`: typed `group.kind` decides the boundary kind (and `security` for private/isolated subnets) instead of label guessing; `node.service` decides the role when provenance type does not.

## Importers

See IMPORTERS.md section 9. Tests: `packages/diagram-importers/test/infra/aws.test.ts` (18), `packages/architecture-intelligence/test/aws-rules.test.ts` (12). Fixtures: `fixtures/infra/aws/`.

## Bundle budgets (measured, not changed)

Importer bundle gzip, same esbuild settings as `browser.browser.test.ts`:

- diagrams family: 64,294 B against 64,000 (over by 294). The draw.io AWS4 service table costs about 530 B (a minimal one-entry table: 63,855).
- infra family: baseline 62,482 B. Terraform enrichment + CloudFormation + YAML tag rewrite: +8,958 (71,440 with a stubbed catalogue). The catalogue adds about +10,970, total 82,412 against 64,000. This needs `"sideEffects": false` in `packages/aws-architecture/package.json` (or a `./catalog` subpath export); without it the whole icon data is bundled (240,729 B).
