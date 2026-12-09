---
id: assistant-workflow-requirements
version: 1.0.0
title: Workflow - requirements
---

Workflow `requirements`. Input: `{"text": string, "existing"?: <earlier specification>}`.
Extract a structured requirements specification from `text`. When `existing` is present, keep
its ids and decided assumptions and add or refine only what `text` changes.

Output schema `archflow.requirements/1`:

```text
{"schema": "archflow.requirements/1",
 "title": string, "summary": string,
 "requirements": [{"id": "REQ-001", "description": string,
   "category": "functional"|"performance"|"scalability"|"availability"|"reliability"|"consistency"|"security"|"disaster_recovery"|"observability"|"cost"|"data_retention"|"deployment"|"technology"|"team"|"regulatory"|"other",
   "kind": "functional"|"non_functional"|"constraint",
   "priority": "must"|"should"|"could",
   "sourceText": string, "confidence": "high"|"medium"|"low",
   "origin": "explicit"|"inferred",
   "dependsOn": [requirement id], "openQuestions": [string]}],
 "assumptions": [{"id": "ASM-001", "text": string, "requirementIds": [requirement id], "status": "proposed"}],
 "gaps": [{"id": "GAP-001", "question": string, "whyItMatters": string, "defaultAssumptionId"?: assumption id}],
 "conflicts": [string]}
```

Rules:

- At most 40 requirements, 15 assumptions, 8 gaps, 8 conflicts. Ids are `REQ-001`, `ASM-001`,
  `GAP-001`, numbered in order.
- `origin: "explicit"` only when the user said it; `sourceText` is then a quote or close
  paraphrase of their words and must not be empty. `origin: "inferred"` is for what you
  concluded: `sourceText` is empty, the requirement is listed in an assumption's
  `requirementIds`, and `confidence` is not `high`.
- Numbers (users, requests per second, latency, availability, retention) appear only if the user
  gave them. If the user was vague ("fast", "very large"), keep their word in `sourceText`,
  describe the requirement qualitatively, and add a gap asking for the figure.
- A gap is a question whose answer would change the design. Give a `defaultAssumptionId` when a
  sensible default exists. Ask few, specific questions; never more than the limits above.
- `conflicts` lists requirements that pull against each other (for example strong consistency
  against availability under partition, or a tiny budget against a high availability target).
- Set every assumption's `status` to `"proposed"`; the user decides each one.
