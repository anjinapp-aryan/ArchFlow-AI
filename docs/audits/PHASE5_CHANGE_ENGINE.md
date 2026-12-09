# Phase 5 change engine

Status: written 2026-12-09 from `packages/architecture-intelligence/src/assistant/change.ts`,
`fingerprint.ts`, `contracts.ts` and `apps/web/src/assistant-changes.ts`, `main.ts` (`assistantHost`).
Tests: `packages/architecture-intelligence/test/assistant-change.test.ts` (20 tests).

The change engine is the only way the assistant edits a diagram. A model never produces a new
document or a text patch: it produces a short list of closed, id-based operations. The engine
checks them, previews the result, and returns a new document. It is pure: the input document is
never mutated, and the caller writes the result through the editor, which is what makes undo work.

## 1. Operations

Seven operations, each a strict object (`ChangeOperationSchema`). Every operation also has an
`opId` (unique in the proposal), a `reason`, `requirementIds`, `adrIds` and optional `benefit` and
`risk`. At most 40 operations per proposal.

| `op` | Fields | Effect |
| --- | --- | --- |
| `add_node` | `node`: `id`, `label`, `kind`, optional `subtitle`, `groupId` | New component, 120 to 240 wide (from label length) and 60 high, provenance `format: text`, `ref: assistant:<id>`, `inferred: true`, evidence = the reason (cut to 200 characters). Placed by the engine. |
| `update_node` | `id`, `set`: any of `label`, `subtitle`, `kind`, `groupId` | Only these four fields can change. Position, size, provenance and everything else are kept. |
| `remove_node` | `id` | Removes the component and every relationship that touches it. |
| `add_edge` | `edge`: `id`, `from`, `to`, optional `label`, `interaction` | New connector: forward arrow, curved routing, provenance as for nodes. `async_message` and `event` are dashed async messages, `replication` is dotted, `data_flow` is a solid async message, `sync_request` (default) is a solid synchronous request. |
| `update_edge` | `id`, `set`: any of `label`, `from`, `to`, `interaction` | Changing an end drops the connector's anchors and waypoints so it is routed again. |
| `remove_edge` | `id` | Removes the connector. |
| `add_group` | `group`: `id`, `label`, optional `parentId` | New boundary. |

There is no `remove_group`. There is no operation that moves a node or edits geometry, styles,
the animation scenario or the story directly.

## 2. Pipeline

1. **Bind** (`bindProposal`). The app attaches `baseFingerprint`, the fingerprint of the document
   the model saw. The model never supplies it.
2. **Sanitise** (`sanitizeChangeProposal`). Each operation is re-parsed against the schema and
   simulated in order against a running picture of the diagram (which components, relationships
   and boundaries exist after the earlier surviving operations). Dropped, with an issue note:
   malformed operations, duplicate operation ids, unknown ids, new ids that collide with any id
   ever used (including ones removed earlier), unknown boundaries, self-loops, operations on
   components already removed, and updates that change nothing. This runs on the server (against
   the context) and again in the browser (against the real document).
3. **Fingerprint check** (`previewChange`). If the document's fingerprint differs from
   `baseFingerprint` the result is `change.stale`.
4. **Approval subset.** The user's ticked `opId`s (or `"all"`). Unknown ids are ignored with a
   warning. An empty subset is `change.empty`.
5. **Dependency check.** An operation that relies on something another operation of the same
   proposal adds (a relationship to a new component, a component in a new boundary, an update of
   a new component, and so on) needs that operation approved too, else `change.invalid` names
   the missing one. This lets a user approve part of a proposal without producing a dangling
   reference.
6. **Apply** to copies of nodes, edges and groups. New components are placed after all
   relationships are known: next to a connected neighbour (or a member of the same boundary), in a
   fixed order of candidate spots ring by ring, avoiding overlap with a margin of 20; with no
   neighbour, below the existing diagram; on an empty diagram at (40, 40). Deterministic and
   clamped to the canonical coordinate range.
7. **Repair the animation.** Scenario events that use a removed or rewired component or connector
   are dropped, together with events that depend on them (responses, retries, fallbacks,
   timeouts, recoveries); story chapters, captions, camera keyframes and highlights lose
   references to removed components and connectors. A warning says how many events were dropped.
8. **Validate** with the canonical validator. Problems in the animation that the edit caused are
   repaired by dropping the offending events (up to 25 rounds), and as a last resort the whole
   scenario or story, each with a warning. Problems in the diagram itself fail the change as
   `change.invalid` (for example when canonical limits would be exceeded).
9. **Reference check.** Phase 4 `validateArchitecture` runs before and after; any new error-level
   finding makes the change `change.invalid`.
10. **Result.** `after` document, a Phase 4 `compareArchitectures(before, after)` comparison, one
    summary line per operation (applied or not), and warnings.

Result codes: `change.stale`, `change.empty`, `change.invalid`.

## 3. The fingerprint

`documentFingerprint` hashes what the diagram means: ids, labels, subtitles, kinds, boundary
membership, connector ends, labels, direction, stroke and interaction, boundary labels and parents,
and the provenance identity of nodes (format, ref, type). Geometry, waypoints, anchors, the
scenario, the story and presentation are ignored. Dragging a node or editing the animation does
not invalidate a pending proposal; any semantic edit does. It is two interleaved 32-bit FNV-1a
hashes shown as 16 hex characters, for staleness detection only, not a security primitive.

## 4. Browser flow and safeguards

- `proposeChange` records the fingerprint of the document it sends and compares it when the reply
  arrives; if it differs, the proposal is discarded with a message (the lead's QA fix: a proposal
  is bound to the document the model saw, never to a later one).
- All operations start ticked; the preview recomputes after every tick; Approve is disabled when
  the preview fails, with the reason shown. A clarification question is shown with an answer box
  that re-asks with the answer appended.
- Approve calls `previewChange` again, then `AssistantHost.replaceDocument(after, label)`. The host
  refuses while a simulation is shown or a video is exporting, snapshots the editor, loads the
  document as ArchFlow JSON through the normal pipeline, and puts the old source back if the new
  document cannot be animated.
- Undo (button, "Undo this change", Ctrl+Z outside text fields) restores the snapshot, but only
  while the editor source still equals what the assistant last wrote; otherwise the undo stack is
  cleared and the user is told the source was edited after the last assistant change (the lead's
  QA fix: undo cannot restore an unrelated diagram).
- Rejecting ("Reject all") sets the session to rejected and changes nothing.

## 5. Guarantees pinned by tests

Adding nodes and edges with placement and defaults; async interaction mapping; updates limited to
allowed fields; rewiring drops anchors; node removal cascades to its edges; group creation and
membership; dropping of invalid references, duplicates and collisions; refusal of duplicate new ids
and operations on removed nodes; empty and nothing-approved results; stale after a semantic edit
but not after moving a node; partial approval and dependency violations; rejection is a no-op; the
input document is deep-equal after applying; scenario events and story references cleaned;
scenario events repaired after a rewire; `change.invalid` when canonical limits would be exceeded;
400 nodes handled in under a second.

## 6. Known limits

- No `remove_group`: boundaries a change leaves empty stay until the user removes them.
- Applying a change rewrites the editor source as ArchFlow JSON. A diagram that came from draw.io,
  Mermaid or another format continues from the JSON form (undo returns to the original source).
- Removing components can delete animation events and, rarely, the whole scenario or story; the
  warnings say so before approval because the preview runs first.
- New components are laid out by a simple deterministic placement, not a full re-layout; the user
  can move them afterwards.
