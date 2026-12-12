import { parseCanonical, type CanonicalDocument } from "@archflow/canonical-model";
import {
  AwsLayoutError,
  createAwsHierarchy,
  isSubnetKind,
  layoutAws,
  validateAwsHierarchy,
} from "@archflow/aws-architecture";
import {
  detectInfraFormat,
  importCompose,
  importDrawio,
  importKubernetes,
  importMermaid,
  importOpenApi,
  importPlantUml,
  importTerraform,
  importTerraformFiles,
  loadAwsImporter,
  needsAwsImporter,
  type ImportIssue,
  type ImportResult,
} from "@archflow/diagram-importers";
import {
  hasTypedContent,
  serializeEngineDocument,
  toEngineDocument,
  type ThemeId,
  type TitleMeasurer,
} from "@archflow/renderer-adapter";
import { serviceSurfaces, type AwsStyleChoice } from "./aws-render.ts";
import {
  parseDescription,
  synthesizeScenario,
  type FailureSpec,
  type SynthesisOptions,
} from "@archflow/scenario-synthesizer";

/**
 * Pure application pipeline (no DOM): source text -> canonical document -> scenario -> engine
 * document JSON. Everything the UI shows comes from here, so it is tested in Node.
 */

export type SourceKind =
  | "text"
  | "mermaid"
  | "drawio"
  | "plantuml"
  | "json"
  | "terraform"
  | "kubernetes"
  | "compose"
  | "openapi"
  | "cloudformation";

/** Infrastructure and API sources (Phase 4): imported with provenance, analysed in Analyze. */
export const INFRA_KINDS = [
  "terraform",
  "kubernetes",
  "compose",
  "openapi",
  "cloudformation",
] as const;
export type InfraKind = (typeof INFRA_KINDS)[number];
export const isInfraKind = (k: SourceKind): k is InfraKind =>
  (INFRA_KINDS as readonly string[]).includes(k);

/** Where the source came from: the file name is recorded in provenance (`file`). */
export interface SourceInput {
  fileName?: string;
}

/**
 * Several Terraform files are kept in the one editor, each after a marker line
 * `# archflow-file: <name>`; `splitTerraformFiles` turns the text back into the files (line
 * numbers in provenance are then those of each file). Text without markers is one file.
 */
export const TF_FILE_MARKER = "# archflow-file: ";
export function joinTerraformFiles(files: readonly { name: string; text: string }[]): string {
  if (files.length === 1) return files[0]!.text;
  return files.map((f) => `${TF_FILE_MARKER}${f.name}\n${f.text.replace(/\n?$/, "\n")}`).join("\n");
}
export function splitTerraformFiles(text: string): { name: string; text: string }[] | undefined {
  if (!text.startsWith(TF_FILE_MARKER)) return undefined;
  const out: { name: string; text: string }[] = [];
  for (const chunk of text.split(/^# archflow-file: /m)) {
    if (!chunk) continue;
    const nl = chunk.indexOf("\n");
    const name = (nl < 0 ? chunk : chunk.slice(0, nl)).trim() || `file${out.length + 1}.tf`;
    out.push({ name, text: nl < 0 ? "" : chunk.slice(nl + 1).replace(/\n+$/, "") + "\n" });
  }
  return out;
}

export interface Issue {
  level: "error" | "warning" | "info";
  code: string;
  message: string;
  source?: string;
}

export interface UserScenarioOptions {
  /** Generate a scenario even when the source already contains one (sequence diagrams, JSON). */
  regenerate?: boolean;
  entry?: string;
  failure?: FailureSpec;
}

export interface Prepared {
  ok: true;
  /** Diagram as imported (no generated scenario). */
  diagram: CanonicalDocument;
  /** Diagram + the scenario actually played. */
  document: CanonicalDocument;
  scenarioOrigin: "source" | "generated";
  engineJson: string;
  issues: Issue[];
  /** Options derived from the source (text directives), shown as defaults in the UI. */
  sourceOptions: SynthesisOptions;
}
export type PrepareResult = Prepared | { ok: false; issues: Issue[] };

const warn = (i: ImportIssue | { code: string; message: string }): Issue => ({
  level: i.code.startsWith("info.") ? "info" : "warning",
  code: i.code,
  message: i.message,
  ...("source" in i && i.source !== undefined ? { source: i.source } : {}),
});
const err = (i: { code: string; message: string; source?: string; path?: string }): Issue => ({
  level: "error",
  code: i.code,
  message: i.message,
  ...(i.source !== undefined
    ? { source: i.source }
    : i.path !== undefined
      ? { source: i.path }
      : {}),
});

/** Guess the kind of pasted/opened content. */
export function detectKind(text: string, fileName?: string): SourceKind {
  // infrastructure first: `.tf.json`, OpenAPI JSON and compose.yaml are not canonical JSON/draw.io
  if (text.startsWith(TF_FILE_MARKER)) return "terraform";
  // a saved ArchFlow document mentions its source format in provenance: it is still ArchFlow JSON
  if (/^\s*\{\s*"schema"\s*:\s*"archflow\/canonical@/.test(text.slice(0, 200))) return "json";
  const infra = detectInfraFormat(text, fileName);
  if (infra) return infra;
  const ext = fileName?.toLowerCase().split(".").pop();
  if (ext === "json") return "json";
  if (ext === "drawio" || ext === "xml" || ext === "dio" || ext === "svg") return "drawio";
  if (ext === "mmd" || ext === "mermaid") return "mermaid";
  if (ext === "puml" || ext === "plantuml" || ext === "pu" || ext === "iuml") return "plantuml";
  const t = text.trimStart();
  if (t.startsWith("{")) return "json";
  if (/^@startuml/i.test(t)) return "plantuml";
  if (t.startsWith("<")) return "drawio";
  if (/^(---|%%|flowchart\b|graph\b|sequenceDiagram\b)/.test(t)) return "mermaid";
  return "text";
}

export async function prepare(
  kind: SourceKind,
  text: string,
  user: UserScenarioOptions = {},
  /** Real title widths from the browser canvas; titles then fit the fonts this machine has. */
  measureTitle?: TitleMeasurer,
  /** Presentation: theme (engine design system) and dimming; the default look when omitted. */
  style: RenderStyle = {},
  /** File name of an opened file (provenance of infrastructure imports). */
  input: SourceInput = {},
): Promise<PrepareResult> {
  const issues: Issue[] = [];
  let diagram: CanonicalDocument;
  let sourceOptions: SynthesisOptions = {};

  if (kind === "json") {
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch (e) {
      return {
        ok: false,
        issues: [{ level: "error", code: "json.malformed", message: (e as Error).message }],
      };
    }
    const v = parseCanonical(raw);
    if (!v.ok) return { ok: false, issues: v.errors.map(err) };
    diagram = v.value;
    issues.push(...v.warnings.map(warn));
  } else if (kind === "text") {
    const d = parseDescription(text);
    issues.push(...d.warnings.map(warn));
    if (!d.ok || !d.document) return { ok: false, issues: [...d.errors.map(err), ...issues] };
    diagram = d.document;
    sourceOptions = d.options;
  } else if (isInfraKind(kind)) {
    const r = await importInfra(kind, text, input);
    issues.push(...r.warnings.map(warn));
    if (!r.ok) return { ok: false, issues: [...r.errors.map(err), ...issues] };
    diagram = r.document;
  } else {
    const r =
      kind === "drawio"
        ? await importDrawio(text)
        : kind === "plantuml"
          ? importPlantUml(text)
          : importMermaid(text);
    issues.push(...r.warnings.map(warn));
    if (!r.ok) return { ok: false, issues: [...r.errors.map(err), ...issues] };
    diagram = r.document;
  }

  // AWS diagrams: reference layout when frames or positions are missing, then hierarchy checks
  if (hasTypedContent(diagram)) {
    const a = prepareAws(diagram);
    issues.push(...a.issues.filter((i) => i.level !== "error"));
    if (!a.ok)
      return { ok: false, issues: [...a.issues.filter((i) => i.level === "error"), ...issues] };
    diagram = a.document;
  }

  let document = diagram;
  let scenarioOrigin: Prepared["scenarioOrigin"] = "source";
  const hasScenario = (diagram.scenario?.events.length ?? 0) > 0;
  if (!hasScenario || user.regenerate) {
    const base: CanonicalDocument = { ...diagram };
    delete base.scenario;
    const options: SynthesisOptions = {
      ...sourceOptions,
      ...(user.entry ? { entry: user.entry } : {}),
      ...(user.failure ? { failures: [user.failure] } : {}),
    };
    const s = synthesizeScenario(base, options);
    if (!s.ok) return { ok: false, issues: [...issues, ...s.errors.map(err)] };
    issues.push(...s.warnings.map(warn));
    document = s.document;
    scenarioOrigin = "generated";
  }

  const a = toEngineDocument(document, {
    groups: "flatten",
    ...(measureTitle ? { measureTitle } : {}),
    ...styleOptions(style, document),
  });
  if (!a.ok) return { ok: false, issues: [...issues, ...a.errors.map(err)] };
  issues.push(...a.warnings.filter((w) => w.code !== "info.flow_ids_not_rendered").map(warn));
  return {
    ok: true,
    diagram,
    document,
    scenarioOrigin,
    engineJson: serializeEngineDocument(a.document),
    issues,
    sourceOptions,
  };
}

/**
 * Does an AWS document still need its reference layout? Yes when a typed container has no
 * frame, or when service components sit on top of each other (positions never laid out).
 */
export function needsAwsLayout(doc: CanonicalDocument): boolean {
  if (doc.diagram.groups.some((g) => g.kind !== undefined && g.frame === undefined)) return true;
  const services = doc.diagram.nodes.filter((n) => n.service !== undefined);
  for (let i = 0; i < services.length; i++)
    for (let j = i + 1; j < services.length; j++) {
      const a = services[i]!;
      const b = services[j]!;
      const ix = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x);
      const iy = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
      if (ix > 0 && iy > 0 && ix * iy > 0.5 * Math.min(a.w * a.h, b.w * b.h)) return true;
    }
  return false;
}

/**
 * Placement problems that the validator reports as warnings but that make an AWS diagram wrong:
 * a service outside the containers it is allowed in (for example a database in a public
 * subnet), a global service in a Region, a VPC service outside any VPC. The pipeline treats
 * them as errors, like the editor and AI paths do, instead of drawing the diagram with a warning.
 *
 * Only services that sit inside some AWS container are checked this way: a loose service in a
 * draw.io file has no placement to get wrong. Importers cannot always see the whole network (a Terraform file may declare an instance
 * without its subnet, or no VPC at all), so for nodes that carry `provenance` only a service
 * placed in the wrong subnet blocks; elsewhere in imported diagrams the code stays a warning.
 */
export const BLOCKING_AWS_PLACEMENT_CODES: ReadonlySet<string> = new Set([
  "aws.service_bad_parent",
  "aws.global_service_in_region",
  "aws.vpc_service_outside_vpc",
]);

function blocksRendering(
  doc: CanonicalDocument,
  h: ReturnType<typeof createAwsHierarchy>,
  w: { code: string; path?: string },
): boolean {
  if (!BLOCKING_AWS_PLACEMENT_CODES.has(w.code)) return false;
  const index = /^\/diagram\/nodes\/(\d+)\//.exec(w.path ?? "")?.[1];
  const node = index === undefined ? undefined : doc.diagram.nodes[Number(index)];
  if (!node) return false;
  // a loose service (no AWS container around it, as in most draw.io files) is only advised on
  if (h.typedChain(h.containerOf(node)).length === 0) return false;
  if (node.provenance === undefined) return true;
  if (w.code !== "aws.service_bad_parent") return false;
  const kind = h.group(h.containerOf(node) ?? "")?.kind;
  return kind !== undefined && isSubnetKind(kind);
}

/**
 * AWS step of the pipeline (pure): `layoutAws` when needed, then `validateAwsHierarchy`. Errors
 * and the placement warnings described at `BLOCKING_AWS_PLACEMENT_CODES` block rendering; other warnings
 * stay advisory and are shown with the others.
 */
export function prepareAws(doc: CanonicalDocument): {
  ok: boolean;
  document: CanonicalDocument;
  issues: Issue[];
  laidOut: boolean;
} {
  const laidOut = needsAwsLayout(doc);
  let document = doc;
  if (laidOut) {
    try {
      document = layoutAws(doc);
    } catch (e) {
      const code = e instanceof AwsLayoutError ? e.code : "aws.layout_failed";
      const message = e instanceof Error ? e.message : "The AWS layout failed.";
      return { ok: false, document: doc, issues: [err({ code, message })], laidOut };
    }
  }
  const v = validateAwsHierarchy(document);
  const h = createAwsHierarchy(document);
  const blocking = v.warnings.filter((w) => blocksRendering(document, h, w));
  const issues: Issue[] = [
    ...v.errors.map((e) => err(e)),
    ...blocking.map((w) => err({ ...w, message: `${w.message}. Move it to a valid container.` })),
    ...v.warnings
      .filter((w) => !blocking.includes(w))
      .map((w) => ({
        level: "warning" as const,
        code: w.code,
        message: w.message,
        source: w.path,
      })),
  ];
  if (laidOut)
    issues.push({
      level: "info",
      code: "info.aws_layout",
      message:
        "AWS reference layout applied: containers and components were positioned automatically",
    });
  return { ok: v.errors.length === 0 && blocking.length === 0, document, issues, laidOut };
}

/** Run the infrastructure importer of `kind` (several Terraform files when the text has markers). */
export async function importInfra(
  kind: InfraKind,
  text: string,
  input: SourceInput = {},
): Promise<ImportResult> {
  const options = input.fileName ? { fileName: input.fileName } : {};
  // the AWS service catalogue and the CloudFormation importer are a separate, lazily loaded bundle
  const aws = needsAwsImporter(kind, text) ? await loadAwsImporter() : undefined;
  switch (kind) {
    case "terraform": {
      const files = splitTerraformFiles(text);
      return files && files.length > 1
        ? importTerraformFiles(files)
        : importTerraform(
            files?.[0]?.text ?? text,
            files?.[0] ? { fileName: files[0].name } : options,
          );
    }
    case "kubernetes":
      return importKubernetes(text, options);
    case "compose":
      return importCompose(text, options);
    case "openapi":
      return importOpenApi(text, options);
    case "cloudformation":
      return (aws ?? (await loadAwsImporter())).importCloudFormation(text, options);
  }
}

/** Times (ms) at which something starts: used by "previous/next event" stepping. */
export function eventTimes(doc: CanonicalDocument): number[] {
  const ts = new Set<number>([0]);
  for (const e of doc.scenario?.events ?? []) ts.add(e.t);
  return [...ts].sort((a, b) => a - b);
}

/** Connector choices for the failure picker: "caller -> callee" pairs traffic could use. */
export function callPairs(doc: CanonicalDocument): { from: string; to: string; label: string }[] {
  const name = new Map(doc.diagram.nodes.map((n) => [n.id, n.label]));
  const out: { from: string; to: string; label: string }[] = [];
  const seen = new Set<string>();
  const push = (a: string, b: string): void => {
    const k = `${a}>${b}`;
    if (seen.has(k)) return;
    seen.add(k);
    out.push({ from: a, to: b, label: `${name.get(a)} → ${name.get(b)}` });
  };
  for (const e of doc.diagram.edges) {
    if (e.direction === "forward" || e.direction === "both" || e.direction === "none")
      push(e.from, e.to);
    if (e.direction === "backward" || e.direction === "both" || e.direction === "none")
      push(e.to, e.from);
  }
  return out;
}

/** How the animation is drawn (never what it shows). */
export interface RenderStyle {
  theme?: ThemeId;
  dimInactive?: boolean;
  /** AWS look (containers, icon labels): follow the theme ("auto", default), light or dark. */
  awsStyle?: AwsStyleChoice;
}
const styleOptions = (
  s: RenderStyle,
  doc: CanonicalDocument,
): {
  theme?: ThemeId;
  dimInactive?: boolean;
  serviceSurface?: (nodeId: string, background: string) => string | undefined;
} => ({
  ...(s.theme ? { theme: s.theme } : {}),
  ...(s.dimInactive ? { dimInactive: true } : {}),
  ...(hasTypedContent(doc) ? { serviceSurface: serviceSurfaces(doc, s.awsStyle) } : {}),
});

/** Engine document for an already prepared canonical document in another style. */
export function restyled(
  document: CanonicalDocument,
  style: RenderStyle,
  measureTitle?: TitleMeasurer,
): { ok: true; engineJson: string } | { ok: false; issues: Issue[] } {
  const a = toEngineDocument(document, {
    groups: "flatten",
    ...styleOptions(style, document),
    ...(measureTitle ? { measureTitle } : {}),
  });
  if (!a.ok) return { ok: false, issues: a.errors.map(err) };
  return { ok: true, engineJson: serializeEngineDocument(a.document) };
}
