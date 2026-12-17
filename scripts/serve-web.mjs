#!/usr/bin/env node
// Minimal local static server for apps/web/dist that applies dist/_headers exactly as
// Cloudflare Static Assets would (path patterns `/x`, `/dir/*`, `/*`). Local preview and e2e
// tests only; binds to 127.0.0.1. Usage: node scripts/serve-web.mjs [port]
//
// `GET /api/instructions/stats` reports per-provider attempts, success rate and latency of this
// process (names and numbers only).
// It also serves `POST /api/instructions` (one line -> architecture instructions through the LLM
// provider configured in ArchFlow's own `.env.local`). The provider call and its key stay in this
// process. In production the same handler runs in the Cloudflare Worker (apps/worker).
// `POST /api/explain` ("Explain with AI") uses the same checks, usage limits and provider
// configuration, with its own 24 KB body cap. `POST /api/assistant` (architecture assistant) does
// the same with a 48 KB cap; its `alternatives` workflow counts as three usage units.
import { createServer } from "node:http";
import { existsSync, readFileSync, statSync } from "node:fs";
import { extname, join, normalize, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { parseEnv } from "node:util";
import {
  ASSISTANT_BODY_LIMIT,
  ASSISTANT_WORKFLOW_WEIGHT,
  EXPLAIN_BODY_LIMIT,
  PROMPT_LIMITS,
  createProviderStats,
  defaultPromptLibrary,
  handleAssistantRequest,
  handleExplainRequest,
  handleInstructionsRequest,
  peekAssistantWorkflow,
  readLlmConfig,
} from "../packages/llm-instructions/src/index.ts";

// ARCHFLOW_DIST serves another copy of the build (e.g. a frozen snapshot for long QA runs)
const defaultRoot = process.env.ARCHFLOW_DIST
  ? resolve(process.env.ARCHFLOW_DIST)
  : resolve(fileURLToPath(new URL("../apps/web/dist", import.meta.url)));
const TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".json": "application/json",
  ".txt": "text/plain; charset=utf-8",
  ".wasm": "application/wasm",
};

function parseHeaders(text) {
  const rules = [];
  let cur;
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    if (!/^\s/.test(line)) {
      cur = { pattern: line.trim(), headers: [] };
      rules.push(cur);
    } else if (cur) {
      const i = line.indexOf(":");
      cur.headers.push([line.slice(0, i).trim(), line.slice(i + 1).trim()]);
    }
  }
  return rules;
}
const matches = (pattern, path) =>
  pattern.endsWith("*") ? path.startsWith(pattern.slice(0, -1)) : pattern === path;

const repoRoot = resolve(fileURLToPath(new URL("..", import.meta.url)));

/**
 * ArchFlow's own environment: `.env.local` at the repository root (git-ignored), overridden by
 * real environment variables. Nothing outside this repository is read.
 */
/** Version of the prompt library in use (no prompt text). */
function promptInfo() {
  const lib = defaultPromptLibrary();
  return {
    version: `${lib.manifest.promptVersion}${lib.modified.length ? "+modified" : ""}`,
    outputSchema: lib.manifest.outputSchema,
    domains: lib.domains.map((d) => `${d.id}@${d.version}`),
  };
}

export function loadLocalEnv(file = join(repoRoot, ".env.local")) {
  const fromFile = existsSync(file) ? parseEnv(readFileSync(file, "utf8")) : {};
  return { ...fromFile, ...process.env };
}

// Usage limits for the paid provider: one conversion at a time, at most 30 per 10 minutes.
const RATE = { windowMs: 10 * 60_000, max: 30 };

function apiHandler(port, llm) {
  const config = readLlmConfig(llm.env ?? loadLocalEnv());
  const stats = createProviderStats();
  let busy = false;
  const recent = [];
  const send = (res, status, body, rules, path = "/api/instructions") => {
    for (const r of rules)
      if (matches(r.pattern, path)) for (const [k, v] of r.headers) res.setHeader(k, v);
    res.writeHead(status, {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
    });
    res.end(JSON.stringify(body));
  };
  const err = (code, message) => ({ ok: false, code, message });
  return (req, res, rules, pathname) => {
    const explain = pathname === "/api/explain";
    const assistant = pathname === "/api/assistant";
    const maxBody = assistant
      ? ASSISTANT_BODY_LIMIT
      : explain
        ? EXPLAIN_BODY_LIMIT
        : PROMPT_LIMITS.maxBodyBytes;
    // only this page may call it: same host (no DNS rebinding), same origin, JSON (forces a
    // CORS preflight from any other site, which is never answered)
    const host = req.headers.host ?? "";
    const own = [`127.0.0.1:${port()}`, `localhost:${port()}`];
    if (!own.includes(host)) return send(res, 403, err("http.host", "Forbidden host."), rules);
    const origin = req.headers.origin;
    if (origin !== undefined && origin !== `http://${host}`)
      return send(res, 403, err("http.origin", "Cross-origin requests are refused."), rules);
    if (pathname === "/api/instructions/stats") {
      if (req.method !== "GET") {
        res.setHeader("Allow", "GET");
        return send(res, 405, err("http.method", "Use GET."), rules);
      }
      return send(
        res,
        200,
        {
          ok: true,
          configured: config.ok,
          order: config.ok ? config.config.routes.map((r) => `${r.id}/${r.model}`) : [],
          timeoutMs: config.ok ? config.config.timeoutMs : null,
          providers: stats.snapshot(),
          prompt: promptInfo(),
        },
        rules,
      );
    }
    if (req.method !== "POST") {
      res.setHeader("Allow", "POST");
      return send(res, 405, err("http.method", "Use POST."), rules);
    }
    if (!/^application\/json\s*(;|$)/i.test(req.headers["content-type"] ?? ""))
      return send(res, 415, err("http.type", "Send application/json."), rules);
    const now = Date.now();
    while (recent.length && now - recent[0] > RATE.windowMs) recent.shift();
    if (busy || recent.length >= RATE.max)
      return send(
        res,
        429,
        err(
          "llm.busy",
          busy ? "A conversion is already running." : "Too many conversions; wait a few minutes.",
        ),
        rules,
      );

    const chunks = [];
    let size = 0;
    let tooBig = false;
    req.on("data", (c) => {
      size += c.length;
      if (size > maxBody) tooBig = true;
      else chunks.push(c);
    });
    req.on("end", async () => {
      if (tooBig) return send(res, 413, err("input.too_long", "Request too large."), rules);
      busy = true;
      recent.push(Date.now());
      if (assistant) {
        // an expensive workflow uses several units of the same budget
        const w = peekAssistantWorkflow(Buffer.concat(chunks).toString("utf8"));
        for (let i = 1; i < (w ? ASSISTANT_WORKFLOW_WEIGHT[w] : 1); i++) recent.push(Date.now());
      }
      const ctrl = new AbortController();
      const onClose = () => {
        if (!res.writableEnded) ctrl.abort();
      };
      res.on("close", onClose);
      const started = Date.now();
      try {
        const deps = {
          config,
          signal: ctrl.signal,
          stats,
          ...(llm.fetch ? { fetch: llm.fetch } : {}),
        };
        const raw = Buffer.concat(chunks).toString("utf8");
        if (assistant) {
          const r = await handleAssistantRequest(raw, deps);
          const tries = (r.body.attempts ?? [])
            .map((a) => `${a.provider} ${a.outcome} ${a.ms} ms`)
            .join("; ");
          if (!llm.quiet)
            console.log(
              `[assistant] ${r.status} ${r.body.ok ? `${r.body.workflow} ${r.body.provider} ${r.body.model} prompt ${r.body.meta.promptVersion} dropped ${r.body.dropped}` : r.body.code} ${Date.now() - started} ms${tries ? ` (${tries})` : ""}`,
            );
          return send(res, r.status, r.body, rules, pathname);
        }
        if (explain) {
          const r = await handleExplainRequest(raw, deps);
          const tries = (r.body.attempts ?? [])
            .map((a) => `${a.provider} ${a.outcome} ${a.ms} ms`)
            .join("; ");
          if (!llm.quiet)
            console.log(
              `[explain] ${r.status} ${r.body.ok ? `${r.body.provider} ${r.body.model} prompt ${r.body.meta.promptVersion} ${r.body.meta.mode} dropped ${r.body.dropped}` : r.body.code} ${Date.now() - started} ms${tries ? ` (${tries})` : ""}`,
            );
          return send(res, r.status, r.body, rules, pathname);
        }
        const r = await handleInstructionsRequest(raw, deps);
        // one log line: outcome and timing only (never the prompt, the reply or credentials)
        const tries = (r.body.attempts ?? [])
          .map((a) => `${a.provider} ${a.outcome} ${a.ms} ms`)
          .join("; ");
        if (!llm.quiet)
          console.log(
            `[llm] ${r.status} ${r.body.ok ? `${r.body.provider} ${r.body.model} prompt ${r.body.meta.promptVersion} [${r.body.meta.domains.map((d) => `${d.id}@${d.version}`).join(" ") || "no domain"}] ${r.body.meta.scenarioId}` : r.body.code} ${Date.now() - started} ms${tries ? ` (${tries})` : ""}`,
          );
        send(res, r.status, r.body, rules);
      } catch {
        send(res, 500, err("llm.internal", "The conversion failed unexpectedly."), rules);
      } finally {
        busy = false;
        res.off("close", onClose);
      }
    });
  };
}

/**
 * options.llm: { env?, fetch?, quiet? } - tests inject an environment and a mock fetch so no
 * provider is ever called from CI.
 * options.root: serve another build folder (the browser tests' build with the automation hook,
 * `apps/web/build.mjs --test-hooks --out <dir>`); default apps/web/dist or ARCHFLOW_DIST.
 */
export function startServer(port = 0, options = {}) {
  const root = options.root ? resolve(options.root) : defaultRoot;
  if (!existsSync(join(root, "index.html")))
    throw new Error(`${root} is not built (npm run web:build)`);
  const rules = parseHeaders(readFileSync(join(root, "_headers"), "utf8"));
  let server;
  const api = apiHandler(() => server.address().port, options.llm ?? {});
  server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    if (
      url.pathname === "/api/instructions" ||
      url.pathname === "/api/instructions/stats" ||
      url.pathname === "/api/explain" ||
      url.pathname === "/api/assistant"
    )
      return api(req, res, rules, url.pathname);
    let path;
    try {
      path = decodeURIComponent(url.pathname);
    } catch {
      res.writeHead(400, { "Content-Type": "text/plain" });
      res.end("bad request");
      return;
    }
    const file = normalize(join(root, path === "/" ? "index.html" : path));
    if (
      !file.startsWith(root + sep) ||
      !existsSync(file) ||
      !statSync(file).isFile() ||
      path.includes("_headers")
    ) {
      res.writeHead(404, { "Content-Type": "text/plain" });
      res.end("not found");
      return;
    }
    for (const r of rules)
      if (matches(r.pattern, path)) for (const [k, v] of r.headers) res.setHeader(k, v);
    res.setHeader("Content-Type", TYPES[extname(file)] ?? "application/octet-stream");
    res.end(readFileSync(file));
  });
  return new Promise((ok) => server.listen(port, "127.0.0.1", () => ok(server)));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const server = await startServer(Number(process.argv[2] ?? 8788));
  console.log(`[serve] http://127.0.0.1:${server.address().port}/  (Ctrl+C to stop)`);
}
