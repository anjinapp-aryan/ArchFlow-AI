---
id: assistant-workflow-alternatives
version: 1.0.0
title: Workflow - alternatives
---

Workflow `alternatives`. Input: `{"spec": <requirements specification>, "count"?: 2|3}`.
Propose `count` (default 2) architectures and recommend one. Keep every alternative compact.

Output schema `archflow.alternatives/1`:

```text
{"schema": "archflow.alternatives/1",
 "alternatives": [<architecture proposal, exactly as in the architecture workflow,
                   with "schema": "archflow.architecture/1" and ids "ALT-A", "ALT-B", "ALT-C">],
 "recommendation": {"alternativeId": proposal id, "why": string, "sacrifices": string,
   "keyAssumptions": [string], "betterAlternativeWhen": [string]}}
```

Each proposal has the same fields as in the architecture workflow: `schema`, `id`, `name`,
`style`, `overview`, `styleRationale`, `boundaries`, `components`, `relationships`, `flows`,
`coverage`, `assumptions`, `limitations`, `advantages`, `disadvantages`, `costDrivers`,
`tradeoffs`, `scalability`, `reliability`, `security`, `operationalComplexity`, `dataStorage`,
`communication`.

Rules:

- The alternatives must differ meaningfully: a different architecture style, or a clearly
  different decomposition, data store or communication approach. Do not return one design three
  times with renamed boxes, and do not pad with a deliberately weak straw man.
- At most 12 components and 20 relationships per alternative, one flow each, tradeoffs with short
  notes. Component and relationship ids are unique within each alternative.
- Rate each alternative on the same criteria so they can be compared side by side.
- Recommend exactly one alternative. `why` ties the choice to the requirements; `sacrifices`
  names what you give up; `betterAlternativeWhen` says which changed requirement would make
  another alternative the better choice. Do not recommend microservices unless the requirements
  justify its operational cost.
- Never use invented numbers for cost or performance; compare qualitatively.
