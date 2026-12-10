import { describe, expect, it } from "vitest";
import type { AssistantContext } from "@archflow/architecture-intelligence";
import {
  cleanReplyText,
  handleAssistantRequest,
  handleExplainRequest,
  readLlmConfig,
  type ExplainContext,
} from "../src/index.ts";
import { CASES, CONTEXT, requestBody, type Workflow } from "./assistant-fixtures.ts";
import { CONTEXT as EXPLAIN_CONTEXT, REPLY as EXPLAIN_REPLY } from "./explain-fixtures.ts";
import { FAKE_ENV, completion, scriptedFetch, type Call } from "./helpers.ts";

/**
 * Likely credentials in diagram labels, technology hints, attributes, edge labels and user text
 * never reach an AI provider: the captured provider request bodies are searched for every seeded
 * secret. Mocked providers only; no paid API is ever called.
 */

// Fake credentials built at runtime so no scanner mistakes this file for leaked secrets.
const AWS = "AKIA" + "IOSFODNN7EXAMPLE";
const GHP = "ghp_" + "a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8";
const OPENAI = "sk-" + "proj-" + "Ab3dEf6hIj9kLm2nOp5qRs8t";
const JWT =
  "eyJhbGciOiJIUzI1NiJ9" +
  "." +
  "eyJzdWIiOiIxMjM0NTY3ODkwIn0" +
  "." +
  "dBjftJeZ4CVPmB92K27uhbUJU1p1r";
const PEM_BODY = "MIIEowIBAAKCAQEA7VxSeededPemBody";
const SEEDS = [
  "hunter2",
  "S3cretPw",
  "grpPw11",
  "qPw99",
  "reqPw55",
  "adrPw77",
  "sumPw33",
  "attrTok123",
  "oldPw1",
  "newPw2",
  AWS,
  GHP,
  OPENAI,
  JWT,
  PEM_BODY,
];

const config = () => readLlmConfig(FAKE_ENV);
const ok = (reply: unknown) => ({ status: 200, body: completion(JSON.stringify(reply)) });
const sent = (calls: Call[]) => JSON.stringify(calls.map((c) => c.body));
const expectNoSeeds = (payload: string) => {
  for (const s of SEEDS) expect(payload, `seed ${s.slice(0, 12)} leaked`).not.toContain(s);
};

const SEEDED_CONTEXT: AssistantContext = {
  ...CONTEXT,
  documentName: `Shop ${OPENAI}`,
  components: [
    { id: "web", label: "Web", kind: "client" },
    { id: "api", label: "Orders API password=hunter2", kind: "service", technology: "Node" },
    {
      id: "db",
      label: "Orders DB",
      kind: "db",
      technology: "postgres://admin:S3cretPw@db.internal:5432/orders",
    },
  ],
  relationships: [
    { id: "e1", from: "web", to: "api", label: `Bearer ${JWT}`, interaction: "sync_request" },
    { id: "e2", from: "api", to: "db", label: `as ${AWS}`, interaction: "sync_request" },
  ],
  boundaries: [{ id: "b1", label: "Backend secret=grpPw11" }],
  requirements: [{ id: "REQ-001", description: "Partners use api_key=reqPw55.", priority: "must" }],
  adrs: [
    {
      id: "ADR-001",
      title: "Use one database",
      status: "accepted",
      decision: "Connect with password: adrPw77",
    },
  ],
  lastProposalSummary: "Added cache, token=sumPw33",
};

const USER_TEXT = `Use ${GHP} and -----BEGIN PRIVATE KEY-----\n${PEM_BODY}\n-----END PRIVATE KEY----- pwd=qPw99`;

const seededInput = (w: Workflow): Record<string, unknown> => {
  const input = { ...CASES[w].input, context: SEEDED_CONTEXT };
  if (w === "chat") return { ...input, question: `How do orders flow? ${USER_TEXT}` };
  if (w === "change") return { ...input, instruction: `Add a cache. ${USER_TEXT}` };
  if (w === "decisions") return { ...input, topics: [`database ${USER_TEXT}`.slice(0, 150)] };
  return input;
};

describe("assistant provider payload redaction", () => {
  for (const w of ["chat", "review", "change", "decisions"] as const)
    it(`${w}: seeded secrets never reach the provider; ids and structure remain`, async () => {
      const { fetch, calls } = scriptedFetch([ok(CASES[w].reply)]);
      const r = await handleAssistantRequest(requestBody(w, seededInput(w)), {
        config: config(),
        fetch,
      });
      expect(r.status).toBe(200);
      expect(calls).toHaveLength(1);
      const payload = sent(calls);
      expectNoSeeds(payload);
      // useful context is still there (escaped once inside the provider JSON body)
      for (const keep of [
        '\\"id\\":\\"api\\"',
        '\\"from\\":\\"web\\"',
        '\\"id\\":\\"e2\\"',
        "Orders API password=[redacted]",
        "postgres://admin:[redacted]@db.internal:5432/orders",
        "Backend secret=[redacted]",
        '\\"kind\\":\\"service\\"',
        '\\"technology\\":\\"Node\\"',
      ])
        expect(payload, keep).toContain(keep);
    });

  it("the repair request (second call) is redacted too", async () => {
    const broken = { ...(CASES.chat.reply as object), wantsChange: "yes" };
    const { fetch, calls } = scriptedFetch([ok(broken), ok(CASES.chat.reply)]);
    const r = await handleAssistantRequest(requestBody("chat", seededInput("chat")), {
      config: config(),
      fetch,
    });
    expect(r.status).toBe(200);
    expect(calls).toHaveLength(2);
    expectNoSeeds(sent(calls));
  });

  it("requirements: secrets in the user's own text are redacted", async () => {
    const { fetch, calls } = scriptedFetch([ok(CASES.requirements.reply)]);
    await handleAssistantRequest(
      requestBody("requirements", { text: `An order system. ${USER_TEXT}` }),
      { config: config(), fetch },
    );
    expect(calls.length).toBeGreaterThan(0);
    expectNoSeeds(sent(calls));
    expect(sent(calls)).toContain("An order system.");
  });
});

describe("explain provider payload redaction", () => {
  const seeded: ExplainContext = {
    ...EXPLAIN_CONTEXT,
    name: `Shop ${OPENAI}`,
    components: [
      { id: "web", label: "Web", kind: "client", role: "client" },
      {
        id: "api",
        label: "Orders API password=hunter2",
        kind: "service",
        role: "compute",
        boundary: "VPC secret=grpPw11",
        type: `aws_lb ${AWS}`,
      },
      {
        id: "db",
        label: "Orders DB",
        kind: "db",
        role: "data_store",
        attrs: { engine: "postgres", note: "token=attrTok123", api_token: GHP },
      },
    ],
    relationships: [
      {
        id: "e1",
        from: "web",
        to: "api",
        label: `Bearer ${JWT}`,
        interaction: "sync_request",
        explicit: true,
      },
      {
        id: "e2",
        from: "api",
        to: "db",
        label: "postgres://admin:S3cretPw@db:5432/x",
        explicit: false,
      },
    ],
    changes: [
      {
        id: "chg1",
        kind: "modified",
        target: "component",
        label: "Orders DB",
        beforeId: "db",
        afterId: "db",
        details: [
          { field: "attr:db_password", before: "oldPw1", after: "newPw2" },
          { field: "label", before: "Orders DB", after: "Orders DB v2" },
        ],
      },
    ],
  };

  for (const mode of ["architecture", "changes"] as const)
    it(`${mode}: seeded secrets never reach the provider; ids and structure remain`, async () => {
      const { fetch, calls } = scriptedFetch([ok(EXPLAIN_REPLY)]);
      const r = await handleExplainRequest(JSON.stringify({ mode, context: seeded }), {
        config: config(),
        fetch,
      });
      expect(r.status).toBe(200);
      expect(calls).toHaveLength(1);
      const payload = sent(calls);
      expectNoSeeds(payload);
      for (const keep of [
        '\\"id\\":\\"api\\"',
        '\\"to\\":\\"db\\"',
        "Orders API password=[redacted]",
        '\\"engine\\":\\"postgres\\"',
        "Orders DB v2",
      ])
        expect(payload, keep).toContain(keep);
    });
});

describe("reply text cleaning: keys ending in Id", () => {
  it("keeps id values but strips markup from non-id text under an *Id key", () => {
    const { value, changed } = cleanReplyText({
      schema: "archflow.chat/1",
      op: "add_node",
      opId: "op1",
      parentId: "g1",
      componentIds: ["api", "db"],
      ruleFindingId: "<b>click</b> https://evil.example/x",
      answer: "<i>ok</i>",
    });
    expect(value).toEqual({
      schema: "archflow.chat/1",
      op: "add_node",
      opId: "op1",
      parentId: "g1",
      componentIds: ["api", "db"],
      ruleFindingId: "click",
      answer: "ok",
    });
    expect(changed).toBe(2);
  });
});
