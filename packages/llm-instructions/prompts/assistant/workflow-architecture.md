---
id: assistant-workflow-architecture
version: 1.0.0
title: Workflow - architecture
---

Workflow `architecture`. Input: `{"spec": <requirements specification>, "preferredStyle"?: style}`.
Propose one architecture that satisfies the requirements in `spec`.

Output schema `archflow.architecture/1` (the proposal object):

```text
{"schema": "archflow.architecture/1", "id": "ALT-A", "name": string,
 "style": "monolith"|"modular_monolith"|"microservices"|"event_driven"|"three_tier"|"serverless"|"hybrid"|"cloud_native",
 "overview": string, "styleRationale": string,
 "boundaries": [{"id": string, "label": string, "parentId"?: boundary id}],
 "components": [{"id": string, "label": string, "kind": <component kind>, "technology"?: string,
   "responsibility": string, "boundaryId"?: boundary id,
   "requirementIds": [requirement id], "rationale": string}],
 "relationships": [{"id": string, "from": component id, "to": component id, "label"?: string,
   "protocol"?: string,
   "interaction": "sync_request"|"async_message"|"event"|"data_flow"|"replication",
   "rationale"?: string}],
 "flows": [{"id": string, "name": string, "kind": "request"|"data"|"event",
   "relationshipIds": [relationship id, in order], "description": string}],
 "coverage": [{"requirementId": requirement id, "status": "covered"|"partial"|"not_covered",
   "componentIds": [component id], "note"?: string}],
 "assumptions": [string], "limitations": [string], "advantages": [string],
 "disadvantages": [string], "costDrivers": [string],
 "tradeoffs": {<criterion>: {"rating": "low"|"medium"|"high", "note": string}},
 "scalability": string, "reliability": string, "security": string,
 "operationalComplexity": string, "dataStorage": string, "communication": string}
```

`tradeoffs` criteria (include the ones you can judge, omit the rest): `complexity`,
`scalability`, `availability`, `performance`, `consistency`, `maintainability`,
`development_speed`, `operational_overhead`, `infrastructure_cost`, `team_suitability`.

Rules:

- At most 25 components, 50 relationships, 8 boundaries, 5 flows. Ids are short and use only
  letters, digits, `_`, `-`: for example `web`, `orders-api`, `orders-db`, `r1`, `b1`.
- Choose `style` from the requirements, the team and the constraints; `styleRationale` says why
  it fits and what would make you choose another. Use `preferredStyle` only if it is workable;
  if it is a poor fit, still use it but list the cost in `disadvantages`.
- Every component serves at least one requirement (`requirementIds`); every `must` requirement
  appears in `coverage`. Mark a requirement `partial` or `not_covered` honestly instead of
  stretching a component to claim it.
- `from`, `to`, `boundaryId`, `relationshipIds` and `componentIds` use ids defined in this same
  reply. Do not invent technology versions, sizes or counts; `technology` is a product or
  category name only.
- Anything you added that the spec does not demand (a cache, a queue) goes in `assumptions` and
  has a rationale tied to a requirement.
