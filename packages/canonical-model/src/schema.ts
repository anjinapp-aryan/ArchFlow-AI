import * as z from "zod/mini";

/**
 * ArchFlow canonical model, version 1.
 *
 * Renderer-independent description of an architecture diagram plus an optional animation
 * scenario. It is plain JSON data. Anything an AI produces must fit this schema; there is no
 * field that carries code, expressions, URLs or file paths.
 *
 * Time is in integer-or-fractional milliseconds from scenario start. Geometry is in diagram
 * pixels (origin top-left, y down).
 */
export const CANONICAL_SCHEMA_ID = "archflow/canonical@1" as const;
/** Major version (breaking changes). Encoded in the `schema` string. */
export const CANONICAL_SCHEMA_MAJOR = 1;
/** Minor version (additive, backwards-compatible changes). Encoded in `schemaMinor`. */
export const CANONICAL_SCHEMA_MINOR = 6;

/** Hard limits: protect the engine and the browser from oversized/hostile input. */
export const LIMITS = {
  maxNodes: 500,
  maxEdges: 1500,
  maxGroups: 100,
  maxEvents: 5000,
  maxWaypoints: 32,
  maxLabelLength: 200,
  maxIdLength: 64,
  maxDurationMs: 600_000,
  maxChapters: 50,
  maxChapterItems: 40,
  maxRefs: 100,
  minNodeSize: 20,
  maxCoordinate: 100_000,
} as const;

const finite = z.number().check(z.refine((n) => Number.isFinite(n), "must be finite"));
const coord = finite.check(z.gte(-LIMITS.maxCoordinate), z.lte(LIMITS.maxCoordinate));
const ms = finite.check(z.gte(0), z.lte(LIMITS.maxDurationMs));

/** Identifier: letters, digits, `_`, `-`, `.`, `:`; no whitespace, no markup. */
export const IdSchema = z
  .string()
  .check(z.minLength(1), z.maxLength(LIMITS.maxIdLength), z.regex(/^[A-Za-z0-9_.:-]+$/));
const Label = z.string().check(z.maxLength(LIMITS.maxLabelLength));

export const NODE_KINDS = [
  "service",
  "client",
  "gateway",
  "balancer",
  "external",
  "user",
  "db",
  "queue",
  "cache",
  "document",
  "cloud",
  "decision",
] as const;
export const NODE_STATES = ["ok", "active", "busy", "warn", "down", "success", "disabled"] as const;
export const PACKET_VARIANTS = [
  "request",
  "response",
  "retry",
  "error",
  "success",
  "event",
  /** Health-check / monitoring probe (minor 2). Travels only along `monitoring` connectors. */
  "probe",
] as const;
export const ARROW_HEADS = ["triangle", "open", "diamond", "circle", "none"] as const;
export const STROKES = ["solid", "dashed", "dotted"] as const;
export const ROUTINGS = ["curved", "straight", "orthogonal"] as const;
/**
 * What a connector means (minor 2). Absent = inferred (see `edgeInteraction`):
 * - `sync_request`: caller waits for an answer (request/response).
 * - `async_message`: fire-and-forget message or event; nobody waits.
 * - `monitoring`: periodic probe (health check, heartbeat); never part of request routing.
 * - `response`: an explicit return path drawn as its own connector.
 */
export const INTERACTIONS = ["sync_request", "async_message", "monitoring", "response"] as const;
export const PACKET_SHAPES = ["capsule", "dot", "square", "diamond", "envelope", "arrow"] as const;
/** Sides of a node's frame a connector can be anchored to (minor 3). */
export const ANCHOR_SIDES = ["top", "right", "bottom", "left"] as const;

export const PointSchema = z.strictObject({ x: coord, y: coord });

const unit = finite.check(z.gte(0), z.lte(1));
/**
 * Where a connector attaches to a node (minor 3). `x`/`y` are normalised coordinates on the
 * node's frame (0..1 from its top-left corner, scaled with the node); `side` is the side of the
 * frame the point lies on, and the connector leaves/enters perpendicular to it. The point must
 * lie on that side: `left` x = 0, `right` x = 1, `top` y = 0, `bottom` y = 1 (validator error
 * `edge.anchor_off_side`). A corner belongs to whichever side `side` names.
 */
export const AnchorSchema = z.strictObject({ side: z.enum(ANCHOR_SIDES), x: unit, y: unit });

/** Source formats an element can be traced back to (minor 5). */
export const PROVENANCE_FORMATS = [
  "terraform",
  "kubernetes",
  "compose",
  "openapi",
  "drawio",
  "mermaid",
  "plantuml",
  "text",
  "cloudformation",
] as const;
/** Bounds of `provenance` (minor 5): evidence travels with the document, so it stays small. */
export const PROVENANCE_LIMITS = { maxAttrs: 40, maxAttrKey: 64, maxText: 200 } as const;
const ProvText = z.string().check(z.maxLength(PROVENANCE_LIMITS.maxText));
/**
 * Where a node or edge came from (minor 5, optional). Written by the infrastructure importers
 * (Terraform, Kubernetes, Docker Compose, OpenAPI) and read by architecture analysis
 * (understanding, comparison, validation, AI explanation). Never rendered. Plain data only:
 * `attrs` holds selected, already redacted configuration values as strings (secret values are
 * replaced by `[redacted]` before they reach the document).
 * - `ref`: stable source identity, e.g. `aws_lb.web`, `Deployment/shop/api`, `service:web`,
 *   `GET /users/{id}`. Comparison matches elements by `format` + `ref`.
 * - `type`: resource type or kind, e.g. `aws_lb`, `Deployment`, `compose.service`.
 * - `file` / `line`: location in the source (line is 1-based).
 * - `inferred`: true when the element is a conclusion (e.g. a relationship derived from an
 *   environment variable) rather than something the source states explicitly.
 * - `evidence`: short human-readable reason, e.g. `depends_on`, `env DATABASE_URL -> db`.
 */
export const ProvenanceSchema = z.strictObject({
  format: z.enum(PROVENANCE_FORMATS),
  ref: z.string().check(z.minLength(1), z.maxLength(PROVENANCE_LIMITS.maxText)),
  type: z.optional(z.string().check(z.maxLength(100))),
  file: z.optional(ProvText),
  line: z.optional(z.int().check(z.gte(1), z.lte(10_000_000))),
  inferred: z.optional(z.boolean()),
  evidence: z.optional(ProvText),
  attrs: z.optional(
    z
      .record(z.string().check(z.minLength(1), z.maxLength(PROVENANCE_LIMITS.maxAttrKey)), ProvText)
      .check(
        z.refine(
          (r) => Object.keys(r).length <= PROVENANCE_LIMITS.maxAttrs,
          `at most ${PROVENANCE_LIMITS.maxAttrs} attributes`,
        ),
      ),
  ),
});

/**
 * Typed infrastructure container kinds (minor 6). A group without `kind` is a plain group and
 * renders exactly as before minor 6. AWS kinds are real structural containers: their nesting is
 * checked by `@archflow/aws-architecture` (`validateAwsHierarchy`).
 */
export const GROUP_KINDS = [
  "aws.cloud",
  "aws.account",
  "aws.region",
  "aws.availability-zone",
  "aws.vpc",
  "aws.subnet.public",
  "aws.subnet.private",
  "aws.subnet.isolated",
  "aws.security-group",
  "aws.network-acl",
  "aws.auto-scaling-group",
  "aws.generic",
] as const;
export type GroupKind = (typeof GROUP_KINDS)[number];

/**
 * Typed service identifier (minor 6), e.g. `aws.ec2`, `aws.rds`, `aws.elb.alb`. A bounded
 * catalogue key, never a URL or a path: whether it names a known service is checked against the
 * catalogue in `@archflow/aws-architecture`, which also maps it to its official icon.
 */
export const ServiceIdSchema = z
  .string()
  .check(z.maxLength(64), z.regex(/^[a-z][a-z0-9]*(\.[a-z0-9][a-z0-9-]*)+$/));

/** Bounds of node `config` (minor 6): small, plain, displayed-and-analysed configuration. */
export const CONFIG_LIMITS = { maxEntries: 24, maxKey: 48, maxValue: 120 } as const;
/**
 * Optional component configuration (minor 6), e.g. `{ "multiAz": "true", "engine": "postgres" }`.
 * Plain strings only. Unlike `provenance.attrs` it is user/AI-authored design intent, read by
 * architecture checks and shown in the inspector.
 */
export const ConfigSchema = z
  .record(
    z
      .string()
      .check(z.minLength(1), z.maxLength(CONFIG_LIMITS.maxKey), z.regex(/^[A-Za-z0-9_.-]+$/)),
    z.string().check(z.maxLength(CONFIG_LIMITS.maxValue)),
  )
  .check(
    z.refine(
      (r) => Object.keys(r).length <= CONFIG_LIMITS.maxEntries,
      `at most ${CONFIG_LIMITS.maxEntries} entries`,
    ),
  );

export const NodeSchema = z.strictObject({
  id: IdSchema,
  label: Label,
  subtitle: z.optional(Label),
  kind: z._default(z.enum(NODE_KINDS), "service"),
  x: coord,
  y: coord,
  w: finite.check(z.gte(LIMITS.minNodeSize), z.lte(2000)),
  h: finite.check(z.gte(LIMITS.minNodeSize), z.lte(2000)),
  groupId: z.optional(IdSchema),
  /** Source evidence (minor 5). */
  provenance: z.optional(ProvenanceSchema),
  /** Typed service identifier, e.g. `aws.ec2` (minor 6). Rendered with its official icon. */
  service: z.optional(ServiceIdSchema),
  /** Component configuration (minor 6). */
  config: z.optional(ConfigSchema),
});

export const EdgeSchema = z.strictObject({
  id: IdSchema,
  from: IdSchema,
  to: IdSchema,
  label: z.optional(Label),
  /** Which ends carry an arrowhead. `forward` = at `to`. */
  direction: z._default(z.enum(["forward", "backward", "both", "none"]), "forward"),
  arrowHead: z._default(z.enum(ARROW_HEADS), "triangle"),
  stroke: z._default(z.enum(STROKES), "solid"),
  routing: z._default(z.enum(ROUTINGS), "curved"),
  /** Curvature offset (engine units); only meaningful for `curved`. */
  curve: z.optional(finite.check(z.gte(-1), z.lte(1))),
  waypoints: z.optional(z.array(PointSchema).check(z.maxLength(LIMITS.maxWaypoints))),
  /** Connector semantics (minor 2). */
  interaction: z.optional(z.enum(INTERACTIONS)),
  /** Label anchor: fraction along the drawn path (0..1) and perpendicular offset (minor 2). */
  labelPos: z.optional(finite.check(z.gte(0), z.lte(1))),
  labelOffset: z.optional(finite.check(z.gte(-200), z.lte(200))),
  /** Explicit attachment at the `from` node (minor 3). Absent = computed by the renderer. */
  fromAnchor: z.optional(AnchorSchema),
  /** Explicit attachment at the `to` node (minor 3). Absent = computed by the renderer. */
  toAnchor: z.optional(AnchorSchema),
  /** Source evidence (minor 5). */
  provenance: z.optional(ProvenanceSchema),
  /** Numbered traffic step shown as a badge on the connector, 1..99 (minor 6). */
  step: z.optional(z.int().check(z.gte(1), z.lte(99))),
});

/** Absolute rectangle (diagram pixels). Added in minor 1. */
export const FrameSchema = z.strictObject({
  x: coord,
  y: coord,
  w: finite.check(z.gt(0), z.lte(2 * LIMITS.maxCoordinate)),
  h: finite.check(z.gt(0), z.lte(2 * LIMITS.maxCoordinate)),
});

export const GroupSchema = z.strictObject({
  id: IdSchema,
  label: Label,
  parentId: z.optional(IdSchema),
  /** Container rectangle as drawn in the source diagram (minor 1, optional). */
  frame: z.optional(FrameSchema),
  /** Typed container kind (minor 6). Absent = plain group, rendered as before. */
  kind: z.optional(z.enum(GROUP_KINDS)),
});

export const DiagramSchema = z.strictObject({
  id: IdSchema,
  name: Label,
  description: z.optional(z.string().check(z.maxLength(2000))),
  background: z.optional(z.string().check(z.regex(/^#[0-9a-fA-F]{6}$/))),
  nodes: z.array(NodeSchema).check(z.maxLength(LIMITS.maxNodes)),
  edges: z.array(EdgeSchema).check(z.maxLength(LIMITS.maxEdges)),
  groups: z._default(z.array(GroupSchema).check(z.maxLength(LIMITS.maxGroups)), []),
});

const EventBase = {
  id: IdSchema,
  /** Start time (ms). */
  t: ms,
  /** Duration (ms). Must be > 0 (checked by the validator for a clear error code). */
  durationMs: ms,
  /** Logical flow this event belongs to; parallel flows overlap in time. */
  flowId: z.optional(IdSchema),
};

export const PacketEventSchema = z.strictObject({
  type: z.literal("packet"),
  ...EventBase,
  from: IdSchema,
  to: IdSchema,
  edgeId: z.optional(IdSchema),
  variant: z.enum(PACKET_VARIANTS),
  label: z.optional(Label),
  shape: z.optional(z.enum(PACKET_SHAPES)),
  /** 1..10 packets in a stream. */
  count: z.optional(z.int().check(z.gte(1), z.lte(10))),
  /** 1-based attempt number (first try = 1). A retry must be previous attempt + 1. */
  attempt: z.optional(z.int().check(z.gte(1), z.lte(50))),
  /** Packet this one answers (response/success/error). Endpoints must be reversed. */
  respondsTo: z.optional(IdSchema),
  /** Failed packet this one retries (variant `retry`). */
  retryOf: z.optional(IdSchema),
  /** Failed packet this one is a fallback for (same source, different destination). */
  fallbackOf: z.optional(IdSchema),
});

export const NodeStateEventSchema = z.strictObject({
  type: z.literal("node_state"),
  ...EventBase,
  nodeId: IdSchema,
  state: z.enum(NODE_STATES),
  label: z.optional(Label),
  /** Earlier failure state (down/warn/disabled) on the same node that this state recovers from. */
  recovers: z.optional(IdSchema),
});

export const TimeoutEventSchema = z.strictObject({
  type: z.literal("timeout"),
  ...EventBase,
  nodeId: IdSchema,
  /** Packet whose response this timeout is waiting for. */
  waitingFor: z.optional(IdSchema),
  label: z.optional(Label),
});

export const NoteEventSchema = z.strictObject({
  type: z.literal("note"),
  ...EventBase,
  text: z.string().check(z.maxLength(500)),
  x: coord,
  y: coord,
});

export const EventSchema = z.discriminatedUnion("type", [
  PacketEventSchema,
  NodeStateEventSchema,
  TimeoutEventSchema,
  NoteEventSchema,
]);

export const FlowSchema = z.strictObject({
  id: IdSchema,
  label: z.optional(Label),
  description: z.optional(z.string().check(z.maxLength(500))),
  /** Flow that spawned this one (e.g. a consumer flow spawned by a publish flow). */
  parentFlowId: z.optional(IdSchema),
});

export const ScenarioSchema = z.strictObject({
  id: IdSchema,
  name: z.optional(Label),
  /** Diagram this scenario animates; must equal `diagram.id` when present. */
  diagramId: z.optional(IdSchema),
  durationMs: finite.check(z.gte(1000), z.lte(LIMITS.maxDurationMs)),
  flows: z._default(z.array(FlowSchema).check(z.maxLength(200)), []),
  events: z.array(EventSchema).check(z.maxLength(LIMITS.maxEvents)),
});

/** Animation themes a document may ask for (the renderer-adapter defines how each one looks). */
export const PRESENTATION_THEMES = [
  "default",
  "light",
  "dark",
  "blueprint",
  "high-contrast",
  "midnight",
  "mono",
] as const;

/** How the animation is shown, never what it shows (minor 4). */
export const PresentationSchema = z.strictObject({
  theme: z.optional(z.enum(PRESENTATION_THEMES)),
  dimInactive: z.optional(z.boolean()),
});

// --- story (minor 4): chapters that explain the animation ---------------------------------------

const refs = z.optional(z.array(IdSchema).check(z.maxLength(LIMITS.maxRefs)));
const items = <T extends z.core.SomeType>(s: T) =>
  z.optional(z.array(s).check(z.maxLength(LIMITS.maxChapterItems)));
const span = finite.check(z.gte(100), z.lte(LIMITS.maxDurationMs));
const Text500 = z.string().check(z.maxLength(500));

export const CAPTION_POSITIONS = ["bottom", "top"] as const;

/** Text shown during part of a chapter; with `nodeId` it is a callout beside that component. */
export const CaptionSchema = z.strictObject({
  id: IdSchema,
  /** Start and length, relative to the chapter. */
  atMs: ms,
  durationMs: span,
  text: Text500,
  position: z.optional(z.enum(CAPTION_POSITIONS)),
  nodeId: z.optional(IdSchema),
});

/** From `atMs` the camera frames these elements; nothing listed = the whole diagram. */
export const CameraKeyframeSchema = z.strictObject({
  atMs: ms,
  nodes: refs,
  edges: refs,
  groupId: z.optional(IdSchema),
});

export const HighlightSchema = z.strictObject({
  atMs: ms,
  durationMs: span,
  nodes: refs,
  edges: refs,
});

export const ChapterSchema = z.strictObject({
  id: IdSchema,
  title: Label,
  description: z.optional(z.string().check(z.maxLength(2000))),
  /** Scenario time the chapter plays from; past the scenario's end its last instant is held. */
  fromMs: ms,
  /** Scenario time the animation is held at for the rest of the chapter. */
  toMs: z.optional(ms),
  durationMs: span,
  /** Components and connectors the chapter is about. */
  nodes: refs,
  edges: refs,
  captions: items(CaptionSchema),
  /** Absent = the camera frames the chapter's components and connectors. */
  camera: items(CameraKeyframeSchema),
  /** Absent = the chapter's components and connectors are outlined for the whole chapter. */
  highlights: items(HighlightSchema),
  /** Speaker notes only: never drawn, spoken or fetched. */
  narration: z.optional(z.string().check(z.maxLength(2000))),
});

export const StorySchema = z.strictObject({
  title: z.optional(Label),
  description: z.optional(z.string().check(z.maxLength(2000))),
  /** Default true. */
  showCaptions: z.optional(z.boolean()),
  /** In playing order. */
  chapters: z.array(ChapterSchema).check(z.maxLength(LIMITS.maxChapters)),
});

export const CanonicalDocumentSchema = z.strictObject({
  schema: z.literal(CANONICAL_SCHEMA_ID),
  /** Additive revision within the major version. Absent = 0. */
  schemaMinor: z._default(z.int().check(z.gte(0), z.lte(CANONICAL_SCHEMA_MINOR)), 0),
  diagram: DiagramSchema,
  scenario: z.optional(ScenarioSchema),
  /** Chosen look (minor 4). */
  presentation: z.optional(PresentationSchema),
  /** Chapters that explain the animation (minor 4); the engine never sees it. */
  story: z.optional(StorySchema),
});

export type Point = z.infer<typeof PointSchema>;
export type Anchor = z.infer<typeof AnchorSchema>;
export type AnchorSide = (typeof ANCHOR_SIDES)[number];
export type CanonicalNode = z.infer<typeof NodeSchema>;
export type CanonicalEdge = z.infer<typeof EdgeSchema>;
export type Interaction = (typeof INTERACTIONS)[number];

/**
 * Effective connector semantics: the explicit `interaction`, else dashed/dotted = asynchronous
 * (the behaviour before minor 2), else synchronous request.
 */
export function edgeInteraction(e: Pick<CanonicalEdge, "interaction" | "stroke">): Interaction {
  if (e.interaction !== undefined) return e.interaction;
  return e.stroke === "solid" ? "sync_request" : "async_message";
}
export type Frame = z.infer<typeof FrameSchema>;
export type CanonicalGroup = z.infer<typeof GroupSchema>;
export type CanonicalDiagram = z.infer<typeof DiagramSchema>;
export type CanonicalEvent = z.infer<typeof EventSchema>;
export type PacketEvent = z.infer<typeof PacketEventSchema>;
export type NodeStateEvent = z.infer<typeof NodeStateEventSchema>;
export type TimeoutEvent = z.infer<typeof TimeoutEventSchema>;
export type NoteEvent = z.infer<typeof NoteEventSchema>;
export type CanonicalScenario = z.infer<typeof ScenarioSchema>;
export type CanonicalDocument = z.infer<typeof CanonicalDocumentSchema>;
export type Provenance = z.infer<typeof ProvenanceSchema>;
export type ProvenanceFormat = (typeof PROVENANCE_FORMATS)[number];
export type PresentationThemeId = (typeof PRESENTATION_THEMES)[number];
export type Presentation = z.infer<typeof PresentationSchema>;
export type Story = z.infer<typeof StorySchema>;
export type Chapter = z.infer<typeof ChapterSchema>;
export type Caption = z.infer<typeof CaptionSchema>;
export type CameraKeyframe = z.infer<typeof CameraKeyframeSchema>;
export type StoryHighlight = z.infer<typeof HighlightSchema>;
