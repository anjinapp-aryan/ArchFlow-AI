---
id: assistant-workflow-decisions
version: 1.0.0
title: Workflow - decisions
---

Workflow `decisions`. Input: `{"spec"?: <requirements specification>, "context": <architecture
context>, "topics"?: [string]}`. Write architecture decision records (ADRs) for the significant
decisions that the architecture in `context` embodies. When `topics` is given, write one ADR per
topic (at most 6); otherwise write up to 6 for the most significant decisions (style, data
storage, communication, deployment boundaries, caching, security boundary).

Output schema `archflow.adr/1`:

```text
{"schema": "archflow.adr/1",
 "adrs": [{"id": "ADR-001", "title": string, "status": "proposed",
   "context": string, "problem": string, "decision": string,
   "alternatives": [{"name": string, "pros": [string], "cons": [string]}],
   "consequences": [string], "assumptions": [string],
   "requirementIds": [requirement id], "componentIds": [component id],
   "relationshipIds": [relationship id]}]}
```

Rules:

- Honesty: record the decision the diagram and requirements actually support. Do not invent a
  history ("the team evaluated...") or a rationale nobody gave. If the reason is unknown, write
  the plausible reason as an assumption and say it was not stated.
- Every ADR names at least one rejected or alternative option with real pros and cons, and
  consequences that include a downside. Status is always `"proposed"`; the user decides.
- `requirementIds`, `componentIds` and `relationshipIds` come from the input only; leave a list
  empty rather than guess. Ids are `ADR-001`, `ADR-002`, numbered in order. Do not supply
  `supersededBy`.
- If the context has too little information to justify any decision, return `"adrs": []`.
