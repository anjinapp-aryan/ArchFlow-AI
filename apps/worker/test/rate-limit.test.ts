import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { defaultPromptLibrary } from "@archflow/llm-instructions";
import {
  FAKE_ENV,
  completion,
  scriptedFetch,
} from "../../../packages/llm-instructions/test/helpers.ts";
import {
  ALTERNATIVES,
  CHAT,
  requestBody,
} from "../../../packages/llm-instructions/test/assistant-fixtures.ts";
import { CONTEXT as EXPLAIN_CONTEXT } from "../../../packages/llm-instructions/test/explain-fixtures.ts";
import {
  ASSISTANT_PATH,
  EXPLAIN_PATH,
  API_PATH,
  RATE_LIMIT_PERIOD_SECONDS,
  createWorker,
  type RateLimiter,
  type WorkerEnv,
} from "../src/worker.ts";

/**
 * The 429 contract of every /api/* endpoint: a stable code, a message that says the limit is per
 * minute, `Retry-After` and `retryAfter` equal to the limiter period, and no provider call.
 * Mocked providers only.
 */
const SITE = "https://app.archflow-ai.workers.dev";
const reply = (v: unknown) => ({ status: 200, body: completion(JSON.stringify(v)) });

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
const env = (over: Partial<WorkerEnv> = {}): WorkerEnv => ({
  ASSETS: { fetch: () => Promise.resolve(new Response("static")) },
  AI_IP_LIMIT: limiter(10),
  AI_GLOBAL_LIMIT: limiter(100),
  ARCHFLOW_ALLOWED_ORIGIN: SITE,
  ...FAKE_ENV,
  ...over,
});
const post = (path: string, body: string): Request =>
  new Request(`${SITE}${path}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Origin: SITE,
      "Sec-Fetch-Site": "same-origin",
      "CF-Connecting-IP": "203.0.113.7",
    },
    body,
  });
const BODIES: Record<string, string> = {
  [API_PATH]: JSON.stringify({ prompt: "redis cache with spring boot" }),
  [EXPLAIN_PATH]: JSON.stringify({ mode: "architecture", context: EXPLAIN_CONTEXT }),
  [ASSISTANT_PATH]: requestBody("chat"),
};

async function call(
  request: Request,
  e: WorkerEnv,
  replies: Parameters<typeof scriptedFetch>[0] = [],
) {
  const provider = scriptedFetch(replies);
  const worker = createWorker({ library: defaultPromptLibrary(), fetch: provider.fetch });
  const res = await worker.fetch(request, e);
  return {
    status: res.status,
    headers: res.headers,
    body: JSON.parse(await res.text()) as Record<string, unknown>,
    calls: provider.calls,
  };
}

describe("429 responses", () => {
  it.each([API_PATH, EXPLAIN_PATH, ASSISTANT_PATH])(
    "%s per-IP limit: llm.rate_limited, per-minute message, Retry-After, no provider call",
    async (path) => {
      const r = await call(post(path, BODIES[path]!), env({ AI_IP_LIMIT: limiter(0) }), [
        reply(CHAT),
      ]);
      expect(r.status).toBe(429);
      expect(r.headers.get("Retry-After")).toBe(String(RATE_LIMIT_PERIOD_SECONDS));
      expect(r.headers.get("Content-Type")).toMatch(/^application\/json/);
      expect(r.body).toEqual({
        ok: false,
        code: "llm.rate_limited",
        message: expect.stringMatching(/per minute/) as unknown,
        retryAfter: RATE_LIMIT_PERIOD_SECONDS,
      });
      expect(r.body["message"]).toContain(`${RATE_LIMIT_PERIOD_SECONDS} seconds`);
      expect(r.body["message"]).toMatch(/alternatives counts as 3/);
      expect(r.calls).toHaveLength(0);
    },
  );

  it.each([API_PATH, EXPLAIN_PATH, ASSISTANT_PATH])(
    "%s site-wide limit: llm.busy with the same retry contract",
    async (path) => {
      const r = await call(post(path, BODIES[path]!), env({ AI_GLOBAL_LIMIT: limiter(0) }), [
        reply(CHAT),
      ]);
      expect(r.status).toBe(429);
      expect(r.headers.get("Retry-After")).toBe(String(RATE_LIMIT_PERIOD_SECONDS));
      expect(r.body).toMatchObject({
        ok: false,
        code: "llm.busy",
        retryAfter: RATE_LIMIT_PERIOD_SECONDS,
      });
      expect(r.body["message"]).toMatch(/per minute/);
      expect(r.calls).toHaveLength(0);
    },
  );

  it("alternatives that cannot pay their extra units get the same 429 and no provider call", async () => {
    const ip = limiter(2);
    const r = await call(
      post(ASSISTANT_PATH, requestBody("alternatives")),
      env({ AI_IP_LIMIT: ip }),
      [reply(ALTERNATIVES)],
    );
    expect(r.status).toBe(429);
    expect(r.headers.get("Retry-After")).toBe("60");
    expect(r.body).toMatchObject({ code: "llm.rate_limited", retryAfter: 60 });
    expect(r.calls).toHaveLength(0);
    expect(ip.keys).toHaveLength(3);
  });

  it("a full per-IP budget of 5 is spent by one alternatives call and two chats", async () => {
    const e = env({ AI_IP_LIMIT: limiter(5) });
    const alt = await call(post(ASSISTANT_PATH, requestBody("alternatives")), e, [
      reply(ALTERNATIVES),
    ]);
    expect(alt.status).toBe(200);
    for (let i = 0; i < 2; i++)
      expect((await call(post(ASSISTANT_PATH, requestBody("chat")), e, [reply(CHAT)])).status).toBe(
        200,
      );
    const sixth = await call(post(ASSISTANT_PATH, requestBody("chat")), e, [reply(CHAT)]);
    expect(sixth.status).toBe(429);
    expect(sixth.calls).toHaveLength(0);
  });

  it("successful and other error responses carry no Retry-After", async () => {
    const ok = await call(post(ASSISTANT_PATH, requestBody("chat")), env(), [reply(CHAT)]);
    expect(ok.status).toBe(200);
    expect(ok.headers.get("Retry-After")).toBeNull();
    const bad = await call(post(ASSISTANT_PATH, "{nope"), env());
    expect(bad.status).toBe(400);
    expect(bad.headers.get("Retry-After")).toBeNull();
  });
});

describe("Retry-After matches the configured limiter period (wrangler.jsonc, read only)", () => {
  it("both ratelimits bindings use a period equal to RATE_LIMIT_PERIOD_SECONDS", () => {
    const text = readFileSync(resolve(import.meta.dirname, "../../../wrangler.jsonc"), "utf8");
    const bindings = [...text.matchAll(/"name":\s*"(AI_\w+_LIMIT)"[^}]*"period":\s*(\d+)/g)].map(
      (m) => [m[1], Number(m[2])],
    );
    expect(bindings).toEqual([
      ["AI_IP_LIMIT", RATE_LIMIT_PERIOD_SECONDS],
      ["AI_GLOBAL_LIMIT", RATE_LIMIT_PERIOD_SECONDS],
    ]);
  });
});
