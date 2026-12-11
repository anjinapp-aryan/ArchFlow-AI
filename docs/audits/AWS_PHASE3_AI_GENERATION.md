# AWS Phase 3 — AI architecture generation

Date: 2026-12-11. Scope: AWS generation and editing through the existing Phase 5 assistant
(`POST /api/assistant`). No commit, push or deploy. No paid LLM call: every test uses a scripted
provider with hand-written replies.

## Contract decision: additive fields within version 1

The assistant contracts gained optional fields instead of new `/2` schema ids:

| Contract | New optional fields |
|---|---|
| `archflow.architecture/1` (and every proposal inside `archflow.alternatives/1`) | boundary `kind` (`GROUP_KINDS`), component `service` (`ServiceIdSchema`) and `config` (`ConfigSchema`), relationship `step` (1..99); up to 40 boundaries (was 20) |
| `archflow.change/1` | `add_group.group.kind`, `add_node.node.service/config`, `update_node.set.service/config`, `add_edge.edge.step`, `update_edge.set.step` |
| `AssistantContext` (request) | component `service`; boundary `kind` and `parentId` (typed containers only) |

Why: the schemas are closed Zod objects whose new members are optional, so every reply that was
valid before still parses and maps to exactly the same document (the canonical model grows the
same way, minor 5 to minor 6). The site and the Worker deploy together, so no client ever sees a
reply shape it does not know. The prompt manifest's `assistant.outputSchemas` can only be changed
through `scripts/prompt-manifest.mjs`, which keeps the recorded values; with `/1` unchanged the
recorded schema names stay true. `archflow.requirements/1` already separates explicit and inferred
requirements (`origin`, `sourceText`), and carries assumptions, gaps (missing information) and
conflicts; the proposal already carries `reliability`, `scalability`, `tradeoffs`, `advantages`,
`disadvantages` and `costDrivers`. The AWS prompt tells the model to put the availability and
scaling decisions and trade-offs there, so no requirements field was added.

## Generation and checks

- `assistant/aws.ts` (new): `isKnownAwsService`, `awsServiceIdsForPrompt` (catalogue ids, or
  `REQUIRED_SERVICE_IDS` while the catalogue is empty; at most 220), `awsGroupKindsForPrompt`,
  `isAwsDocument`, `awsPromptRuleIssues`, `checkAwsDocument(doc, strict)`, `AI_STRICT_CODES`.
- AI output is strict: `validateAwsHierarchy` errors, plus its warnings
  `aws.service_bad_parent`, `aws.global_service_in_region`, `aws.vpc_service_outside_vpc`,
  plus the prompt rules checked here (unknown service, subnet outside a VPC, AZ or VPC outside a
  Region, data store in a public subnet, global service in a Region, a component inside an AWS
  container without a service id). When the hierarchy validator reports a code, its issues are
  used and the local rule of the same code is skipped.
- `sanitizeProposal` runs the strict check on the mapped (not yet laid out) diagram, so the server
  rejects such a reply and its one repair attempt carries the exact problem; the browser runs the
  same function. Catalogue entries decide a service's generic `kind` (with an issue note when the
  model's kind differed). Config values are cleaned like other text; config keys are a closed
  pattern in the schema.
- `proposalToDocument`: AWS proposals map to minor-6 documents with `group.kind`, `node.service`,
  `node.config`, `edge.step`, a deterministic seed grid and then `layoutAws`, the canonical
  validator and the strict AWS check (errors fail; warnings are returned). Typed containers are
  kept even when empty. Non-AWS proposals keep the layered layout and now emit minor 5 explicitly
  (they did before the lead raised `CANONICAL_SCHEMA_MINOR`; the existing test pins it).
- Changes: unknown service ids drop the operation (browser `sanitizeChangeProposal`, server
  `checkChangeAgainstContext`); AWS fields are applied by `previewChange`/`applyChange`; when the
  edited diagram uses AWS typing its minor is raised to 6 and, if components or containers were
  added or moved, `layoutAws` re-lays it out (with a warning). A change that introduces a strict
  AWS error is refused with `change.invalid`; problems the diagram already had are not counted.
  The proposal -> preview -> approval -> stale detection -> undo flow is unchanged.
- `documentFingerprint` covers `service`, `config` (sorted), `step` and group `kind`, appended
  only when present: fingerprints of documents without them are unchanged.
- `buildAssistantContext` sends `service`, and for typed containers `kind`, `parentId` and every
  ancestor container, so the model sees Region > VPC > AZ > subnet. Untyped contexts are unchanged.

## Prompt

`packages/llm-instructions/prompts/assistant/aws-architecture.md` (id `assistant-aws-architecture`,
1.0.0, about 5.6 KB). Selected by `selectAssistantGuidance` for `requirements`, `architecture`,
`alternatives` and `change` when the context already uses AWS typing or a front-matter keyword
occurs as a whole word in the input. The allowed container kinds and service ids are appended at
compose time from `GROUP_KINDS` and the catalogue. `meta.guidance` records it (absent otherwise).
Prompt manifest 1.6.0 -> 1.7.0 via `scripts/prompt-manifest.mjs --write`; the only prompt files
whose hashes changed are the new file and the manifest. `--check` passes.

## Evaluation

Instruction-flow cases for the golden architectures, aligned with `AWS_FIXTURE_TITLES`:
`aws-a-multi-az-ha`, `aws-b-three-tier`, `aws-c-serverless-api`, `aws-d-event-driven-orders`,
`aws-e-ecs-fargate-containers` in `evaluation/cases/`. Their references score 1 on every
dimension through the real pipeline (`prompts.test.ts`) and play along their arrows
(`animation-fidelity.test.ts`).

## Tests

- `packages/architecture-intelligence/test/assistant-aws.test.ts` (18): example reply to a valid
  AWS document (2 AZs, public/private subnets, ALB, two ASGs, RDS with `multiAz`), determinism,
  non-AWS unchanged, DB in public subnet, unknown and malformed service ids, subnet/AZ/global
  placement, generic boxes, config sanitising, alternatives, change with AWS service, stale
  detection on each AWS field, refused placements, typed `add_group`, context.
- `packages/llm-instructions/test/assistant-aws.test.ts` (12): guidance selection and vocabulary,
  requirements, the example request through `handleAssistantRequest` and the browser's
  `readAssistantResponse` + `sanitizeProposal` + `proposalToDocument` with `validateAwsHierarchy`
  clean, repair on a DB in a public subnet, unknown service, SVG/HTML/script stripping,
  alternatives, change proposal with an unknown service dropped, partial approval, stale detection.

## Known limitations

- The local placement rules use small fallback sets (data stores, global services) when a service
  has no catalogue entry; with the catalogue populated they follow its `category` and `placement`.
- A structural change re-runs `layoutAws`, which replaces manual positions in AWS diagrams.
- `package-lock.json` does not yet list `@archflow/aws-architecture` under
  `packages/architecture-intelligence` (lead-owned file; `npm install --package-lock-only` fixes it).
- No live evaluation was run.
- The server now loads `@archflow/aws-architecture` (through `architecture-intelligence`), so the
  Worker bundle includes the vendored icon data: about 1.0 MB uncompressed with prompt 1.7.0
  (`buildWorker({ write: false })`), well under the Workers size limit.
- Node loads that package directly in `npm run web:serve` and `npm run worker:build`. Two
  one-line fixes outside this phase's files were needed for that: the icon JSON import carries
  `with { type: "json" }` (`packages/aws-architecture/src/icons.ts`) and `Timeline` in
  `packages/aws-architecture/src/fixtures.ts` uses an explicit field instead of a TypeScript
  parameter property (not supported by Node's type stripping).
