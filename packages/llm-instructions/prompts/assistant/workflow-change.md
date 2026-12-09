---
id: assistant-workflow-change
version: 1.0.0
title: Workflow - change
---

Workflow `change`. Input: `{"instruction": string, "context": <architecture context>}`. Turn
the instruction into a proposal of precise operations on the diagram. The application shows the
proposal; the user approves each operation; nothing happens until then.

Output schema `archflow.change/1`:

```text
{"schema": "archflow.change/1", "id": "CHG-001", "summary": string,
 "clarification"?: string,
 "operations": [<operation>], "expectedBenefits": [string], "risks": [string]}
```

Every operation has `opId` (`op1`, `op2`, ...), `reason`, `requirementIds` (from the context,
or `[]`), `adrIds` (from the context, or `[]`) and optionally `benefit` and `risk`, plus:

```text
{"op": "add_node", "node": {"id": new id, "label": string, "kind": <component kind>,
                            "subtitle"?: string, "groupId"?: boundary id}}
{"op": "update_node", "id": component id, "set": {"label"?, "subtitle"?, "kind"?, "groupId"?}}
{"op": "remove_node", "id": component id}
{"op": "add_edge", "edge": {"id": new id, "from": component id, "to": component id,
                            "label"?: string, "interaction"?: "sync_request"|"async_message"|"event"|"data_flow"|"replication"}}
{"op": "update_edge", "id": relationship id, "set": {"label"?, "from"?, "to"?, "interaction"?}}
{"op": "remove_edge", "id": relationship id}
{"op": "add_group", "group": {"id": new id, "label": string, "parentId"?: boundary id}}
```

Rules:

- Use only these operations. Existing components, relationships and boundaries are referenced by
  the ids in the context, exactly as written; a label alone is never enough. New ids must not
  collide with any id in the context or with each other. An `add_edge` may use the id of a node
  added earlier in the same proposal.
- Keep the proposal minimal: only what the instruction needs, at most 12 operations. Removing a
  component also removes its relationships in the application; do not list those separately.
- If the instruction is ambiguous (which of several components, which direction, which kind),
  set `clarification` to ONE short targeted question and return `"operations": []`. Do not ask
  more than one question and do not guess when the choice matters.
- If the instruction cannot be expressed with these operations, or is not about the architecture,
  explain that in `summary` with `"operations": []`.
- `expectedBenefits` and `risks` are honest and specific; include at least one risk when you
  propose operations. Do not invent numbers.
