import { describe, expect, it } from "vitest";
import { defaultPromptLibrary, type FetchLike } from "@archflow/llm-instructions";
import {
  FAKE_ENV,
  FAKE_KEYS,
  REDIS_SCENARIO,
  completion,
  scriptedFetch,
} from "../../../packages/llm-instructions/test/helpers.ts";
import { CONTEXT, REPLY } from "../../../packages/llm-instructions/test/explain-fixtures.ts";
import { createWorker, type RateLimiter, type WorkerEnv } from "../src/worker.ts";

/**
 * `POST /api/explain` in the production Worker: the same origin, JSON, rate-limit and
 * fail-closed checks as `/api/instructions`, a separate 24 KB body cap, mocked providers only.
 */
const SITE = "https://app.archflow-ai.workers.dev";
const EXPLAIN = `${SITE}/api/explain`;
const INSTRUCTIONS = `${SITE}/api/instructions`;
const OK = { status: 200, body: completion(JSON.stringify(REPLY)) };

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

function env(over: Partial<WorkerEnv> = {}): WorkerEnv {
  return {
    ASSETS: { fetch: () => Promise.resolve(new Response("static")) },
    AI_IP_LIMIT: limiter(5),
    AI_GLOBAL_LIMIT: limiter(30),
    ARCHFLOW_ALLOWED_ORIGIN: SITE,
    ...FAKE_ENV,
    ...over,
  };
}

function post(body: string, headers: Record<string, string> = {}, url = EXPLAIN): Request {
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
  });
}
const explainBody = (extra: Record<string, unknown> = {}) =>
  JSON.stringify({ mode: "architecture", context: CONTEXT, ...extra });

async function call(request: Request, e: WorkerEnv, fetch: FetchLike = scriptedFetch([]).fetch) {
  const logs: string[] = [];
  const worker = createWorker({ library: defaultPromptLibrary(), fetch, log: (l) => logs.push(l) });
  const res = await worker.fetch(request, e);
  const raw = await res.text();
  return {
    status: res.status,
    headers: res.headers,
    raw,
    logs,
    body: JSON.parse(raw) as Record<string, unknown>,
  };
}

describe("/api/explain", () => {
  it("returns a checked explanation through the shared handler", async () => {
    const { fetch, calls } = scriptedFetch([OK]);
    const r = await call(post(explainBody()), env(), fetch);
    expect(r.status).toBe(200);
    expect(r.body["ok"]).toBe(true);
    expect((r.body["meta"] as Record<string, unknown>)["mode"]).toBe("architecture");
    expect(calls).toHaveLength(1);
    expect(r.headers.get("cache-control")).toBe("no-store");
    expect(r.logs.some((l) => l.startsWith("[explain] 200 gemini"))).toBe(true);
    for (const k of Object.values(FAKE_KEYS)) {
      expect(r.raw).not.toContain(k);
      expect(r.logs.join("\n")).not.toContain(k);
    }
  });

  it("POST only, same origin only, JSON only", async () => {
    const e = env();
    expect((await call(new Request(EXPLAIN), e)).status).toBe(405);
    expect((await call(post(explainBody(), { Origin: "https://evil.example" }), e)).status).toBe(
      403,
    );
    expect((await call(post(explainBody(), { "Sec-Fetch-Site": "cross-site" }), e)).status).toBe(
      403,
    );
    expect((await call(post(explainBody(), { "Content-Type": "text/plain" }), e)).status).toBe(415);
    const other = await call(post(explainBody(), {}, "https://evil.example/api/explain"), env());
    expect(other.status).toBe(403);
  });

  it("has its own 24 KB cap: bodies above 4 KB pass, above 24 KB are refused", async () => {
    const { fetch } = scriptedFetch([OK]);
    const padded = explainBody({
      context: { ...CONTEXT, name: "x".repeat(150) },
      focusId: undefined,
    });
    const big = JSON.stringify({
      mode: "architecture",
      context: {
        ...CONTEXT,
        components: [
          ...CONTEXT.components,
          ...Array.from({ length: 60 }, (_, i) => ({
            id: `n${i}`,
            label: "x".repeat(90),
            kind: "service",
          })),
        ],
      },
    });
    expect(big.length).toBeGreaterThan(4096);
    expect(big.length).toBeLessThan(24 * 1024);
    expect((await call(post(big), env(), fetch)).status).toBe(200);
    expect((await call(post(padded), env(), scriptedFetch([OK]).fetch)).status).toBe(200);

    const huge = "x".repeat(24 * 1024 + 1);
    const r = await call(post(huge), env());
    expect(r.status).toBe(413);
    expect(r.body["code"]).toBe("input.too_long");
    const declared = await call(post("{}", { "Content-Length": String(30_000) }), env());
    expect(declared.status).toBe(413);
  });

  it("shares the rate-limit bindings and fails closed without them", async () => {
    const ip = limiter(1);
    const global = limiter(30);
    const e = env({ AI_IP_LIMIT: ip, AI_GLOBAL_LIMIT: global });
    expect((await call(post(explainBody()), e, scriptedFetch([OK]).fetch)).status).toBe(200);
    const second = await call(post(explainBody()), e);
    expect(second.status).toBe(429);
    expect(second.body["code"]).toBe("llm.rate_limited");
    expect(ip.keys).toEqual(["ip:203.0.113.7", "ip:203.0.113.7"]);
    // the instructions endpoint draws from the same per-IP budget
    expect(
      (await call(post(JSON.stringify({ prompt: "redis cache" }), {}, INSTRUCTIONS), e)).status,
    ).toBe(429);

    const { fetch, calls } = scriptedFetch([OK]);
    const closed = await call(post(explainBody()), env({ AI_IP_LIMIT: undefined }), fetch);
    expect(closed.status).toBe(503);
    expect(closed.body["code"]).toBe("llm.not_configured");
    expect(calls).toHaveLength(0);
  });

  it("invalid requests are refused before any provider call", async () => {
    const { fetch, calls } = scriptedFetch([OK]);
    for (const b of [
      explainBody({ extra: true }),
      JSON.stringify({ mode: "evil", context: CONTEXT }),
      "{not json",
    ]) {
      const r = await call(post(b), env(), fetch);
      expect(r.status, b).toBe(400);
      expect(r.body["code"]).toBe("input.invalid");
    }
    expect(calls).toHaveLength(0);
  });

  it("/api/instructions is unchanged: 4 KB cap and the same reply", async () => {
    const tooBig = JSON.stringify({ prompt: "x".repeat(5000) });
    const r = await call(post(tooBig, {}, INSTRUCTIONS), env());
    expect(r.status).toBe(413);
    const { fetch } = scriptedFetch([
      { status: 200, body: completion(JSON.stringify(REDIS_SCENARIO)) },
    ]);
    const ok = await call(
      post(JSON.stringify({ prompt: "redis cache" }), {}, INSTRUCTIONS),
      env(),
      fetch,
    );
    expect(ok.status).toBe(200);
    expect(typeof ok.body["instructions"]).toBe("string");
    expect(ok.logs.some((l) => l.startsWith("[llm] 200"))).toBe(true);
  });
});
