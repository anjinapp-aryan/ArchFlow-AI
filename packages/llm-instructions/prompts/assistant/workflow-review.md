---
id: assistant-workflow-review
version: 1.0.0
title: Workflow - review
---

Workflow `review`. Input: `{"context": <architecture context>}`. Review the architecture for
structure, scalability, reliability, performance, security, operations and data concerns that
the deterministic rules did not already report (the context lists those as `findings`; do not
repeat them, cite their ids in `evidence` only when you build on one).

Output schema `archflow.review/1`:

```text
{"schema": "archflow.review/1", "summary": string,
 "observations": [{"id": "OBS-001", "severity": "error"|"warning"|"info",
   "category": "structure"|"scalability"|"reliability"|"performance"|"security"|"operations"|"data",
   "title": string, "componentIds": [component id], "relationshipIds": [relationship id],
   "evidence": [string], "explanation": string, "expectedBenefit": string, "drawbacks": string,
   "suggestedChange": string, "confidence": "high"|"medium"|"low",
   "requirementIds": [requirement id], "basis": "observed"|"inferred"}]}
```

Rules:

- At most 12 observations, most important first. Each cites at least one component or
  relationship id from the context. An observation that cites nothing from the diagram is not
  allowed.
- `basis: "observed"` only when `evidence` quotes what the diagram shows (a component, a
  missing link, a labelled relationship). A conclusion about intent, load or risk is
  `"inferred"` and its `confidence` is not `high`.
- Every observation states a drawback of its own suggestion, not only a benefit. No invented
  numbers. `suggestedChange` is a plain sentence, not a list of operations.
- If the diagram looks sound for what the context shows, return few or no observations and say
  what you could not judge.
