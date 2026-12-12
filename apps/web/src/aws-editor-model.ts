import {
  AWS_GROUP_PARENTS,
  AWS_GROUP_STYLES,
  AWS_LAYOUT,
  AWS_TILE,
  createAwsHierarchy,
  getService,
  layoutAws,
  validateAwsHierarchy,
  type AwsIssue,
} from "@archflow/aws-architecture";
import {
  CANONICAL_SCHEMA_ID,
  CANONICAL_SCHEMA_MINOR,
  CONFIG_LIMITS,
  LIMITS,
  validateCanonical,
  type CanonicalDocument,
  type CanonicalEdge,
  type CanonicalGroup,
  type CanonicalNode,
  type GroupKind,
  type Rect,
} from "@archflow/canonical-model";
import { findFreeSpot, rectOf, type Point } from "./aws-editor-hit.ts";

/**
 * Pure document mutations of the AWS visual editor. Every function takes a canonical document and
 * returns a NEW document (the input is never modified) or a rejection with a message for the
 * user. Nothing here touches the DOM, the network or a clock, so all of it is unit tested in Node.
 *
 * Every mutation ends in `finish`, which runs the same validators the pipeline runs:
 * `validateCanonical` (schema and structure) and `validateAwsHierarchy` (containers and service
 * placement). An edit is rejected when it introduces a schema error, an AWS error or a placement
 * warning that the document did not already have. Advisory warnings (`aws.single_az`,
 * `aws.typed_group_without_frame`) never reject an edit, so a VPC can be built up one zone at a
 * time.
 */

export type PaletteItem =
  | { readonly type: "service"; readonly serviceId: string }
  | { readonly type: "group"; readonly kind: GroupKind };

export type EditResult =
  { ok: true; doc: CanonicalDocument; id?: string } | { ok: false; message: string };

/** Placement warnings that reject an edit (everything else is advisory). */
const PLACEMENT_WARNINGS: ReadonlySet<string> = new Set([
  "aws.vpc_service_outside_vpc",
  "aws.global_service_in_region",
  "aws.regional_service_in_subnet",
  "aws.service_bad_parent",
]);

/** Default frame size of a new container, by kind (diagram pixels). */
export const DEFAULT_GROUP_SIZE: Readonly<Record<GroupKind, { w: number; h: number }>> = {
  "aws.cloud": { w: 920, h: 640 },
  "aws.account": { w: 840, h: 560 },
  "aws.region": { w: 760, h: 520 },
  "aws.vpc": { w: 600, h: 420 },
  "aws.availability-zone": { w: 280, h: 340 },
  "aws.subnet.public": { w: 240, h: 200 },
  "aws.subnet.private": { w: 240, h: 200 },
  "aws.subnet.isolated": { w: 240, h: 200 },
  "aws.network-acl": { w: 220, h: 180 },
  "aws.auto-scaling-group": { w: 220, h: 180 },
  "aws.security-group": { w: 200, h: 160 },
  "aws.generic": { w: 240, h: 160 },
};

const { pad: PAD, header: HEADER } = AWS_LAYOUT;
const MAX_COORD = LIMITS.maxCoordinate;
const clampCoord = (n: number): number => Math.min(MAX_COORD, Math.max(-MAX_COORD, Math.round(n)));

// ---- documents -------------------------------------------------------------------------------

/** An empty canonical document (not valid to animate until it has components). */
export function emptyDocument(name = "AWS architecture"): CanonicalDocument {
  return {
    schema: CANONICAL_SCHEMA_ID,
    schemaMinor: CANONICAL_SCHEMA_MINOR,
    diagram: { id: "aws-architecture", name, nodes: [], edges: [], groups: [] },
  };
}

/**
 * A small valid starting diagram: users on the internet side and an empty AWS Cloud with a
 * Region, ready for VPCs and services. Positions come from the AWS layout.
 */
export function starterDocument(name = "AWS architecture"): CanonicalDocument {
  const doc = emptyDocument(name);
  doc.diagram.groups = [
    { id: "cloud", label: "AWS Cloud", kind: "aws.cloud" },
    { id: "region", label: "Region", kind: "aws.region", parentId: "cloud" },
  ];
  doc.diagram.nodes = [serviceNode("users", "aws.general.users", "Users")];
  doc.diagram.nodes.push(serviceNode("s3", "aws.s3", "Amazon S3", "region"));
  doc.diagram.edges = [newEdge("users-s3", "users", "s3")];
  return layoutAws(doc);
}

/** Copy of `doc` without the generated scenario (the editor edits the architecture only). */
export function architectureOf(doc: CanonicalDocument): CanonicalDocument {
  const copy = structuredClone(doc);
  delete copy.scenario;
  return copy;
}

// ---- ids -------------------------------------------------------------------------------------

/** First unused id `<base>-<n>` over nodes, groups and edges (deterministic). */
export function uniqueId(doc: CanonicalDocument, base: string): string {
  const used = new Set<string>([
    ...doc.diagram.nodes.map((n) => n.id),
    ...doc.diagram.groups.map((g) => g.id),
    ...doc.diagram.edges.map((e) => e.id),
  ]);
  const stem =
    base
      .replace(/^aws\./, "")
      .replace(/[^A-Za-z0-9_:-]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 40) || "item";
  for (let n = 1; ; n++) {
    const id = `${stem}-${n}`;
    if (!used.has(id)) return id;
  }
}

// ---- builders --------------------------------------------------------------------------------

function serviceNode(
  id: string,
  serviceId: string,
  label?: string,
  groupId?: string,
): CanonicalNode {
  const entry = getService(serviceId);
  return {
    id,
    label: label ?? entry?.shortName ?? serviceId,
    kind: entry?.kind ?? "service",
    x: 0,
    y: 0,
    w: AWS_TILE.w,
    h: AWS_TILE.h,
    ...(groupId !== undefined ? { groupId } : {}),
    service: serviceId,
  };
}

function newEdge(id: string, from: string, to: string): CanonicalEdge {
  return {
    id,
    from,
    to,
    direction: "forward",
    arrowHead: "triangle",
    stroke: "solid",
    routing: "orthogonal",
    interaction: "sync_request",
  };
}

// ---- validation gate -------------------------------------------------------------------------

const signature = (i: AwsIssue): string => `${i.code}|${i.message}`;

/** AWS issues that block an edit: every error and every placement warning. */
function blockingIssues(doc: CanonicalDocument): AwsIssue[] {
  const v = validateAwsHierarchy(doc);
  return [...v.errors, ...v.warnings.filter((w) => PLACEMENT_WARNINGS.has(w.code))];
}

/**
 * Accept `after` only when it validates and introduces no AWS issue that `before` did not have.
 * `before` may be undefined (nothing to compare with: every blocking issue counts).
 */
export function finish(
  before: CanonicalDocument | undefined,
  after: CanonicalDocument,
): EditResult {
  const v = validateCanonical(after);
  if (!v.ok) {
    const first = v.errors[0];
    return { ok: false, message: `The change is not valid: ${first?.message ?? "unknown error"}` };
  }
  const known = new Set((before ? blockingIssues(before) : []).map(signature));
  const added = blockingIssues(after).filter((i) => !known.has(signature(i)));
  if (added.length > 0) return { ok: false, message: describeIssue(added[0]!, after) };
  return { ok: true, doc: after };
}

/** User-facing sentence for an AWS issue. */
export function describeIssue(issue: AwsIssue, doc: CanonicalDocument): string {
  const hint = (() => {
    const m = /\/diagram\/groups\/(\d+)\/parentId$/.exec(issue.path);
    const g = m ? doc.diagram.groups[Number(m[1])] : undefined;
    if (!g?.kind) return "";
    const allowed = AWS_GROUP_PARENTS[g.kind]
      .map((k) => (k === null ? "the top level" : AWS_GROUP_STYLES[k].name))
      .join(", ");
    return ` A ${AWS_GROUP_STYLES[g.kind].name} can only be placed in: ${allowed}.`;
  })();
  return `Not allowed here: ${issue.message}.${hint}`;
}

/** A rejection with a message for the user. */
function rejected(message: string): EditResult {
  return { ok: false, message };
}

// ---- placement checks ------------------------------------------------------------------------

/** Is the item allowed inside `parentId` (undefined = top level)? Never changes the document. */
export function checkPlacement(
  doc: CanonicalDocument,
  item: PaletteItem,
  parentId: string | undefined,
): { ok: true } | { ok: false; message: string } {
  const r = addItem(doc, item, { parentId, at: { x: 0, y: 0 }, dryRun: true });
  return r.ok ? { ok: true } : { ok: false, message: r.message };
}

export interface AddOptions {
  /** Container to drop into; undefined = top level. */
  parentId?: string | undefined;
  /** Where the centre of the new element goes (diagram pixels); default: first free spot. */
  at?: Point | undefined;
  label?: string;
  /** Validate only (placement is not searched, nothing is grown). */
  dryRun?: boolean;
}

/** Ids of everything in `doc` (nodes, groups, edges): the set `layoutAws` must keep. */
export const allIds = (doc: CanonicalDocument): Set<string> =>
  new Set([
    ...doc.diagram.nodes.map((n) => n.id),
    ...doc.diagram.groups.map((g) => g.id),
    ...doc.diagram.edges.map((e) => e.id),
  ]);

/** Grow container frames to contain their children without moving anything else. */
export function growFrames(doc: CanonicalDocument): CanonicalDocument {
  return layoutAws(doc, { keep: allIds(doc) });
}

/** Inner area of a frame where children may sit (below the header band). */
function innerArea(frame: Rect): Rect {
  return {
    x: frame.x + PAD,
    y: frame.y + HEADER,
    w: Math.max(1, frame.w - 2 * PAD),
    h: Math.max(1, frame.h - HEADER - PAD),
  };
}

/** Rectangles a new element in `parentId` must not overlap. */
function obstaclesIn(doc: CanonicalDocument, parentId: string | undefined, skip: string): Rect[] {
  const out: Rect[] = [];
  for (const n of doc.diagram.nodes) if (n.id !== skip) out.push(rectOf(n));
  for (const g of doc.diagram.groups)
    if (g.id !== skip && g.parentId === parentId && g.frame) out.push(g.frame);
  return out;
}

/**
 * Add a palette item. A service becomes a node with its catalogue label and default size; a
 * container becomes a group with a frame. The element is placed at `at` (clamped into the target
 * container, moved to the nearest free spot) and the container frames grow to contain it.
 */
export function addItem(
  doc: CanonicalDocument,
  item: PaletteItem,
  options: AddOptions = {},
): EditResult {
  const parentId = options.parentId;
  if (parentId !== undefined && !doc.diagram.groups.some((g) => g.id === parentId))
    return rejected("The target container does not exist.");
  if (item.type === "service" && !getService(item.serviceId))
    return rejected(`Unknown AWS service "${item.serviceId}".`);

  const next = structuredClone(doc);
  const id = uniqueId(next, item.type === "service" ? item.serviceId : item.kind);
  const parent =
    parentId === undefined ? undefined : next.diagram.groups.find((g) => g.id === parentId);
  const size =
    item.type === "service" ? { w: AWS_TILE.w, h: AWS_TILE.h } : DEFAULT_GROUP_SIZE[item.kind];

  let topLeft: Point = { x: 0, y: 0 };
  if (options.dryRun !== true) {
    const area = parent?.frame ? innerArea(parent.frame) : undefined;
    const want: Point = options.at
      ? { x: options.at.x - size.w / 2, y: options.at.y - size.h / 2 }
      : area
        ? { x: area.x, y: area.y }
        : { x: 0, y: 0 };
    topLeft = findFreeSpot(size, want, obstaclesIn(next, parentId, id), area);
  }
  const x = clampCoord(topLeft.x);
  const y = clampCoord(topLeft.y);

  if (item.type === "service") {
    const node = serviceNode(id, item.serviceId, options.label, parentId);
    node.x = x;
    node.y = y;
    next.diagram.nodes.push(node);
  } else {
    const style = AWS_GROUP_STYLES[item.kind];
    const g: CanonicalGroup = {
      id,
      label: options.label ?? style.name,
      kind: item.kind,
      ...(parentId !== undefined ? { parentId } : {}),
      frame: { x, y, w: size.w, h: size.h },
    };
    next.diagram.groups.push(g);
  }
  const checked = finish(doc, next);
  if (!checked.ok) return checked;
  if (options.dryRun === true) return { ok: true, doc: checked.doc, id };
  const grown = finish(doc, growFrames(checked.doc));
  return { ok: true, doc: grown.ok ? grown.doc : checked.doc, id };
}

// ---- moving, re-parenting ---------------------------------------------------------------------

/** Group ids at or below `groupId`. */
function groupSubtree(doc: CanonicalDocument, groupId: string): Set<string> {
  const out = new Set<string>([groupId]);
  let grew = true;
  while (grew) {
    grew = false;
    for (const g of doc.diagram.groups)
      if (g.parentId !== undefined && out.has(g.parentId) && !out.has(g.id)) {
        out.add(g.id);
        grew = true;
      }
  }
  return out;
}

/** Element ids at or below a group: its subgroups and the nodes in them. */
export function subtreeIds(doc: CanonicalDocument, groupId: string): Set<string> {
  const groups = groupSubtree(doc, groupId);
  const out = new Set<string>(groups);
  for (const n of doc.diagram.nodes)
    if (n.groupId !== undefined && groups.has(n.groupId)) out.add(n.id);
  return out;
}

/** Translate a node or a whole container (frame, subgroups, nodes, waypoints) by (dx, dy). */
export function translate(
  doc: CanonicalDocument,
  id: string,
  dx: number,
  dy: number,
): CanonicalDocument {
  const next = structuredClone(doc);
  const moved = new Set<string>();
  const node = next.diagram.nodes.find((n) => n.id === id);
  if (node) moved.add(node.id);
  else if (next.diagram.groups.some((g) => g.id === id))
    for (const m of subtreeIds(next, id)) moved.add(m);
  if (moved.size === 0) return next;
  const shift = (v: number, d: number): number => clampCoord(v + d);
  for (const n of next.diagram.nodes)
    if (moved.has(n.id)) {
      n.x = shift(n.x, dx);
      n.y = shift(n.y, dy);
    }
  for (const g of next.diagram.groups)
    if (moved.has(g.id) && g.frame) {
      g.frame.x = shift(g.frame.x, dx);
      g.frame.y = shift(g.frame.y, dy);
    }
  for (const e of next.diagram.edges)
    if (e.waypoints && moved.has(e.from) && moved.has(e.to))
      e.waypoints = e.waypoints.map((p) => ({ x: shift(p.x, dx), y: shift(p.y, dy) }));
  return next;
}

/** Can group `id` take `parentId` as parent without a cycle? */
function wouldCycle(doc: CanonicalDocument, id: string, parentId: string | undefined): boolean {
  return parentId !== undefined && groupSubtree(doc, id).has(parentId);
}

/**
 * Move an element by (dx, dy), optionally into another container (`parentId` as a key present
 * means re-parent, `undefined` = top level). Connector routing of moved elements is dropped to
 * the automatic routing only when it has waypoints that no longer fit; frames grow as needed.
 */
export function moveElement(
  doc: CanonicalDocument,
  id: string,
  dx: number,
  dy: number,
  reparent?: { parentId: string | undefined },
): EditResult {
  const isNode = doc.diagram.nodes.some((n) => n.id === id);
  const isGroup = doc.diagram.groups.some((g) => g.id === id);
  if (!isNode && !isGroup) return rejected("That element no longer exists.");
  let next = translate(doc, id, dx, dy);
  if (reparent) {
    const p = reparent.parentId;
    if (p !== undefined && !next.diagram.groups.some((g) => g.id === p))
      return rejected("The target container does not exist.");
    if (isGroup && wouldCycle(next, id, p))
      return rejected("A container cannot be placed inside itself.");
    for (const n of next.diagram.nodes)
      if (n.id === id) {
        if (p === undefined) delete n.groupId;
        else n.groupId = p;
      }
    for (const g of next.diagram.groups)
      if (g.id === id) {
        if (p === undefined) delete g.parentId;
        else g.parentId = p;
      }
  }
  const checked = finish(doc, next);
  if (!checked.ok) return checked;
  next = growFrames(checked.doc);
  const grown = finish(doc, next);
  return grown.ok ? { ok: true, doc: grown.doc, id } : checked;
}

/**
 * Move an element into another container (`parentId`, undefined = top level), to the nearest
 * free spot inside it. Used by the inspector's container field; the same placement rules as a
 * drop apply.
 */
export function moveToContainer(
  doc: CanonicalDocument,
  id: string,
  parentId: string | undefined,
): EditResult {
  const node = doc.diagram.nodes.find((n) => n.id === id);
  const group = doc.diagram.groups.find((g) => g.id === id);
  const rect = node ? rectOf(node) : group?.frame;
  if (!rect) return rejected("That element has no position.");
  const parent =
    parentId === undefined ? undefined : doc.diagram.groups.find((g) => g.id === parentId);
  if (parentId !== undefined && !parent) return rejected("The target container does not exist.");
  const area = parent?.frame ? innerArea(parent.frame) : undefined;
  const skip = group ? subtreeIds(doc, id) : new Set([id]);
  const obstacles: Rect[] = [];
  for (const n of doc.diagram.nodes) if (!skip.has(n.id)) obstacles.push(rectOf(n));
  for (const g of doc.diagram.groups)
    if (!skip.has(g.id) && g.parentId === parentId && g.frame) obstacles.push(g.frame);
  const want = area ? { x: area.x, y: area.y } : { x: rect.x, y: rect.y };
  const spot = findFreeSpot(rect, want, obstacles, area);
  return moveElement(doc, id, spot.x - rect.x, spot.y - rect.y, { parentId });
}

/** Place an element's top-left corner at an absolute position (inspector X/Y fields). */
export function setPosition(doc: CanonicalDocument, id: string, x: number, y: number): EditResult {
  const node = doc.diagram.nodes.find((n) => n.id === id);
  const group = doc.diagram.groups.find((g) => g.id === id);
  const at = node
    ? { x: node.x, y: node.y }
    : group?.frame
      ? { x: group.frame.x, y: group.frame.y }
      : undefined;
  if (!at) return rejected("That element has no position.");
  if (!Number.isFinite(x) || !Number.isFinite(y)) return rejected("Enter numbers for X and Y.");
  return moveElement(doc, id, clampCoord(x) - at.x, clampCoord(y) - at.y);
}

// ---- properties ------------------------------------------------------------------------------

export interface NodePatch {
  label?: string;
  subtitle?: string;
  service?: string;
}

/** Change label, subtitle or service of a node. An empty subtitle removes it. */
export function updateNode(doc: CanonicalDocument, id: string, patch: NodePatch): EditResult {
  const next = structuredClone(doc);
  const n = next.diagram.nodes.find((x) => x.id === id);
  if (!n) return rejected("That component no longer exists.");
  if (patch.label !== undefined) {
    if (patch.label.trim() === "") return rejected("A component needs a label.");
    n.label = patch.label.trim().slice(0, LIMITS.maxLabelLength);
  }
  if (patch.subtitle !== undefined) {
    if (patch.subtitle.trim() === "") delete n.subtitle;
    else n.subtitle = patch.subtitle.trim().slice(0, LIMITS.maxLabelLength);
  }
  if (patch.service !== undefined) {
    const entry = getService(patch.service);
    if (!entry) return rejected(`Unknown AWS service "${patch.service}".`);
    n.service = entry.id;
    n.kind = entry.kind;
  }
  return finish(doc, next);
}

export interface GroupPatch {
  label?: string;
  kind?: GroupKind;
}

/** Change label or container kind of a group; the new kind must fit its parent and contents. */
export function updateGroup(doc: CanonicalDocument, id: string, patch: GroupPatch): EditResult {
  const next = structuredClone(doc);
  const g = next.diagram.groups.find((x) => x.id === id);
  if (!g) return rejected("That container no longer exists.");
  if (patch.label !== undefined) {
    if (patch.label.trim() === "") return rejected("A container needs a label.");
    g.label = patch.label.trim().slice(0, LIMITS.maxLabelLength);
  }
  if (patch.kind !== undefined) g.kind = patch.kind;
  return finish(doc, next);
}

export interface ConfigCheck {
  ok: boolean;
  /** One message per problem, naming the offending key. */
  errors: string[];
  config: Record<string, string>;
}

const CONFIG_KEY = /^[A-Za-z0-9_.-]+$/;
/** Keys that would reach the object prototype; refused with a message instead of being dropped. */
const RESERVED_KEYS = new Set(["__proto__", "constructor", "prototype"]);

/** Check key/value rows against `CONFIG_LIMITS` and the key syntax; empty rows are skipped. */
export function checkConfigEntries(entries: readonly (readonly [string, string])[]): ConfigCheck {
  const errors: string[] = [];
  const config: Record<string, string> = {};
  for (const [rawKey, value] of entries) {
    const key = rawKey.trim();
    if (key === "" && value === "") continue;
    if (key === "") errors.push("A setting needs a key.");
    else if (key.length > CONFIG_LIMITS.maxKey)
      errors.push(
        `Key "${key.slice(0, 12)}..." is longer than ${CONFIG_LIMITS.maxKey} characters.`,
      );
    else if (RESERVED_KEYS.has(key))
      errors.push(`Key "${key}" is reserved and cannot be used as a setting name.`);
    else if (!CONFIG_KEY.test(key))
      errors.push(`Key "${key}" may only use letters, digits, "_", "." and "-".`);
    else if (Object.prototype.hasOwnProperty.call(config, key))
      errors.push(`Key "${key}" is used twice.`);
    else if (value.length > CONFIG_LIMITS.maxValue)
      errors.push(`The value of "${key}" is longer than ${CONFIG_LIMITS.maxValue} characters.`);
    else config[key] = value;
  }
  if (Object.keys(config).length > CONFIG_LIMITS.maxEntries)
    errors.push(`At most ${CONFIG_LIMITS.maxEntries} settings are allowed.`);
  return { ok: errors.length === 0, errors, config };
}

/** Replace a node's configuration. An empty list removes it. */
export function setConfig(
  doc: CanonicalDocument,
  id: string,
  entries: readonly (readonly [string, string])[],
): EditResult {
  const c = checkConfigEntries(entries);
  if (!c.ok) return rejected(c.errors[0]!);
  const next = structuredClone(doc);
  const n = next.diagram.nodes.find((x) => x.id === id);
  if (!n) return rejected("That component no longer exists.");
  if (Object.keys(c.config).length === 0) delete n.config;
  else n.config = c.config;
  return finish(doc, next);
}

export interface EdgePatch {
  label?: string;
  /** Traffic step badge 1..99; null removes it. */
  step?: number | null;
}

/** Change the label or the numbered step of a connector. An empty label removes it. */
export function updateEdge(doc: CanonicalDocument, id: string, patch: EdgePatch): EditResult {
  const next = structuredClone(doc);
  const e = next.diagram.edges.find((x) => x.id === id);
  if (!e) return rejected("That connector no longer exists.");
  if (patch.label !== undefined) {
    if (patch.label.trim() === "") delete e.label;
    else e.label = patch.label.trim().slice(0, LIMITS.maxLabelLength);
  }
  if (patch.step !== undefined) {
    if (patch.step === null) delete e.step;
    else if (!Number.isInteger(patch.step) || patch.step < 1 || patch.step > 99)
      return rejected("A step is a whole number from 1 to 99.");
    else e.step = patch.step;
  }
  return finish(doc, next);
}

// ---- connectors ------------------------------------------------------------------------------

/** Add a connector `from` -> `to`. The interaction follows the target service (queues are async). */
export function connect(
  doc: CanonicalDocument,
  from: string,
  to: string,
  label?: string,
): EditResult {
  const nodes = doc.diagram.nodes;
  const a = nodes.find((n) => n.id === from);
  const b = nodes.find((n) => n.id === to);
  if (!a || !b) return rejected("Connectors join two components.");
  if (from === to) return rejected("A component cannot connect to itself.");
  if (doc.diagram.edges.some((e) => e.from === from && e.to === to))
    return rejected(`${a.label} is already connected to ${b.label}.`);
  const next = structuredClone(doc);
  const e = newEdge(uniqueId(next, `${from}-${to}`), from, to);
  const target = b.service ? getService(b.service) : undefined;
  if (target?.inbound === "async_message") {
    e.interaction = "async_message";
    e.stroke = "dashed";
  }
  if (label !== undefined && label.trim() !== "")
    e.label = label.trim().slice(0, LIMITS.maxLabelLength);
  next.diagram.edges.push(e);
  const checked = finish(doc, next);
  return checked.ok ? { ok: true, doc: checked.doc, id: e.id } : checked;
}

// ---- deleting --------------------------------------------------------------------------------

/**
 * Delete a node (with its connectors), a connector, or a container. Deleting a container keeps
 * its contents: its children move up to its parent (or the top level).
 */
export function deleteElement(doc: CanonicalDocument, id: string): EditResult {
  const next = structuredClone(doc);
  const g = next.diagram.groups.find((x) => x.id === id);
  if (next.diagram.nodes.some((n) => n.id === id)) {
    next.diagram.nodes = next.diagram.nodes.filter((n) => n.id !== id);
    next.diagram.edges = next.diagram.edges.filter((e) => e.from !== id && e.to !== id);
  } else if (g) {
    for (const c of next.diagram.groups)
      if (c.parentId === id) {
        if (g.parentId === undefined) delete c.parentId;
        else c.parentId = g.parentId;
      }
    for (const n of next.diagram.nodes)
      if (n.groupId === id) {
        if (g.parentId === undefined) delete n.groupId;
        else n.groupId = g.parentId;
      }
    next.diagram.groups = next.diagram.groups.filter((x) => x.id !== id);
  } else if (next.diagram.edges.some((e) => e.id === id)) {
    next.diagram.edges = next.diagram.edges.filter((e) => e.id !== id);
  } else return rejected("That element no longer exists.");
  return finish(doc, next);
}

// ---- layout ----------------------------------------------------------------------------------

/**
 * Re-run the AWS reference layout. Ids in `pinned` keep their geometry (manual overrides); with
 * an empty set everything is laid out again. Pinned ids that no longer exist are ignored.
 */
export function autoLayout(doc: CanonicalDocument, pinned: ReadonlySet<string>): EditResult {
  const keep = new Set([...pinned].filter((id) => allIds(doc).has(id)));
  return finish(doc, layoutAws(doc, { keep }));
}

/** Drop pinned ids that are no longer in the document. */
export function prunePinned(doc: CanonicalDocument, pinned: ReadonlySet<string>): Set<string> {
  const ids = allIds(doc);
  return new Set([...pinned].filter((id) => ids.has(id)));
}

// ---- outline ---------------------------------------------------------------------------------

export interface OutlineEntry {
  type: "node" | "group" | "edge";
  id: string;
  label: string;
  depth: number;
}

/** Elements in container order for the keyboard-accessible outline list. */
export function outline(doc: CanonicalDocument): OutlineEntry[] {
  const h = createAwsHierarchy(doc);
  const out: OutlineEntry[] = [];
  const walk = (parent: string | undefined, depth: number): void => {
    const kids = h.children(parent);
    for (const g of kids.groups) {
      out.push({ type: "group", id: g.id, label: g.label, depth });
      walk(g.id, depth + 1);
    }
    for (const n of kids.nodes) out.push({ type: "node", id: n.id, label: n.label, depth });
  };
  walk(undefined, 0);
  for (const e of doc.diagram.edges) {
    const a = doc.diagram.nodes.find((n) => n.id === e.from)?.label ?? e.from;
    const b = doc.diagram.nodes.find((n) => n.id === e.to)?.label ?? e.to;
    out.push({ type: "edge", id: e.id, label: `${a} to ${b}`, depth: 0 });
  }
  return out;
}
