import { describe, expect, it } from "vitest";
import { defaultPromptLibrary, type FetchLike } from "@archflow/llm-instructions";
import {
  FAKE_ENV,
  FAKE_KEYS,
  completion,
  scriptedFetch,
} from "../../../packages/llm-instructions/test/helpers.ts";
import {
  ALTERNATIVES,
  CHAT,
  requestBody,
} from "../../../packages/llm-instructions/test/assistant-fixtures.ts";
import { createWorker, type RateLimiter, type WorkerEnv } from "../src/worker.ts";

/**
 * `POST /api/assistant` in the production Worker: the same origin, JSON, rate-limit and
 * fail-closed checks as the other endpoints, a 48 KB body cap, alternatives weighted 3. Mocked
 * providers only.
 */
const SITE = "https://app.archflow-ai.workers.dev";
const URL_ = `${SITE}/api/assistant`;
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
function env(over: Partial<WorkerEnv> = {}): WorkerEnv {
  return {
    ASSETS: { fetch: () => Promise.resolve(new Response("static")) },
    AI_IP_LIMIT: limiter(10),
    AI_GLOBAL_LIMIT: limiter(100),
    ARCHFLOW_ALLOWED_ORIGIN: SITE,
    ...FAKE_ENV,
    ...over,
  };
}
function post(body: string, headers: Record<string, string> = {}, url = URL_): Request {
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

describe("/api/assistant", () => {
  it("returns a checked reply through the shared handler and logs outcome only", async () => {
    const { fetch, calls } = scriptedFetch([reply(CHAT)]);
    const r = await call(post(requestBody("chat")), env(), fetch);
    expect(r.status).toBe(200);
    expect(r.body["ok"]).toBe(true);
    expect((r.body["meta"] as Record<string, unknown>)["workflow"]).toBe("chat");
    expect(calls).toHaveLength(1);
    expect(r.headers.get("cache-control")).toBe("no-store");
    expect(r.logs.some((l) => l.startsWith("[assistant] 200 chat gemini"))).toBe(true);
    for (const k of Object.values(FAKE_KEYS)) {
      expect(r.raw).not.toContain(k);
      expect(r.logs.join("\n")).not.toContain(k);
    }
    expect(r.logs.join("\n")).not.toContain("How do orders flow");
  });

  it("POST only, same origin only, JSON only", async () => {
    const e = env();
    const b = requestBody("chat");
    expect((await call(new Request(URL_), e)).status).toBe(405);
    expect((await call(post(b, { Origin: "https://evil.example" }), e)).status).toBe(403);
    expect((await call(post(b, { "Sec-Fetch-Site": "cross-site" }), e)).status).toBe(403);
    expect((await call(post(b, { "Content-Type": "text/plain" }), e)).status).toBe(415);
    expect((await call(post(b, {}, "https://evil.example/api/assistant"), env())).status).toBe(403);
    expect((await call(post(b, {}, `${SITE}/api/other`), e)).status).toBe(404);
  });

  it("has a 48 KB cap", async () => {
    const huge = "x".repeat(48 * 1024 + 1);
    const r = await call(post(huge), env());
    expect(r.status).toBe(413);
    expect(r.body["code"]).toBe("input.too_long");
    const declared = await call(post("{}", { "Content-Length": String(60_000) }), env());
    expect(declared.status).toBe(413);
    // a body above the 24 KB explain cap but below 48 KB still reaches validation
    const mid = JSON.stringify({
      workflow: "requirements",
      input: { text: "x" },
      pad: "y".repeat(30_000),
    });
    expect((await call(post(mid), env())).status).toBe(400);
  });

  it("shares the rate-limit bindings, charges alternatives three units, fails closed", async () => {
    const ip = limiter(4);
    const e = env({ AI_IP_LIMIT: ip, AI_GLOBAL_LIMIT: limiter(100) });
    const alt = scriptedFetch([reply(ALTERNATIVES)]);
    expect((await call(post(requestBody("alternatives")), e, alt.fetch)).status).toBe(200);
    expect(ip.keys).toHaveLength(3);
    expect(
      (await call(post(requestBody("chat")), e, scriptedFetch([reply(CHAT)]).fetch)).status,
    ).toBe(200);
    const limited = await call(post(requestBody("chat")), e);
    expect(limited.status).toBe(429);
    expect(limited.body["code"]).toBe("llm.rate_limited");
    // an alternatives call that cannot pay its extra units is refused before any provider call
    const e2 = env({ AI_IP_LIMIT: limiter(2) });
    const { fetch, calls } = scriptedFetch([reply(ALTERNATIVES)]);
    expect((await call(post(requestBody("alternatives")), e2, fetch)).status).toBe(429);
    expect(calls).toHaveLength(0);

    const closed = await call(post(requestBody("chat")), env({ AI_IP_LIMIT: undefined }), fetch);
    expect(closed.status).toBe(503);
    expect(closed.body["code"]).toBe("llm.not_configured");
    expect(calls).toHaveLength(0);
  });

  it("invalid requests are refused before any provider call; missing keys give a public message", async () => {
    const { fetch, calls } = scriptedFetch([reply(CHAT)]);
    for (const b of [JSON.stringify({ workflow: "evil", input: {} }), "{not json"]) {
      const r = await call(post(b), env(), fetch);
      expect(r.status).toBe(400);
      expect(r.body["code"]).toBe("input.invalid");
    }
    expect(calls).toHaveLength(0);
    const none = await call(
      post(requestBody("chat")),
      env({ GEMINI_API_KEY: "", GROQ_API_KEY: "", NVIDIA_API_KEY: "" }),
      fetch,
    );
    expect(none.status).toBe(503);
    expect(String(none.body["message"])).not.toContain(".env.local");
  });
});
