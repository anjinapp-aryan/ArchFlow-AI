import { Issues, checkInput, fnv1a, type ImportOptions, type ImportResult } from "../common.ts";
import { buildArchitecture, type ArchitectureSpec, type SpecEdge, type SpecNode } from "./graph.ts";
import { YAML_LIMITS, asArray, asString, isRecord, parseYamlStream } from "./yaml.ts";

/**
 * OpenAPI 3.0.x / 3.1.x importer (API dependency visualisation). The spec is UNTRUSTED data:
 * nothing is executed, no server URL or external `$ref` is ever fetched, internal `$ref`s are
 * resolved with a depth bound and cycle protection, and example values are never copied.
 *
 * Model (kept readable for large specs):
 *   API client --> API (gateway) --> one service per tag (untagged operations grouped by their
 *   first path segment) --> request/response schemas (documents, capped, most referenced first).
 *   OAuth2 / OpenID Connect schemes add an "Identity provider" per scheme (API --> IdP);
 *   callbacks and 3.1 webhooks add an async edge API --> "Webhook subscribers".
 * Every operation appears as a `op:<METHOD> <path>` attribute on its component, sorted by path
 * then method, so comparison can detect added, removed and changed operations.
 */

/** Options of the infrastructure importers: the file name is used for provenance and ids. */
export interface OpenApiOptions extends ImportOptions {
  fileName?: string;
}

const F = "openapi" as const;
const METHODS = ["get", "put", "post", "delete", "options", "head", "patch", "trace"] as const;
/** Operation attributes per component (the provenance attribute cap is 40). */
const MAX_OPS_PER_NODE = 34;
const MAX_TAG_NODES = 150;
const MAX_SCHEMA_NODES = 40;
const MAX_SCHEMA_LINKS_PER_TAG = 8;
const MAX_IDP_NODES = 5;
const MAX_REF_HOPS = 32;
/** Bound on schema nodes visited when collecting the component schemas a schema refers to. */
const MAX_SCHEMA_WALK = 5000;
const MAX_ATTR_KEY = 64;

type Json = unknown;
type LineAt = (path: readonly (string | number)[]) => number | undefined;

interface Operation {
  method: string;
  path: string;
  summary: string;
  deprecated: boolean;
  /** Effective security requirement names; empty = unauthenticated. */
  auth: string[];
  group: string;
  line: number | undefined;
}

interface GroupInfo {
  key: string;
  ref: string;
  label: string;
  tagged: boolean;
  ops: Operation[];
  /** schema name -> set of roles ("request" | "response") */
  schemas: Map<string, Set<string>>;
  line: number | undefined;
}

interface Parsed {
  root: Record<string, Json>;
  lineAt: LineAt;
}

function parse(text: string, issues: Issues): Parsed | undefined {
  const t = text.trimStart();
  if (t.startsWith("{")) {
    let value: Json;
    try {
      value = JSON.parse(t);
    } catch (e) {
      issues.error(
        `${F}.syntax_error`,
        // V8 quotes a snippet of the input (which may hold a secret value); never echo it
        `JSON could not be read: ${(e as Error).message.replace(/".*"/s, "(source text omitted)").slice(0, 200)}`,
      );
      return undefined;
    }
    if (!isRecord(value)) {
      issues.error(`${F}.not_an_object`, "the OpenAPI document must be an object");
      return undefined;
    }
    if (tooDeep(value)) {
      issues.error(
        `${F}.too_deep`,
        `the document is nested more than ${YAML_LIMITS.maxDepth} levels`,
      );
      return undefined;
    }
    return { root: value, lineAt: () => undefined };
  }
  const docs = parseYamlStream(text, issues, F);
  if (issues.errors.length > 0) return undefined;
  const first = docs.find((d) => d.value !== null);
  if (!first) {
    issues.error(`${F}.empty`, "the document is empty");
    return undefined;
  }
  if (docs.filter((d) => d.value !== null).length > 1)
    issues.warn(`${F}.multiple_documents`, "only the first YAML document is read");
  if (!isRecord(first.value)) {
    issues.error(`${F}.not_an_object`, "the OpenAPI document must be a mapping");
    return undefined;
  }
  return { root: first.value, lineAt: (p) => first.lineAt(p) };
}

/** Iterative depth check (JSON.parse has no nesting bound). */
function tooDeep(v: Json): boolean {
  const stack: [Json, number][] = [[v, 0]];
  while (stack.length) {
    const [x, d] = stack.pop()!;
    if (d > YAML_LIMITS.maxDepth) return true;
    if (Array.isArray(x)) for (const y of x) stack.push([y, d + 1]);
    else if (isRecord(x)) for (const y of Object.values(x)) stack.push([y, d + 1]);
  }
  return false;
}

/** Count `$ref`s that point outside the document (files, URLs). Iterative, never fetches. */
function countExternalRefs(root: Json): number {
  let n = 0;
  const stack: Json[] = [root];
  while (stack.length) {
    const x = stack.pop();
    if (Array.isArray(x)) for (const y of x) stack.push(y);
    else if (isRecord(x)) {
      for (const [k, y] of Object.entries(x)) {
        if (k === "$ref" && typeof y === "string" && !y.startsWith("#")) n++;
        else if (k !== "example" && k !== "examples") stack.push(y);
      }
    }
  }
  return n;
}

function decodePointer(ref: string): string[] | undefined {
  if (ref === "#") return [];
  if (!ref.startsWith("#/")) return undefined;
  let body = ref.slice(2);
  try {
    body = decodeURIComponent(body);
  } catch {
    /* keep the raw text */
  }
  return body.split("/").map((s) => s.replace(/~1/g, "/").replace(/~0/g, "~"));
}

class Resolver {
  unresolved = 0;
  cycles = 0;
  private readonly root: Record<string, Json>;
  constructor(root: Record<string, Json>) {
    this.root = root;
  }

  lookup(ref: string): Json {
    const parts = decodePointer(ref);
    if (!parts) return undefined;
    let cur: Json = this.root;
    for (const p of parts) {
      if (Array.isArray(cur)) cur = cur[Number(p)];
      else if (isRecord(cur) && Object.prototype.hasOwnProperty.call(cur, p)) cur = cur[p];
      else return undefined;
    }
    return cur;
  }

  /** Follow internal `$ref` chains. External refs and failures yield undefined (counted). */
  deref(v: Json): Json {
    const seen = new Set<string>();
    let cur = v;
    for (let hop = 0; isRecord(cur) && typeof cur.$ref === "string"; hop++) {
      const ref = cur.$ref;
      if (!ref.startsWith("#")) return undefined; // external: counted globally, never fetched
      if (seen.has(ref) || hop >= MAX_REF_HOPS) {
        this.cycles++;
        return undefined;
      }
      seen.add(ref);
      const next = this.lookup(ref);
      if (next === undefined) {
        this.unresolved++;
        return undefined;
      }
      cur = next;
    }
    return cur;
  }
}

const SCHEMA_PREFIX = "#/components/schemas/";

function schemaNameOf(ref: string): string | undefined {
  if (!ref.startsWith(SCHEMA_PREFIX)) return undefined;
  const parts = decodePointer(ref);
  return parts && parts.length >= 3 ? parts[2] : undefined;
}

/**
 * Names of component schemas a (request/response) schema refers to directly. Component refs are
 * not followed (so recursive schemas cannot loop); other internal refs are followed once.
 */
function collectSchemaRefs(schema: Json, r: Resolver, out: Set<string>): void {
  const stack: Json[] = [schema];
  const followed = new Set<string>();
  let visited = 0;
  while (stack.length && visited < MAX_SCHEMA_WALK) {
    const x = stack.pop();
    visited++;
    if (Array.isArray(x)) {
      for (const y of x) stack.push(y);
      continue;
    }
    if (!isRecord(x)) continue;
    if (typeof x.$ref === "string") {
      const name = schemaNameOf(x.$ref);
      if (name !== undefined) out.add(name);
      else if (x.$ref.startsWith("#") && !followed.has(x.$ref)) {
        followed.add(x.$ref);
        const t = r.deref(x);
        if (t !== undefined) stack.push(t);
      }
      continue;
    }
    for (const [k, y] of Object.entries(x)) {
      if (k === "example" || k === "examples" || k === "default" || k === "enum" || k === "const")
        continue;
      if (typeof y === "object" && y !== null) stack.push(y);
    }
  }
}

function contentSchemas(content: Json, r: Resolver, out: Set<string>): void {
  if (!isRecord(content)) return;
  for (const media of Object.values(content)) {
    const m = r.deref(media);
    if (isRecord(m) && m.schema !== undefined) collectSchemaRefs(m.schema, r, out);
  }
}

function requirementNames(sec: Json): string[] | undefined {
  if (!Array.isArray(sec)) return undefined;
  const names: string[] = [];
  for (const req of sec) {
    if (!isRecord(req)) continue;
    const keys = Object.keys(req).sort();
    names.push(keys.length ? keys.join("+") : "none");
  }
  return names;
}

const firstSegment = (path: string): string => {
  for (const s of path.split("/")) if (s && !s.startsWith("{")) return s;
  return "root";
};

/** `op:<METHOD> <path>` within the attribute key limit (long paths get a stable hash suffix). */
function opKey(prefix: string, method: string, path: string): string {
  const key = `${prefix}${method.toUpperCase()} ${path}`;
  if (key.length <= MAX_ATTR_KEY) return key;
  const h = fnv1a(key);
  return `${key.slice(0, MAX_ATTR_KEY - h.length - 2)}…~${h}`;
}

const PRIVATE_HOST =
  /^(localhost|127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|0\.0\.0\.0|\[?::1\]?|[^.]+$)|\.(local|internal|localhost|lan|corp|intranet)$/i;

function serverFacts(servers: Json): { urls: string[]; pub?: string; tls?: string } {
  const urls: string[] = [];
  let anyPublic = false;
  let anyPrivate = false;
  let https = false;
  let http = false;
  for (const s of asArray(servers)) {
    const url = isRecord(s) ? asString(s.url) : undefined;
    if (!url) continue;
    urls.push(url);
    const m = /^([a-z][a-z0-9+.-]*):\/\/([^/?#]*)/i.exec(url);
    if (!m) continue;
    const scheme = m[1]!.toLowerCase();
    if (scheme === "https" || scheme === "wss") https = true;
    else if (scheme === "http" || scheme === "ws") http = true;
    const host = m[2]!.replace(/^[^@]*@/, "").replace(/:\d+$/, "");
    if (!host || host.includes("{")) continue; // templated: unknown
    if (PRIVATE_HOST.test(host)) anyPrivate = true;
    else anyPublic = true;
  }
  const out: { urls: string[]; pub?: string; tls?: string } = { urls };
  if (anyPublic) out.pub = "true";
  else if (anyPrivate) out.pub = "false";
  if (https) out.tls = "true";
  else if (http) out.tls = "false";
  return out;
}

function authValue(ops: readonly Operation[]): string {
  const names = new Set<string>();
  let anon = false;
  for (const o of ops) {
    if (o.auth.length === 0) anon = true;
    for (const a of o.auth)
      if (a === "none") anon = true;
      else names.add(a);
  }
  if (names.size === 0) return "none";
  const list = [...names].sort();
  if (anon) list.push("none");
  return list.join(",");
}

const cmpOps = (a: Operation, b: Operation): number =>
  a.path < b.path
    ? -1
    : a.path > b.path
      ? 1
      : METHODS.indexOf(a.method as never) - METHODS.indexOf(b.method as never);

/** Operation attributes: sorted, bounded, with counts. */
function opAttrs(
  ops: Operation[],
  prefix: string,
  issues: Issues,
  where: string,
): [string, string][] {
  const sorted = [...ops].sort(cmpOps);
  const out: [string, string][] = [];
  for (const o of sorted.slice(0, MAX_OPS_PER_NODE))
    out.push([opKey(prefix, o.method, o.path), o.summary + (o.deprecated ? " [deprecated]" : "")]);
  if (sorted.length > MAX_OPS_PER_NODE) {
    out.push(["operations_omitted", String(sorted.length - MAX_OPS_PER_NODE)]);
    issues.warnOnce(
      `${F}.operations_truncated`,
      `${where} has more than ${MAX_OPS_PER_NODE} operations; only the first ${MAX_OPS_PER_NODE} (by path) are listed on the component`,
      where,
    );
  }
  return out;
}

/**
 * OpenAPI text -> architecture spec (exported for tests; `importOpenApi` is the entry point).
 * Returns undefined when the document cannot be read (errors are in `issues`).
 */
export function openApiSpec(
  text: string,
  options: OpenApiOptions,
  issues: Issues,
): ArchitectureSpec | undefined {
  if (!checkInput(text, issues, F)) return undefined;
  const parsed = parse(text, issues);
  if (!parsed) return undefined;
  const { root, lineAt } = parsed;

  if (root.swagger !== undefined) {
    issues.error(
      `${F}.unsupported_version`,
      `Swagger ${asString(root.swagger) ?? "2.0"} is not supported: convert the spec to OpenAPI 3.0 or 3.1 first`,
    );
    return undefined;
  }
  const version = asString(root.openapi);
  if (version === undefined) {
    issues.error(`${F}.missing_version`, 'the document has no "openapi" version field');
    return undefined;
  }
  if (!/^3\.[01](\.|$)/.test(version)) {
    issues.error(
      `${F}.unsupported_version`,
      `OpenAPI ${version.slice(0, 20)} is not supported (3.0.x and 3.1.x are)`,
    );
    return undefined;
  }
  const is31 = version.startsWith("3.1");
  const webhooks = is31 && isRecord(root.webhooks) ? root.webhooks : {};
  if (!isRecord(root.paths) && Object.keys(webhooks).length === 0) {
    issues.error(`${F}.missing_paths`, 'the document has no "paths" object');
    return undefined;
  }
  const paths = isRecord(root.paths) ? root.paths : {};

  const r = new Resolver(root);
  const fileName = options.fileName;
  const prov = (ref: string, type: string, line: number | undefined) => ({
    format: F,
    ref,
    type,
    ...(fileName ? { file: fileName } : {}),
    ...(line !== undefined ? { line } : {}),
  });

  const info = isRecord(root.info) ? root.info : {};
  const title = asString(info.title)?.trim() || "API";
  const apiVersion = asString(info.version)?.trim();
  const components = isRecord(root.components) ? root.components : {};
  const componentSchemas = isRecord(components.schemas) ? components.schemas : {};
  const globalAuth = requirementNames(root.security) ?? [];

  // declared tag order / lines
  const tagLine = new Map<string, number | undefined>();
  asArray(root.tags).forEach((t, i) => {
    const name = isRecord(t) ? asString(t.name) : undefined;
    if (name && !tagLine.has(name)) tagLine.set(name, lineAt(["tags", i]));
  });

  // operations
  const groups = new Map<string, GroupInfo>();
  const allOps: Operation[] = [];
  let callbackCount = 0;
  const callbackAttrs: Operation[] = [];
  let callbackLine: number | undefined;
  const subscriberSchemas = new Set<string>();

  const readOps = (
    item: Json,
    pathKey: string,
    basePath: readonly string[],
    sink: (op: Operation, raw: Record<string, Json>) => void,
  ) => {
    const pi = r.deref(item);
    if (!isRecord(pi)) return;
    for (const method of METHODS) {
      const raw = pi[method];
      if (!isRecord(raw)) continue;
      const summary = asString(raw.summary)?.trim() || asString(raw.operationId)?.trim() || "";
      const opAuth = raw.security !== undefined ? requirementNames(raw.security) : undefined;
      sink(
        {
          method,
          path: pathKey,
          summary,
          deprecated: raw.deprecated === true,
          auth: opAuth ?? globalAuth,
          group: "",
          line: lineAt([...basePath, method]),
        },
        raw,
      );
    }
  };

  const schemaRefCount = new Map<string, number>();
  const bump = (names: Iterable<string>) => {
    for (const n of names) schemaRefCount.set(n, (schemaRefCount.get(n) ?? 0) + 1);
  };
  const missingSchemas = new Set<string>();

  const opSchemas = (raw: Record<string, Json>, req: Set<string>, res: Set<string>) => {
    const body = r.deref(raw.requestBody);
    if (isRecord(body)) contentSchemas(body.content, r, req);
    const responses = isRecord(raw.responses) ? raw.responses : {};
    for (const resp of Object.values(responses)) {
      const rr = r.deref(resp);
      if (isRecord(rr)) contentSchemas(rr.content, r, res);
    }
  };

  const pathKeys = Object.keys(paths).sort();
  for (const pathKey of pathKeys) {
    readOps(paths[pathKey], pathKey, ["paths", pathKey], (op, raw) => {
      const tags = asArray(raw.tags)
        .map((t) => asString(t)?.trim())
        .filter((t): t is string => !!t);
      const tagged = tags.length > 0;
      const name = tagged ? tags[0]! : `/${firstSegment(pathKey)}`;
      const key = tagged ? `tag:${name}` : `path:${name}`;
      op.group = key;
      let g = groups.get(key);
      if (!g) {
        g = {
          key,
          ref: key,
          label: name,
          tagged,
          ops: [],
          schemas: new Map(),
          line: tagged && tagLine.get(name) !== undefined ? tagLine.get(name) : op.line,
        };
        groups.set(key, g);
      }
      g.ops.push(op);
      allOps.push(op);

      const req = new Set<string>();
      const res = new Set<string>();
      opSchemas(raw, req, res);
      bump(new Set([...req, ...res]));
      for (const [set, role] of [
        [req, "request"],
        [res, "response"],
      ] as const)
        for (const s of set) {
          const roles = g.schemas.get(s) ?? new Set<string>();
          roles.add(role);
          g.schemas.set(s, roles);
        }

      // callbacks: name -> expression -> path item
      if (isRecord(raw.callbacks)) {
        for (const [cbName, cb] of Object.entries(raw.callbacks)) {
          const c = r.deref(cb);
          if (!isRecord(c)) continue;
          for (const [expr, item] of Object.entries(c)) {
            readOps(item, expr, [], (cop, craw) => {
              callbackCount++;
              callbackLine ??= op.line;
              callbackAttrs.push({
                ...cop,
                path: `${cbName} ${op.method.toUpperCase()} ${pathKey}`,
              });
              const s = new Set<string>();
              opSchemas(craw, s, s);
              for (const x of s) subscriberSchemas.add(x);
            });
          }
        }
      }
    });
  }

  // 3.1 webhooks: name -> path item
  let webhookCount = 0;
  const webhookAttrs: Operation[] = [];
  let webhookLine: number | undefined;
  for (const name of Object.keys(webhooks).sort()) {
    readOps(webhooks[name], name, ["webhooks", name], (op, raw) => {
      webhookCount++;
      webhookLine ??= op.line ?? lineAt(["webhooks", name]);
      webhookAttrs.push(op);
      const s = new Set<string>();
      opSchemas(raw, s, s);
      for (const x of s) subscriberSchemas.add(x);
    });
  }
  bump(subscriberSchemas);

  if (allOps.length === 0 && webhookCount === 0) {
    issues.error(`${F}.no_operations`, "the document declares no operations");
    return undefined;
  }

  // schemas: keep the most referenced
  for (const name of schemaRefCount.keys())
    if (!Object.prototype.hasOwnProperty.call(componentSchemas, name)) missingSchemas.add(name);
  const rankedSchemas = [...schemaRefCount.entries()]
    .filter(([n]) => !missingSchemas.has(n))
    .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  if (rankedSchemas.length > MAX_SCHEMA_NODES)
    issues.warn(
      `${F}.schemas_truncated`,
      `${rankedSchemas.length} schemas are referenced by operations; only the ${MAX_SCHEMA_NODES} most referenced are drawn`,
    );
  const keptSchemas = rankedSchemas.slice(0, MAX_SCHEMA_NODES);
  const schemaRank = new Map(keptSchemas.map(([n], i) => [n, i]));

  // groups: keep the largest when there are too many
  let groupList = [...groups.values()].sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  if (groupList.length > MAX_TAG_NODES) {
    const bySize = [...groupList].sort(
      (a, b) => b.ops.length - a.ops.length || (a.key < b.key ? -1 : 1),
    );
    const keep = new Set(bySize.slice(0, MAX_TAG_NODES - 1).map((g) => g.key));
    const other: GroupInfo = {
      key: "other",
      ref: "other",
      label: "Other operations",
      tagged: false,
      ops: [],
      schemas: new Map(),
      line: undefined,
    };
    for (const g of groupList)
      if (!keep.has(g.key)) {
        other.ops.push(...g.ops);
        for (const [s, roles] of g.schemas) {
          const t = other.schemas.get(s) ?? new Set<string>();
          for (const x of roles) t.add(x);
          other.schemas.set(s, t);
        }
      }
    issues.warn(
      `${F}.too_many_tags`,
      `${groupList.length} tags/path groups; the ${groupList.length - MAX_TAG_NODES + 1} smallest are merged into "Other operations"`,
    );
    groupList = [...groupList.filter((g) => keep.has(g.key)), other];
  }

  const nodes: SpecNode[] = [];
  const edges: SpecEdge[] = [];
  const API_GROUP = "api";

  // API
  const srv = serverFacts(root.servers);
  const schemes = isRecord(components.securitySchemes) ? components.securitySchemes : {};
  const schemeDesc: string[] = [];
  const idps: { name: string; type: string; flows: string; urls: string; line?: number }[] = [];
  for (const name of Object.keys(schemes).sort()) {
    const s = r.deref(schemes[name]);
    if (!isRecord(s)) continue;
    const type = asString(s.type) ?? "unknown";
    const parts = [type];
    for (const k of ["scheme", "bearerFormat", "in", "name"] as const) {
      const v = asString(s[k]);
      if (v) parts.push(k === "name" ? `name=${v}` : v);
    }
    schemeDesc.push(`${name}=${parts.join(" ")}`);
    if (type === "oauth2" || type === "openIdConnect") {
      const urls: string[] = [];
      const flowNames: string[] = [];
      const oidc = asString(s.openIdConnectUrl);
      if (oidc) urls.push(oidc);
      if (isRecord(s.flows))
        for (const fname of Object.keys(s.flows).sort()) {
          flowNames.push(fname);
          const fl = s.flows[fname];
          if (!isRecord(fl)) continue;
          for (const k of ["authorizationUrl", "tokenUrl", "refreshUrl"] as const) {
            const u = asString(fl[k]);
            if (u && !urls.includes(u)) urls.push(u);
          }
        }
      const line = lineAt(["components", "securitySchemes", name]);
      idps.push({
        name,
        type,
        flows: flowNames.join(","),
        urls: urls.join(" "),
        ...(line !== undefined ? { line } : {}),
      });
    }
  }

  const deprecatedTotal = allOps.filter((o) => o.deprecated).length;
  const apiAttrs: [string, string][] = [
    ["openapi", version],
    ["operations", String(allOps.length)],
  ];
  if (apiVersion) apiAttrs.push(["version", apiVersion]);
  if (srv.urls.length) apiAttrs.push(["servers", srv.urls.join(", ")]);
  if (srv.pub) apiAttrs.push(["public", srv.pub]);
  if (srv.tls) apiAttrs.push(["tls", srv.tls]);
  apiAttrs.push(["auth", globalAuth.length ? [...new Set(globalAuth)].sort().join(",") : "none"]);
  if (schemeDesc.length) apiAttrs.push(["security_schemes", schemeDesc.join("; ")]);
  if (deprecatedTotal) apiAttrs.push(["deprecated_operations", String(deprecatedTotal)]);
  if (webhookCount) apiAttrs.push(["webhooks", String(webhookCount)]);
  if (callbackCount) apiAttrs.push(["callbacks", String(callbackCount)]);

  nodes.push({
    key: "client",
    label: "API client",
    kind: "client",
    provenance: { ...prov("client", "openapi.client", undefined), inferred: true },
  });
  nodes.push({
    key: "api",
    label: apiVersion ? `${title} ${apiVersion}` : title,
    subtitle: `OpenAPI ${version}`,
    kind: "gateway",
    group: API_GROUP,
    provenance: {
      ...prov("api", "openapi.api", lineAt(["info"]) ?? 1),
      attrs: Object.fromEntries(apiAttrs),
    },
  });
  edges.push({
    from: "client",
    to: "api",
    label: srv.tls === "true" ? "HTTPS" : "HTTP",
    provenance: { ...prov("client->api", "openapi.call", undefined), inferred: true },
  });

  // tag / path-group components
  let linksTruncated = false;
  for (const g of groupList) {
    const dep = g.ops.filter((o) => o.deprecated).length;
    const attrs: [string, string][] = [
      ["operations", String(g.ops.length)],
      ["auth", authValue(g.ops)],
    ];
    if (dep) attrs.push(["deprecated_operations", String(dep)]);
    if (!g.tagged && g.key !== "other") attrs.push(["grouped_by", "path"]);
    attrs.push(...opAttrs(g.ops, "op:", issues, g.label));
    nodes.push({
      key: g.key,
      label: g.label,
      subtitle: `${g.ops.length} operation${g.ops.length === 1 ? "" : "s"}`,
      kind: "service",
      group: API_GROUP,
      provenance: {
        ...prov(g.ref, g.tagged ? "openapi.tag" : "openapi.path_group", g.line),
        attrs: Object.fromEntries(attrs),
      },
    });
    edges.push({
      from: "api",
      to: g.key,
      provenance: prov(`api->${g.ref}`, "openapi.route", g.line),
    });
    const linked = [...g.schemas.entries()]
      .filter(([s]) => schemaRank.has(s))
      .sort((a, b) => schemaRank.get(a[0])! - schemaRank.get(b[0])!);
    if (linked.length > MAX_SCHEMA_LINKS_PER_TAG) linksTruncated = true;
    for (const [s, roles] of linked.slice(0, MAX_SCHEMA_LINKS_PER_TAG)) {
      const label = roles.size === 2 ? "request/response" : [...roles][0]!;
      edges.push({
        from: g.key,
        to: `schema:${s}`,
        label,
        stroke: "dotted",
        provenance: prov(`${g.ref}->schema:${s}`, "openapi.schema_use", undefined),
      });
    }
  }
  if (linksTruncated)
    issues.warnOnce(
      `${F}.schema_links_truncated`,
      `components using more than ${MAX_SCHEMA_LINKS_PER_TAG} schemas only link the ${MAX_SCHEMA_LINKS_PER_TAG} most referenced`,
    );

  // schemas
  for (const [name, count] of keptSchemas) {
    const s = r.deref(componentSchemas[name]);
    const attrs: [string, string][] = [["referenced_by", String(count)]];
    if (isRecord(s)) {
      const type = asString(s.type) ?? (Array.isArray(s.type) ? s.type.join("|") : undefined);
      if (type) attrs.push(["type", type]);
      if (isRecord(s.properties))
        attrs.push(["properties", String(Object.keys(s.properties).length)]);
      if (Array.isArray(s.required)) attrs.push(["required", String(s.required.length)]);
    }
    nodes.push({
      key: `schema:${name}`,
      label: name,
      kind: "document",
      group: API_GROUP,
      provenance: {
        ...prov(`schema:${name}`, "openapi.schema", lineAt(["components", "schemas", name])),
        attrs: Object.fromEntries(attrs),
      },
    });
  }

  // identity providers
  if (idps.length > MAX_IDP_NODES)
    issues.warn(
      `${F}.too_many_identity_providers`,
      `${idps.length} OAuth2/OpenID Connect schemes; only the first ${MAX_IDP_NODES} are drawn`,
    );
  for (const idp of idps.slice(0, MAX_IDP_NODES)) {
    const key = `security:${idp.name}`;
    const attrs: [string, string][] = [["type", idp.type]];
    if (idp.flows) attrs.push(["flows", idp.flows]);
    if (idp.urls) attrs.push(["urls", idp.urls]);
    nodes.push({
      key,
      label: "Identity provider",
      subtitle: idp.name,
      kind: "external",
      provenance: {
        ...prov(key, `openapi.${idp.type}`, idp.line),
        attrs: Object.fromEntries(attrs),
      },
    });
    edges.push({
      from: "api",
      to: key,
      label: "token validation",
      provenance: prov(`api->${key}`, "openapi.security", idp.line),
    });
  }

  // webhook / callback subscribers
  if (webhookCount || callbackCount) {
    const attrs: [string, string][] = [];
    if (webhookCount) attrs.push(["webhooks", String(webhookCount)]);
    if (callbackCount) attrs.push(["callbacks", String(callbackCount)]);
    const listed = [...webhookAttrs, ...callbackAttrs];
    const half = Math.max(1, MAX_OPS_PER_NODE - 2);
    const sorted = [...listed].sort(cmpOps);
    for (const o of sorted.slice(0, half)) {
      const isHook = webhookAttrs.includes(o);
      attrs.push([
        opKey(isHook ? "webhook:" : "callback:", o.method, o.path),
        o.summary + (o.deprecated ? " [deprecated]" : ""),
      ]);
    }
    if (sorted.length > half) attrs.push(["omitted", String(sorted.length - half)]);
    const line = webhookLine ?? callbackLine;
    nodes.push({
      key: "subscribers",
      label: "Webhook subscribers",
      kind: "external",
      provenance: {
        ...prov("webhooks", "openapi.webhooks", line),
        attrs: Object.fromEntries(attrs),
      },
    });
    const kinds = [webhookCount ? "webhooks" : "", callbackCount ? "callbacks" : ""].filter(
      Boolean,
    );
    edges.push({
      from: "api",
      to: "subscribers",
      label: kinds.join(" + "),
      interaction: "async_message",
      provenance: prov("api->webhooks", "openapi.webhook", line),
    });
    const subs = [...subscriberSchemas]
      .filter((s) => schemaRank.has(s))
      .sort((a, b) => schemaRank.get(a)! - schemaRank.get(b)!)
      .slice(0, MAX_SCHEMA_LINKS_PER_TAG);
    for (const s of subs)
      edges.push({
        from: "subscribers",
        to: `schema:${s}`,
        label: "payload",
        stroke: "dotted",
        provenance: prov(`webhooks->schema:${s}`, "openapi.schema_use", undefined),
      });
  }

  // reference problems
  const external = countExternalRefs(root);
  if (external > 0)
    issues.warn(
      `${F}.external_ref`,
      `${external} external $ref(s) (other files or URLs) were not fetched; what they describe is missing`,
    );
  if (r.unresolved > 0 || missingSchemas.size > 0)
    issues.warn(
      `${F}.unresolved_ref`,
      `${r.unresolved + missingSchemas.size} internal $ref(s) point to nothing in the document`,
    );
  if (r.cycles > 0)
    issues.warn(`${F}.ref_cycle`, `${r.cycles} circular $ref chain(s) were not followed`);

  return {
    format: F,
    id: options.diagramId ?? "openapi",
    name: options.name ?? (apiVersion ? `${title} ${apiVersion}` : title),
    description: `OpenAPI ${version}: ${allOps.length} operations in ${groupList.length} components`,
    nodes,
    edges,
    groups: [{ key: API_GROUP, label: title }],
    rankdir: "LR",
  };
}

/** OpenAPI 3.0/3.1 (YAML or JSON) -> validated canonical document. */
export function importOpenApi(text: string, options: OpenApiOptions = {}): ImportResult {
  const issues = new Issues();
  const spec = openApiSpec(text, options, issues);
  if (!spec) return { ok: false, errors: issues.errors, warnings: issues.warnings };
  return buildArchitecture(spec, issues);
}
