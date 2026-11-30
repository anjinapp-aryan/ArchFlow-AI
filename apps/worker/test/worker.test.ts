import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  PROMPTS_DIR,
  defaultPromptLibrary,
  promptHash,
  type FetchLike,
  type PromptLibrary,
} from "@archflow/llm-instructions";
import {
  FAKE_ENV,
  FAKE_KEYS,
  REDIS_SCENARIO,
  completion,
  scriptedFetch,
} from "../../../packages/llm-instructions/test/helpers.ts";
import { createWorker, type RateLimiter, type WorkerEnv } from "../src/worker.ts";
// @ts-expect-error: plain ESM build script without type declarations
import { buildWorker } from "../build.mjs";

/**
 * The production Worker: routing (static assets vs API), request checks, rate limits, the
 * reused LLM handler with mocked providers (never a real provider call), Gemini -> Groq ->
 * NVIDIA failover, and the prompt library embedded by the build.
 */
const SITE = "https://app.archflow-ai.workers.dev";
const API = `${SITE}/api/instructions`;
const OK = { status: 200, body: completion(JSON.stringify(REDIS_SCENARIO)) };

/** A fixed-window limiter per key, like the Workers Rate Limiting binding (one location). */
function limiter(limit: number): RateLimiter & { keys: string[] } {
  const counts = new Map<string, number>();
  const keys: string[] = [];
  return {
    keys,
    limit: ({ key }) => {
      keys.push(key);
      const n = (counts.get(key) ?? 0) + 1;
      counts.set(key, n);
      return Promise.resolve({ success: n <= limit });
    },
  };
}

interface Setup {
  env: WorkerEnv;
  assets: string[];
  logs: string[];
}
function setup(over: Partial<WorkerEnv> = {}): Setup {
  const assets: string[] = [];
  const env: WorkerEnv = {
    ASSETS: {
      fetch: (r) => {
        assets.push(new URL(r.url).pathname);
        return Promise.resolve(new Response("static", { status: 200 }));
      },
    },
    AI_IP_LIMIT: limiter(5),
    AI_GLOBAL_LIMIT: limiter(30),
    ARCHFLOW_ALLOWED_ORIGIN: SITE,
    ...FAKE_ENV,
    ...over,
  };
  return { env, assets, logs: [] };
}

function post(
  body: string,
  headers: Record<string, string> = {},
  url = API,
  init: RequestInit = {},
): Request {
  return new Request(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Origin: SITE,
      "Sec-Fetch-Site": "same-origin",
      "CF-Connecting-IP": "203.0.113.7",
      ...headers,
    },
    body,
    ...init,
  });
}
const prompt = (p: string) => JSON.stringify({ prompt: p });

async function call(
  request: Request,
  s: Setup,
  fetch: FetchLike = scriptedFetch([]).fetch,
): Promise<{ status: number; body: Record<string, unknown>; headers: Headers; raw: string }> {
  const worker = createWorker({
    library: defaultPromptLibrary(),
    fetch,
    log: (l) => s.logs.push(l),
  });
  const res = await worker.fetch(request, s.env);
  const raw = await res.text();
  return {
    status: res.status,
    headers: res.headers,
    raw,
    body: res.headers.get("content-type")?.includes("json")
      ? (JSON.parse(raw) as Record<string, unknown>)
      : {},
  };
}

const leaks = (text: string) => Object.values(FAKE_KEYS).filter((k) => text.includes(k));

describe("routing", () => {
  it("every non-API path is served by the static assets binding, untouched", async () => {
    const s = setup();
    for (const path of ["/", "/index.html", "/assets/app-0123456789.js", "/nope", "/apix"]) {
      const r = await call(new Request(`${SITE}${path}`), s);
      expect(r.raw, path).toBe("static");
    }
    expect(s.assets).toEqual(["/", "/index.html", "/assets/app-0123456789.js", "/nope", "/apix"]);
  });

  it("only /api/instructions exists under /api/ (the stats endpoint is local-only)", async () => {
    const s = setup();
    for (const path of ["/api", "/api/", "/api/instructions/stats", "/api/other"]) {
      const r = await call(new Request(`${SITE}${path}`), s);
      expect(r.status, path).toBe(404);
      expect(r.body["code"]).toBe("http.not_found");
    }
    expect(s.assets).toEqual([]);
  });

  it("the API accepts POST only", async () => {
    const r = await call(new Request(API), setup());
    expect(r.status).toBe(405);
    expect(r.headers.get("allow")).toBe("POST");
  });

  it("API responses carry their own security headers and are never cached", async () => {
    const r = await call(post("{}"), setup());
    expect(r.headers.get("content-type")).toBe("application/json; charset=utf-8");
    expect(r.headers.get("cache-control")).toBe("no-store");
    expect(r.headers.get("x-content-type-options")).toBe("nosniff");
    expect(r.headers.get("content-security-policy")).toBe(
      "default-src 'none'; frame-ancestors 'none'",
    );
    expect(r.headers.get("access-control-allow-origin")).toBeNull();
  });
});

describe("request checks (before any provider call)", () => {
  const cases: [string, Request, number, string][] = [
    [
      "no Origin (scripted client)",
      post(prompt("redis cache"), { Origin: "" }),
      403,
      "http.origin",
    ],
    [
      "another site's Origin",
      post(prompt("redis cache"), { Origin: "https://evil.example" }),
      403,
      "http.origin",
    ],
    [
      "Sec-Fetch-Site cross-site",
      post(prompt("redis cache"), { "Sec-Fetch-Site": "cross-site" }),
      403,
      "http.origin",
    ],
    [
      "another host name",
      post(prompt("redis cache"), {}, "https://preview.archflow-ai.workers.dev/api/instructions"),
      403,
      "http.host",
    ],
    ["not JSON", post(prompt("redis cache"), { "Content-Type": "text/plain" }), 415, "http.type"],
    ["body over 4 KB", post(prompt("a".repeat(5000))), 413, "input.too_long"],
    ["invalid JSON", post("{nope"), 400, "input.invalid"],
    ["extra field", post(JSON.stringify({ prompt: "redis", x: 1 })), 400, "input.invalid"],
    ["too short", post(prompt("ab")), 400, "input.too_short"],
    ["too long", post(prompt("a ".repeat(200))), 400, "input.too_long"],
  ];
  it.each(cases)("%s", async (_name, request, status, code) => {
    const provider = scriptedFetch([OK]);
    const r = await call(request, setup(), provider.fetch);
    expect(r.status).toBe(status);
    expect(r.body["code"]).toBe(code);
    expect(provider.calls).toHaveLength(0);
  });

  it("a streamed body without Content-Length is capped while it is read", async () => {
    const big = new TextEncoder().encode(prompt("a".repeat(5000)));
    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        for (let i = 0; i < big.length; i += 1000) c.enqueue(big.slice(i, i + 1000));
        c.close();
      },
    });
    const provider = scriptedFetch([OK]);
    const r = await call(
      post("", {}, API, { body: stream, duplex: "half" } as RequestInit),
      setup(),
      provider.fetch,
    );
    expect(r.status).toBe(413);
    expect(provider.calls).toHaveLength(0);
  });

  it("refuses to run without the allowed origin configured", async () => {
    const r = await call(post(prompt("redis cache")), setup({ ARCHFLOW_ALLOWED_ORIGIN: "" }));
    expect(r.status).toBe(503);
  });
});

describe("rate limits", () => {
  it("5 per minute per client IP; another IP is not affected", async () => {
    const s = setup();
    const statuses: number[] = [];
    for (let i = 0; i < 6; i++) statuses.push((await call(post(prompt("ab")), s)).status);
    expect(statuses).toEqual([400, 400, 400, 400, 400, 429]);
    const other = await call(post(prompt("ab"), { "CF-Connecting-IP": "198.51.100.9" }), s);
    expect(other.status).toBe(400);
    expect((s.env.AI_IP_LIMIT as ReturnType<typeof limiter>).keys).toContain("ip:198.51.100.9");
  });

  it("a site-wide limit caps all clients together", async () => {
    const s = setup({ AI_GLOBAL_LIMIT: limiter(2) });
    const statuses: number[] = [];
    for (let i = 0; i < 3; i++)
      statuses.push(
        (await call(post(prompt("ab"), { "CF-Connecting-IP": `192.0.2.${i}` }), s)).status,
      );
    expect(statuses).toEqual([400, 400, 429]);
  });

  it("a limited request reaches no provider and says when to retry", async () => {
    const s = setup({ AI_IP_LIMIT: limiter(0) });
    const provider = scriptedFetch([OK]);
    const r = await call(post(prompt("redis cache with spring boot")), s, provider.fetch);
    expect(r.status).toBe(429);
    expect(r.body["code"]).toBe("llm.rate_limited");
    expect(r.headers.get("retry-after")).toBe("60");
    expect(provider.calls).toHaveLength(0);
  });

  it("fails closed: without the rate limit bindings no provider is called", async () => {
    for (const missing of ["AI_IP_LIMIT", "AI_GLOBAL_LIMIT"]) {
      const s = setup({ [missing]: undefined });
      const provider = scriptedFetch([OK]);
      const r = await call(post(prompt("redis cache with spring boot")), s, provider.fetch);
      expect(r.status, missing).toBe(503);
      expect(provider.calls).toHaveLength(0);
    }
  });
});

describe("conversion through the shared LLM handler (mocked providers)", () => {
  it("one line becomes validated instructions; keys stay in the Authorization header", async () => {
    const s = setup();
    const provider = scriptedFetch([OK]);
    const r = await call(post(prompt("Redis cache with Spring Boot")), s, provider.fetch);
    expect(r.status).toBe(200);
    expect(r.body["ok"]).toBe(true);
    expect(r.body["provider"]).toBe("gemini");
    expect(String(r.body["instructions"])).toContain("Client -> Spring Boot API");
    const meta = r.body["meta"] as Record<string, unknown>;
    expect(meta["promptVersion"]).toBe(defaultPromptLibrary().manifest.promptVersion);
    expect(provider.calls).toHaveLength(1);
    expect(provider.calls[0]!.url).toBe(
      "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions",
    );
    expect(provider.calls[0]!.headers["Authorization"]).toBe(`Bearer ${FAKE_KEYS.GEMINI_API_KEY}`);
    expect(provider.calls[0]!.body["model"]).toBe(FAKE_ENV.GEMINI_MODEL);
    expect(leaks(r.raw + [...r.headers].join("\n") + s.logs.join("\n"))).toEqual([]);
    expect(s.logs.join("\n")).not.toContain("Redis cache with Spring Boot");
  });

  it("fails over Gemini -> Groq -> NVIDIA in order", async () => {
    const provider = scriptedFetch([{ status: 500 }, { status: 429 }, OK]);
    const r = await call(post(prompt("Redis cache with Spring Boot")), setup(), provider.fetch);
    expect(r.status).toBe(200);
    expect(r.body["provider"]).toBe("nvidia");
    expect(provider.calls.map((c) => new URL(c.url).host)).toEqual([
      "generativelanguage.googleapis.com",
      "api.groq.com",
      "integrate.api.nvidia.com",
    ]);
    expect(
      (r.body["attempts"] as { provider: string; outcome: string }[]).map(
        (a) => `${a.provider}:${a.outcome}`,
      ),
    ).toEqual(["gemini:http_error", "groq:rate_limited", "nvidia:ok"]);
  });

  it("a provider key that is not set skips that provider", async () => {
    const provider = scriptedFetch([OK]);
    const r = await call(
      post(prompt("Redis cache with Spring Boot")),
      setup({ GEMINI_API_KEY: undefined }),
      provider.fetch,
    );
    expect(r.body["provider"]).toBe("groq");
    expect(provider.calls).toHaveLength(1);
  });

  it("all providers failing gives 502 without leaking keys", async () => {
    const provider = scriptedFetch([{ status: 401 }, "network-error", { status: 500 }]);
    const r = await call(post(prompt("Redis cache with Spring Boot")), setup(), provider.fetch);
    expect(r.status).toBe(502);
    expect(r.body["code"]).toBe("llm.unavailable");
    expect(leaks(r.raw)).toEqual([]);
  });

  it("a provider that never answers times out (504)", async () => {
    const provider = scriptedFetch(["hang"]);
    const r = await call(
      post(prompt("Redis cache with Spring Boot")),
      setup({ LLM_PROVIDER: "gemini", ARCHFLOW_LLM_TIMEOUT_MS: "1000" }),
      provider.fetch,
    );
    expect(r.status).toBe(504);
    expect(r.body["code"]).toBe("llm.timeout");
  });

  it("without any provider key: 503 with a plain public message (no setup hints)", async () => {
    const s = setup({ GEMINI_API_KEY: "", GROQ_API_KEY: "", NVIDIA_API_KEY: "" });
    const provider = scriptedFetch([OK]);
    const r = await call(post(prompt("Redis cache with Spring Boot")), s, provider.fetch);
    expect(r.status).toBe(503);
    expect(r.body["code"]).toBe("llm.not_configured");
    expect(String(r.body["message"])).not.toMatch(/\.env|API_KEY|web:serve/);
    expect(provider.calls).toHaveLength(0);
  });

  it("an invalid model reply is rejected by the shared schema and the next provider is used", async () => {
    const provider = scriptedFetch([
      { status: 200, body: completion('{"title": "x", "steps": []}') },
      OK,
    ]);
    const r = await call(post(prompt("Redis cache with Spring Boot")), setup(), provider.fetch);
    expect(r.body["provider"]).toBe("groq");
    expect((r.body["attempts"] as { outcome: string }[])[0]!.outcome).toBe("bad_reply");
  });
});

describe("the built Worker bundle (apps/worker/build.mjs)", () => {
  let dir = "";
  let code = "";
  let promptVersion = "";
  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "archflow-worker-"));
    const r = (await buildWorker({ write: false })) as { code: string; promptVersion: string };
    code = r.code;
    promptVersion = r.promptVersion;
  }, 60_000);
  afterAll(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  /** The library object that the build embedded (esbuild names the define's value). */
  async function embedded(): Promise<PromptLibrary> {
    const file = join(dir, "inspect.mjs");
    const exported = code.replace(
      /export\s*\{\s*index_default as default\s*\};?\s*$/,
      "export { index_default as default, define_ARCHFLOW_PROMPT_LIBRARY_default as library };",
    );
    expect(exported, "bundle ends with the default export").not.toBe(code);
    writeFileSync(file, exported);
    return ((await import(pathToFileURL(file).href)) as { library: PromptLibrary }).library;
  }

  it("embeds exactly the prompt files recorded in the manifest", async () => {
    const lib = await embedded();
    const manifest = JSON.parse(
      readFileSync(join(PROMPTS_DIR, "versions/prompt-manifest.json"), "utf8"),
    ) as PromptLibrary["manifest"];
    expect(promptVersion).toBe(manifest.promptVersion);
    expect(lib.manifest.promptVersion).toBe(manifest.promptVersion);
    expect(lib.modified).toEqual([]);
    const docs = [...lib.core, ...lib.domains, ...lib.examples];
    expect(docs.map((d) => d.path).sort()).toEqual(Object.keys(manifest.files).sort());
    for (const d of docs) {
      expect(d.sha256, d.path).toBe(manifest.files[d.path]!.sha256);
      expect(promptHash(readFileSync(join(PROMPTS_DIR, d.path), "utf8")), d.path).toBe(d.sha256);
    }
  });

  it("refuses to build when a prompt file changed without a manifest update", async () => {
    const copy = join(dir, "prompts");
    cpSync(PROMPTS_DIR, copy, { recursive: true });
    const f = join(copy, "domains", "redis.md");
    writeFileSync(f, readFileSync(f, "utf8") + "\nAn unrecorded edit.\n");
    await expect(buildWorker({ promptsDir: copy, write: false })).rejects.toThrow(
      /differ from the manifest: domains\/redis\.md/,
    );
  });

  it("contains no dynamic code and no credentials", () => {
    expect(code).not.toMatch(/\beval\(|new Function\(/);
    // provider key formats (Google, Groq, NVIDIA)
    expect(code).not.toMatch(
      /AIza[0-9A-Za-z_-]{30,}|gsk_[0-9A-Za-z]{20,}|nvapi-[0-9A-Za-z_-]{20,}/,
    );
    expect(code).not.toMatch(/_API_KEY\s*[:=]\s*["'`][^"'`]/);
  });

  it("runs end to end with the embedded library (providers mocked through fetch)", async () => {
    const file = join(dir, "worker.mjs");
    writeFileSync(file, code);
    const mod = (await import(pathToFileURL(file).href)) as {
      default: ReturnType<typeof createWorker>;
    };
    const provider = scriptedFetch([{ status: 503 }, OK]);
    const real = globalThis.fetch;
    globalThis.fetch = provider.fetch as unknown as typeof fetch;
    try {
      const s = setup();
      const res = await mod.default.fetch(post(prompt("Redis cache with Spring Boot")), s.env);
      const body = (await res.json()) as Record<string, unknown>;
      expect(res.status).toBe(200);
      expect(body["provider"]).toBe("groq");
      expect((body["meta"] as Record<string, unknown>)["promptVersion"]).toBe(promptVersion);
      expect(provider.calls.map((c) => new URL(c.url).host)).toEqual([
        "generativelanguage.googleapis.com",
        "api.groq.com",
      ]);
      // the system prompt sent is the one composed from the embedded library
      const system = (provider.calls[0]!.body["messages"] as { content: string }[])[0]!.content;
      expect(system).toContain("Domain guidance");
    } finally {
      globalThis.fetch = real;
    }
  });

  it("wrangler.jsonc points at this bundle and routes only /api/* to it", () => {
    const text = readFileSync(resolve(PROMPTS_DIR, "../../../wrangler.jsonc"), "utf8");
    expect(text).toContain('"main": "./apps/worker/dist/index.js"');
    expect(text).toMatch(/"run_worker_first":\s*\["\/api\/\*"\]/);
    expect(text).toContain('"nodejs_compat"');
    expect(text).not.toMatch(/_API_KEY"\s*:/);
  });
});
