import { PROVENANCE_LIMITS, type CanonicalNode, type Provenance } from "@archflow/canonical-model";
import { Issues, checkInput, type ImportOptions, type ImportResult } from "../common.ts";
import {
  buildArchitecture,
  isSecretKey,
  safeValue,
  type SpecEdge,
  type SpecGroup,
  type SpecNode,
} from "./graph.ts";
import { asArray, asString, isRecord, parseYamlStream, type YamlDoc } from "./yaml.ts";

/** Options of the infrastructure importers: the file name is used for provenance and ids. */
export interface ComposeOptions extends ImportOptions {
  fileName?: string;
}

/**
 * Docker Compose importer (Compose Specification). Services become components, named volumes
 * become `document` components, networks become boundaries, and `depends_on` / `links` /
 * `volumes_from` / `network_mode: service:x` become explicit relationships. Environment values
 * whose host names another service (`postgres://db:5432/app`, `REDIS_HOST=cache`) become
 * inferred relationships. Nothing is executed, fetched or read: Dockerfiles, `env_file`s,
 * secret/config files, `extends` and `include` targets are never opened, and `${VAR}`
 * interpolation is kept literally (never resolved from the host). Secret values are redacted.
 */

const F = "compose" as const;
const REDACTED = "[redacted]";
/** Leading characters of a value examined by `redact`. */
const REDACT_PROBE = 4096;

/** Kind heuristics, matched against the image repository base name, then the service name. */
const KIND_RULES: readonly (readonly [RegExp, CanonicalNode["kind"], string])[] = [
  [
    /^(postgres|postgresql|postgis|timescaledb|mysql|mariadb|percona|mongo|mongodb|cassandra|scylla|cockroach|cockroachdb|mssql|sqlserver|oracle|couchdb|couchbase|neo4j|clickhouse|influxdb|db|database)$/,
    "db",
    "database",
  ],
  [/^(redis|memcached|valkey|keydb|dragonfly|cache)$/, "cache", "cache"],
  [
    /^(rabbitmq|kafka|nats|activemq|artemis|redpanda|pulsar|mosquitto|nsq|queue|mq|broker)$/,
    "queue",
    "message broker",
  ],
  [/^(haproxy|lb|loadbalancer|load-balancer)$/, "balancer", "load balancer"],
  [/^(nginx|traefik|envoy|kong|caddy|gateway|proxy|ingress)$/, "gateway", "gateway/proxy"],
];
/** Tooling images named after the product they manage (pgadmin, redis-commander, kafka-ui...). */
const TOOLING = /(exporter|admin|ui|commander|express|insight|dashboard|manager|connect|registry)$/;

/** Host paths whose bind mount gives a container control over the host. */
const SENSITIVE_HOST_PATH =
  /(docker\.sock|containerd\.sock|podman\.sock)$|^(\/|\/etc|\/root|\/boot|\/usr|\/bin|\/sbin|\/lib|\/home)\/?$|^\/(proc|sys|dev|var\/run|run|var\/lib\/docker|var\/lib\/kubelet)(\/|$)/;
const LOOPBACK = /^(127\.\d+\.\d+\.\d+|localhost|::1|\[::1\])$/;
/** Environment keys whose plain (non-URL) value is a host name. */
const HOST_KEY =
  /(HOST|HOSTNAME|HOSTS|SERVER|SERVERS|ADDR|ADDRESS|ADDRESSES|URL|URI|URLS|ENDPOINT|ENDPOINTS|BROKER|BROKERS|NODES|SERVICE)$/i;
/** Interpolation references `${VAR}`, `${VAR:-default}`, `$VAR`. */
const INTERPOLATION = /\$\{[^}]*\}|\$[A-Za-z_][A-Za-z0-9_]*/g;

type Entry = [string, string | undefined];

const tokenName = (s: string): string =>
  s
    .toLowerCase()
    .replace(/[@:].*$/, "")
    .split("/")
    .pop()!;

function classify(
  name: string,
  image: string | undefined,
): { kind: CanonicalNode["kind"]; evidence: string } {
  if (image) {
    const base = tokenName(image);
    if (!TOOLING.test(base))
      for (const [re, kind, what] of KIND_RULES)
        for (const part of [base, ...base.split(/[-_.]/)])
          if (re.test(part))
            return { kind, evidence: `kind: image "${image}" looks like a ${what} (${part})` };
  }
  const n = name.toLowerCase();
  if (!TOOLING.test(n))
    for (const [re, kind, what] of KIND_RULES)
      for (const part of [n, ...n.split(/[-_.]/)])
        if (re.test(part))
          return { kind, evidence: `kind: service name "${name}" looks like a ${what} (${part})` };
  return { kind: "service", evidence: "kind: default (service)" };
}

/** Split on `sep` outside `${...}` interpolations and `[...]` IPv6 brackets. */
function splitOutside(s: string, sep: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let cur = "";
  for (let i = 0; i < s.length; i++) {
    const c = s[i]!;
    if (c === "{" || c === "[") depth++;
    else if ((c === "}" || c === "]") && depth > 0) depth--;
    if (c === sep && depth === 0) {
      out.push(cur);
      cur = "";
    } else cur += c;
  }
  out.push(cur);
  return out;
}

/** Remove interpolation references; what is left is literal source text. */
const literalPart = (v: string): string => v.replace(INTERPOLATION, "");

/**
 * Redact a configuration value for provenance: secret keys, credentials in URLs (also with an
 * empty user name), secret-looking query parameters. Credentials in URLs are replaced, the rest
 * of the URL is kept. Only a bounded prefix is examined (at most 200 characters are ever kept),
 * so a hostile multi-megabyte value cannot make the regular expressions below slow.
 */
function redact(key: string, full: string): { text: string; inline: boolean } {
  const value = full.length > REDACT_PROBE ? full.slice(0, REDACT_PROBE) : full;
  const lit = literalPart(value).trim();
  if (isSecretKey(key)) return { text: REDACTED, inline: lit.length > 0 };
  let inline = false;
  let text = value.replace(/:\/\/([^/\s@]*)@/g, (_m, userinfo: string) => {
    if (userinfo.includes(":") && literalPart(userinfo.split(":").slice(1).join(":")).length > 0)
      inline = true;
    return `://${REDACTED}@`;
  });
  if (/[?&;][^=&\s]*(pass|secret|token|key|auth|credential)[^=&\s]*=/i.test(text)) {
    inline = inline || literalPart(text).length > 0;
    text = REDACTED;
  }
  if (safeValue("value", text) === REDACTED) {
    inline = inline || safeValue("value", literalPart(text)) === REDACTED;
    text = REDACTED;
  }
  return { text, inline };
}

/** `KEY=VALUE` list or `KEY: VALUE` map (environment, build args). */
function keyValues(v: unknown): Entry[] {
  const out: Entry[] = [];
  if (isRecord(v)) {
    for (const [k, x] of Object.entries(v)) out.push([k, x === null ? undefined : asString(x)]);
  } else
    for (const item of asArray(v)) {
      const s = asString(item);
      if (s === undefined) continue;
      const eq = s.indexOf("=");
      if (eq < 0) out.push([s.trim(), undefined]);
      else out.push([s.slice(0, eq).trim(), s.slice(eq + 1)]);
    }
  return out.filter(([k]) => k.length > 0);
}

/** Names from a string list or a list of `{ <field>: name }` objects (env_file, secrets, configs). */
function names(v: unknown, field: string): string[] {
  const list = typeof v === "string" ? [v] : asArray(v);
  const out: string[] = [];
  for (const item of list) {
    const s = asString(item) ?? (isRecord(item) ? asString(item[field]) : undefined);
    if (s) out.push(s);
  }
  return out;
}

/** Service names from a list or a map (depends_on, networks). */
function keysOf(v: unknown): string[] {
  if (isRecord(v)) return Object.keys(v);
  return asArray(v)
    .map(asString)
    .filter((s): s is string => !!s);
}

/** Host names referenced by an environment value (URLs, `host:port` lists for host-like keys). */
function hostsIn(key: string, value: string): string[] {
  const out: string[] = [];
  for (const raw of value.split(/[\s,;]+/)) {
    const tok = raw.trim();
    if (!tok) continue;
    const url = /^[A-Za-z][A-Za-z0-9+.-]*:\/\/([^/?#]*)/.exec(tok);
    let host: string | undefined;
    if (url) {
      const authority = url[1]!;
      const hostPort = authority.slice(authority.lastIndexOf("@") + 1);
      // a URL may list several hosts: mongodb://a:27017,b:27017 (split above handles commas)
      host = hostPort.startsWith("[") ? undefined : hostPort.split(":")[0];
    } else if (HOST_KEY.test(key)) {
      host = tok.startsWith("[") ? undefined : tok.split(/[:/]/)[0];
    }
    if (host && /^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(host)) out.push(host.toLowerCase());
  }
  return out;
}

interface PortInfo {
  text: string;
  published: boolean;
  /** true = loopback only, false = all/other interfaces, undefined = unknown (interpolated). */
  loopback: boolean | undefined;
}

function parsePort(p: unknown): PortInfo | undefined {
  if (typeof p === "number") return { text: String(p), published: true, loopback: false };
  if (typeof p === "string") {
    const [main] = splitOutside(p.trim(), "/");
    const parts = splitOutside(main!, ":");
    let ip: string | undefined;
    if (parts.length >= 3) ip = parts.slice(0, parts.length - 2).join(":");
    return {
      text: p.trim(),
      published: true,
      loopback:
        ip === undefined || ip === "" || ip === "0.0.0.0" || ip === "::" || ip === "[::]"
          ? false
          : ip.includes("$")
            ? undefined
            : LOOPBACK.test(ip),
    };
  }
  if (isRecord(p)) {
    const target = asString(p.target);
    if (!target) return undefined;
    const published = asString(p.published);
    const ip = asString(p.host_ip);
    const proto = asString(p.protocol);
    const text = `${ip ? `${ip}:` : ""}${published ? `${published}:` : ""}${target}${proto ? `/${proto}` : ""}`;
    return {
      text,
      published: true,
      loopback:
        !ip || ip === "0.0.0.0" || ip === "::"
          ? false
          : ip.includes("$")
            ? undefined
            : LOOPBACK.test(ip),
    };
  }
  return undefined;
}

interface Mount {
  type: "volume" | "bind" | "other";
  source?: string;
  target?: string;
}

function parseMount(v: unknown): Mount | undefined {
  if (typeof v === "string") {
    const parts = splitOutside(v, ":");
    // Windows drive letters: C:\data:/data
    if (parts.length >= 3 && /^[A-Za-z]$/.test(parts[0]!) && /^[\\/]/.test(parts[1]!))
      parts.splice(0, 2, `${parts[0]}:${parts[1]}`);
    if (parts.length === 1) return { type: "other", target: parts[0] }; // anonymous volume
    const [source, target] = parts as [string, string];
    const bind = /^([./~\\$]|[A-Za-z]:[\\/])/.test(source) || source.includes("/");
    return { type: bind ? "bind" : "volume", source, target };
  }
  if (isRecord(v)) {
    const type = asString(v.type);
    const source = asString(v.source);
    const target = asString(v.target);
    return {
      type: type === "volume" && source ? "volume" : type === "bind" ? "bind" : "other",
      ...(source !== undefined ? { source } : {}),
      ...(target !== undefined ? { target } : {}),
    };
  }
  return undefined;
}

const csv = (xs: readonly string[]): string | undefined =>
  xs.length ? [...new Set(xs)].join(",") : undefined;

export function importCompose(text: string, options: ComposeOptions = {}): ImportResult {
  const issues = new Issues();
  if (!checkInput(text, issues, F)) return fail(issues);
  const docs = parseYamlStream(text, issues, F);
  if (issues.errors.length > 0) return fail(issues);
  const doc = docs.find((d) => d.value !== null);
  if (!doc) {
    issues.error(`${F}.no_services`, "the file contains no Compose document");
    return fail(issues);
  }
  if (docs.filter((d) => d.value !== null).length > 1)
    issues.warn(
      `${F}.multiple_documents`,
      "the file contains several YAML documents; only the first is imported",
    );
  const root = doc.value;
  if (!isRecord(root)) {
    issues.error(`${F}.not_a_mapping`, "a Compose file must be a mapping at the top level");
    return fail(issues);
  }
  if (!("services" in root)) {
    issues.error(`${F}.no_services`, "the Compose file has no `services` section");
    return fail(issues);
  }
  const services = root.services;
  if (!isRecord(services)) {
    issues.error(`${F}.invalid_services`, "`services` must be a mapping of service names");
    return fail(issues);
  }
  if ("version" in root)
    issues.warnOnce(
      `${F}.version_ignored`,
      "the top-level `version` is obsolete in the Compose Specification and is ignored",
    );
  if ("include" in root)
    issues.warn(
      `${F}.include_unsupported`,
      "`include` is not supported: other Compose files are never read",
      `line ${doc.lineAt(["include"]) ?? 1}`,
    );
  return convert(root, services, doc, options, issues);
}

function fail(issues: Issues): ImportResult {
  return { ok: false, errors: issues.errors, warnings: issues.warnings };
}

function convert(
  root: Record<string, unknown>,
  services: Record<string, unknown>,
  doc: YamlDoc,
  options: ComposeOptions,
  issues: Issues,
): ImportResult {
  const file = options.fileName;
  const prov = (ref: string, path: (string | number)[], extra: Partial<Provenance> = {}) => {
    const line = doc.lineAt(path);
    return {
      format: F,
      ref,
      ...(file ? { file } : {}),
      ...(line !== undefined ? { line } : {}),
      ...extra,
    } as Provenance;
  };

  const nodes: SpecNode[] = [];
  const groups: SpecGroup[] = [];
  const explicit: SpecEdge[] = [];
  const inferred: SpecEdge[] = [];

  // top-level declarations
  const declaredVolumes = isRecord(root.volumes) ? root.volumes : {};
  const declaredNetworks = isRecord(root.networks) ? root.networks : {};
  const declaredSecrets = isRecord(root.secrets) ? root.secrets : {};
  const declaredConfigs = isRecord(root.configs) ? root.configs : {};

  for (const [name, def] of Object.entries(declaredNetworks)) {
    const d = isRecord(def) ? def : {};
    const notes = [
      d.internal === true ? "internal" : undefined,
      d.external === true || isRecord(d.external) ? "external" : undefined,
    ].filter(Boolean);
    groups.push({
      key: `network:${name}`,
      label: `network: ${name}${notes.length ? ` (${notes.join(", ")})` : ""}`,
    });
  }

  // host name -> service (service name, container_name, hostname, network aliases)
  const hostOf = new Map<string, string>();
  for (const [name, def] of Object.entries(services)) {
    hostOf.set(name.toLowerCase(), name);
    if (!isRecord(def)) continue;
    for (const h of [asString(def.container_name), asString(def.hostname)])
      if (h && !hostOf.has(h.toLowerCase())) hostOf.set(h.toLowerCase(), name);
    if (isRecord(def.networks))
      for (const n of Object.values(def.networks))
        if (isRecord(n))
          for (const a of asArray(n.aliases).map(asString))
            if (a && !hostOf.has(a.toLowerCase())) hostOf.set(a.toLowerCase(), name);
  }
  const kinds = new Map<string, CanonicalNode["kind"]>();

  const serviceEntries = Object.entries(services);
  for (const [name, rawDef] of serviceEntries) {
    if (rawDef !== null && !isRecord(rawDef)) {
      issues.warn(`${F}.invalid_service`, `service "${name}" is not a mapping; skipped`, name);
      continue;
    }
    kinds.set(name, classify(name, asString((rawDef ?? {}).image)).kind);
  }

  for (const [name, rawDef] of serviceEntries) {
    if (rawDef !== null && !isRecord(rawDef)) continue;
    const def: Record<string, unknown> = rawDef ?? {};
    const ref = `service:${name}`;
    const path = ["services", name];
    const image = asString(def.image);
    const { kind, evidence } = classify(name, image);
    const std: Entry[] = [];
    const more: Entry[] = [];
    const env: Entry[] = [];
    let secretsInline = false;
    let privileged: boolean | undefined;

    if ("extends" in def)
      issues.warn(
        `${F}.extends_unsupported`,
        `service "${name}" uses \`extends\`; inherited settings are not imported (other files are never read)`,
        ref,
      );

    // ports
    const ports = asArray(def.ports)
      .map(parsePort)
      .filter((p): p is PortInfo => !!p);
    let pub: string | undefined;
    if (ports.some((p) => p.published && p.loopback === false)) pub = "true";
    else if (ports.length > 0 && ports.every((p) => p.loopback === true)) pub = "false";
    std.push(["image", image]);
    std.push(["public", pub]);
    std.push(["ports", csv(ports.map((p) => p.text))]);
    std.push([
      "expose",
      csv(
        asArray(def.expose)
          .map(asString)
          .filter((s): s is string => !!s),
      ),
    ]);

    // replicas
    const deploy = isRecord(def.deploy) ? def.deploy : {};
    std.push(["replicas", asString(deploy.replicas) ?? asString(def.scale)]);
    if (asString(deploy.mode)) more.push(["deploy_mode", asString(deploy.mode)]);

    // healthcheck
    if ("healthcheck" in def) {
      const hc = isRecord(def.healthcheck) ? def.healthcheck : {};
      const test = Array.isArray(hc.test) ? hc.test.map(asString) : [asString(hc.test)];
      const disabled =
        hc.disable === true || (test.length > 0 && test[0]?.toUpperCase() === "NONE");
      std.push(["healthcheck", disabled ? "false" : "true"]);
    }

    // privilege
    const caps = asArray(def.cap_add)
      .map(asString)
      .filter((s): s is string => !!s);
    const netMode = asString(def.network_mode);
    if (def.privileged === true) privileged = true;
    else if (def.privileged === false) privileged = false;
    if (caps.length) privileged = true;
    if (netMode === "host" || asString(def.pid) === "host" || asString(def.ipc) === "host")
      privileged = true;
    more.push(["cap_add", csv(caps)]);
    if (netMode) more.push(["network_mode", netMode]);
    if (netMode?.startsWith("service:"))
      explicit.push(edge(name, netMode.slice(8), "network_mode service", prov, path));
    if (asString(def.pid) === "host") more.push(["pid", "host"]);

    // volumes
    const binds: string[] = [];
    const volumes = asArray(def.volumes);
    volumes.forEach((v, i) => {
      const m = parseMount(v);
      if (!m) return;
      if (m.type === "volume" && m.source) {
        explicit.push({
          from: `service:${name}`,
          to: `volume:${m.source}`,
          provenance: prov(`${ref}->volume:${m.source}`, [...path, "volumes", i], {
            evidence: `volumes: mounted at ${m.target ?? "?"}`,
          }),
        });
      } else if (m.type === "bind" && m.source) {
        binds.push(`${m.source}:${m.target ?? "?"}`);
        if (SENSITIVE_HOST_PATH.test(m.source)) privileged = true;
      }
    });
    more.push(["binds", csv(binds)]);
    for (const from of keysOf(def.volumes_from)) {
      const target = from.replace(/^service:/, "").split(":")[0]!;
      if (from.startsWith("container:")) continue;
      explicit.push(edge(name, target, "volumes_from", prov, [...path, "volumes_from"]));
    }

    // networks
    const nets = keysOf(def.networks);
    let group: string | undefined;
    if (nets.length) {
      group = `network:${nets[0]}`;
      if (!Object.hasOwn(declaredNetworks, nets[0]!) && nets[0] !== "default")
        issues.warn(
          `${F}.undeclared_network`,
          `service "${name}" uses network "${nets[0]}", which is not declared`,
          ref,
        );
      if (nets[0] === "default" && !groups.some((g) => g.key === "network:default"))
        groups.push({ key: "network:default", label: "network: default" });
      more.push(["networks", csv(nets)]);
      const internal = nets.filter(
        (n) => isRecord(declaredNetworks[n]) && declaredNetworks[n].internal === true,
      );
      if (internal.length) more.push(["internal_networks", csv(internal)]);
    }

    // build
    if ("build" in def) {
      const b = def.build;
      if (typeof b === "string") more.push(["build_context", safeValue("build_context", b)]);
      else if (isRecord(b)) {
        more.push(["build_context", asString(b.context)]);
        more.push(["build_dockerfile", asString(b.dockerfile)]);
        more.push(["build_target", asString(b.target)]);
        for (const [k, v] of keyValues(b.args)) {
          if (v === undefined) {
            env.push([`build_arg:${k}`, "(from host)"]);
            continue;
          }
          const r = redact(k, v);
          secretsInline ||= r.inline;
          env.push([`build_arg:${k}`, r.text]);
        }
      }
    }

    // environment + inferred relationships
    const seenInferred = new Set<string>();
    for (const [k, v] of keyValues(def.environment)) {
      if (v === undefined) {
        env.push([`env:${k}`, "(from host)"]);
        continue;
      }
      const r = redact(k, v);
      secretsInline ||= r.inline;
      env.push([`env:${k}`, r.text]);
      for (const host of hostsIn(k, v)) {
        const target = hostOf.get(host);
        if (!target || target === name || seenInferred.has(target)) continue;
        seenInferred.add(target);
        inferred.push({
          from: ref,
          to: `service:${target}`,
          ...(kinds.get(target) === "queue" ? { interaction: "async_message" as const } : {}),
          provenance: prov(`${ref}->service:${target}`, [...path, "environment"], {
            inferred: true,
            evidence: `env ${k} -> ${host}`,
          }),
        });
      }
    }
    more.push(["env_file", csv(names(def.env_file, "path").map((s) => safeValue("env_file", s)))]);

    // secrets / configs: names only, files never read
    const secretNames = names(def.secrets, "source");
    const configNames = names(def.configs, "source");
    for (const s of secretNames)
      if (!Object.hasOwn(declaredSecrets, s))
        issues.warn(
          `${F}.undeclared_secret`,
          `service "${name}" uses undeclared secret "${s}"`,
          ref,
        );
    for (const c of configNames)
      if (!Object.hasOwn(declaredConfigs, c))
        issues.warn(
          `${F}.undeclared_config`,
          `service "${name}" uses undeclared config "${c}"`,
          ref,
        );

    std.push(["privileged", privileged === undefined ? undefined : String(privileged)]);
    std.push(["secrets_inline", secretsInline ? "true" : undefined]);
    more.push(["secrets", csv(secretNames)]);
    more.push(["configs", csv(configNames)]);
    more.push([
      "profiles",
      csv(
        asArray(def.profiles)
          .map(asString)
          .filter((s): s is string => !!s),
      ),
    ]);
    more.push(["container_name", asString(def.container_name)]);
    more.push(["hostname", asString(def.hostname)]);
    more.push(["restart", asString(def.restart)]);
    if (!image && "build" in def) more.push(["source", "build"]);

    // depends_on / links
    const dependsOn = def.depends_on;
    if (isRecord(dependsOn)) {
      for (const [dep, cfg] of Object.entries(dependsOn)) {
        const c = isRecord(cfg) ? asString(cfg.condition) : undefined;
        const optional = isRecord(cfg) && cfg.required === false;
        explicit.push(
          edge(
            name,
            dep,
            `depends_on${c ? ` (${c})` : ""}${optional ? " (optional)" : ""}`,
            prov,
            [...path, "depends_on", dep],
            kinds.get(dep),
          ),
        );
      }
    } else
      for (const dep of keysOf(dependsOn))
        explicit.push(edge(name, dep, "depends_on", prov, [...path, "depends_on"], kinds.get(dep)));
    for (const l of asArray(def.links).map(asString)) {
      if (!l) continue;
      const target = l.split(":")[0]!;
      explicit.push(edge(name, target, "links", prov, [...path, "links"], kinds.get(target)));
    }

    const attrs: Entry[] = [...std, ...more, ...env].filter(([, v]) => v !== undefined && v !== "");
    if (attrs.length > PROVENANCE_LIMITS.maxAttrs)
      issues.warnOnce(
        `${F}.attributes_truncated`,
        `service "${name}" has ${attrs.length} attributes (environment, build args, settings); only the first ${PROVENANCE_LIMITS.maxAttrs} are kept`,
        ref,
      );
    nodes.push({
      key: ref,
      label: name,
      ...(image ? { subtitle: image } : "build" in def ? { subtitle: "build" } : {}),
      kind,
      ...(group ? { group } : {}),
      provenance: prov(ref, path, {
        type: "service",
        evidence,
        attrs: Object.fromEntries(attrs) as Record<string, string>,
      }),
    });
  }

  // named volumes
  for (const [name, def] of Object.entries(declaredVolumes)) {
    const d = isRecord(def) ? def : {};
    const attrs: Entry[] = [
      ["driver", asString(d.driver)],
      ["external", d.external === true || isRecord(d.external) ? "true" : undefined],
      ["volume_name", asString(d.name)],
    ];
    nodes.push({
      key: `volume:${name}`,
      label: name,
      subtitle: "volume",
      kind: "document",
      provenance: prov(`volume:${name}`, ["volumes", name], {
        type: "volume",
        evidence: "top-level volumes",
        attrs: Object.fromEntries(attrs.filter(([, v]) => v !== undefined)) as Record<
          string,
          string
        >,
      }),
    });
  }
  for (const e of explicit)
    if (e.to.startsWith("volume:") && !Object.hasOwn(declaredVolumes, e.to.slice(7)))
      issues.warn(
        `${F}.undeclared_volume`,
        `${e.from} mounts volume "${e.to.slice(7)}", which is not declared under top-level volumes`,
        e.from,
      );

  const fileBase = file?.replace(/^.*[\\/]/, "").replace(/\.(ya?ml)$/i, "");
  const name = options.name ?? asString(root.name) ?? fileBase ?? "Docker Compose";
  return buildArchitecture(
    {
      format: F,
      id: options.diagramId ?? asString(root.name) ?? fileBase ?? "compose",
      name,
      nodes,
      edges: [...explicit, ...inferred],
      groups,
    },
    issues,
  );
}

function edge(
  from: string,
  to: string,
  evidence: string,
  prov: (ref: string, path: (string | number)[], extra?: Partial<Provenance>) => Provenance,
  path: (string | number)[],
  targetKind?: CanonicalNode["kind"],
): SpecEdge {
  return {
    from: `service:${from}`,
    to: `service:${to}`,
    ...(targetKind === "queue" ? { interaction: "async_message" as const } : {}),
    provenance: prov(`service:${from}->service:${to}`, path, { evidence }),
  };
}
