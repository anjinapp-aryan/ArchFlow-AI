import { describe, expect, it } from "vitest";
import { validateAwsHierarchy } from "@archflow/aws-architecture";
import {
  bindProposal,
  buildAssistantContext,
  checkAwsDocument,
  previewChange,
  proposalToDocument,
  sanitizeAlternatives,
  sanitizeChangeProposal,
  sanitizeProposal,
  type ArchitectureProposal,
  type ChangeProposal,
} from "@archflow/architecture-intelligence";
import {
  AWS_GUIDANCE_ID,
  composeAssistantPrompt,
  defaultPromptLibrary,
  handleAssistantRequest,
  readAssistantRequest,
  readLlmConfig,
  type LlmConfig,
} from "../src/index.ts";
import { readAssistantResponse } from "../../../apps/web/src/assistant-client.ts";
import {
  AWS_REQUEST,
  AWS_SERVERLESS,
  AWS_SPEC,
  AWS_THREE_TIER,
  withComponent,
} from "../../architecture-intelligence/test/assistant-aws-fixtures.ts";
import { CASES, CONTEXT, requestBody } from "./assistant-fixtures.ts";
import { FAKE_ENV, FAKE_KEYS, completion, scriptedFetch } from "./helpers.ts";

/**
 * AWS architecture generation through the real server handler and the browser's re-parse.
 * Mocked providers only: every model reply here is hand-written JSON; no API is called.
 */

const lib = defaultPromptLibrary();
const ok = (reply: unknown) => ({ status: 200, body: completion(JSON.stringify(reply)) });
function config(): LlmConfig {
  const c = readLlmConfig(FAKE_ENV);
  if (!c.ok) throw new Error(c.message);
  return c.config;
}
const run = (body: string, fetch: ReturnType<typeof scriptedFetch>["fetch"]) =>
  handleAssistantRequest(body, { config: { ok: true, config: config() }, fetch });
const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;
const systemOf = (call: { body: Record<string, unknown> }): string =>
  (call.body["messages"] as { content: string }[])[0]!.content;
const archBody = () => JSON.stringify({ workflow: "architecture", input: { spec: AWS_SPEC } });

describe("AWS guidance selection", () => {
  const compose = (body: string) => {
    const r = readAssistantRequest(body);
    if (!r.ok) throw new Error(r.message);
    return composeAssistantPrompt(lib, r.request);
  };

  it("adds the AWS prompt and the generated vocabularies to AWS requests", () => {
    const p = compose(JSON.stringify({ workflow: "requirements", input: { text: AWS_REQUEST } }));
    const guide = lib.assistant!.workflows.find((d) => d.id === AWS_GUIDANCE_ID)!;
    expect(p.system).toContain(guide.body);
    expect(p.system).toContain('AWS service ids (the only allowed values of "service"):');
    expect(p.system).toContain("aws.elb.alb");
    expect(p.system).toContain("aws.subnet.private");
    expect(p.meta.guidance).toEqual([{ id: AWS_GUIDANCE_ID, version: guide.version }]);
    // bounded: the guidance and the lists stay well under the size of a modest prompt
    expect(p.system.length).toBeLessThan(40_000);
  });

  it("selects it for an AWS diagram context even without AWS words", () => {
    const r = proposalToDocument(AWS_THREE_TIER);
    if (!r.ok) throw new Error(r.errors.join());
    const context = buildAssistantContext(r.document);
    const p = compose(
      JSON.stringify({ workflow: "change", input: { instruction: "Add a cache", context } }),
    );
    expect(p.meta.guidance?.map((g) => g.id)).toEqual([AWS_GUIDANCE_ID]);
  });

  it("leaves non-AWS requests and other workflows unchanged", () => {
    for (const w of ["requirements", "architecture", "change", "chat", "review"] as const) {
      const p = compose(requestBody(w));
      expect(p.meta.guidance, w).toBeUndefined();
      expect(p.system).not.toContain("AWS architecture guidance");
    }
    const chat = compose(
      requestBody("chat", { question: "Is AWS RDS a good fit?", history: [], context: CONTEXT }),
    );
    expect(chat.meta.guidance).toBeUndefined();
  });
});

describe("example request end to end (mocked model reply)", () => {
  it("requirements: explicit and inferred requirements, assumptions and gaps survive", async () => {
    const { fetch, calls } = scriptedFetch([ok(AWS_SPEC)]);
    const r = await run(
      JSON.stringify({ workflow: "requirements", input: { text: AWS_REQUEST } }),
      fetch,
    );
    if (!r.body.ok) throw new Error(r.body.message);
    expect(systemOf(calls[0]!)).toContain("AWS architecture guidance");
    const spec = r.body.result as typeof AWS_SPEC;
    expect(spec.requirements.filter((q) => q.origin === "explicit")).toHaveLength(5);
    expect(spec.requirements.find((q) => q.id === "REQ-006")!.origin).toBe("inferred");
    expect(spec.assumptions.map((a) => a.id)).toEqual(["ASM-001", "ASM-002"]);
    expect(spec.gaps.map((g) => g.id)).toEqual(["GAP-001"]);
  });

  it("architecture: server handler -> browser re-parse -> valid AWS canonical document", async () => {
    const { fetch, calls } = scriptedFetch([ok(AWS_THREE_TIER)]);
    const r = await run(archBody(), fetch);
    expect(r.status).toBe(200);
    if (!r.body.ok) throw new Error(r.body.message);
    expect(calls).toHaveLength(1);
    expect(systemOf(calls[0]!)).toContain("AWS architecture guidance");
    expect(r.body.meta.repaired).toBe(false);
    const sent = JSON.stringify(r.body);
    for (const k of Object.values(FAKE_KEYS)) expect(sent).not.toContain(k);

    // the browser: closed schema, then the shared sanitizer, then the canonical mapping
    const parsed = readAssistantResponse("architecture", r.status, JSON.parse(sent));
    if (!parsed.ok) throw new Error(parsed.message);
    const clean = sanitizeProposal(parsed.reply, AWS_SPEC);
    if (!clean.ok) throw new Error(clean.errors.join("; "));
    const d = proposalToDocument(clean.proposal, { name: clean.proposal.name });
    if (!d.ok) throw new Error(d.errors.join("; "));
    const doc = d.document;
    expect(doc.schemaMinor).toBe(6);
    expect(validateAwsHierarchy(doc).errors).toEqual([]);
    expect(checkAwsDocument(doc, true).errors).toEqual([]);
    const kinds = doc.diagram.groups.map((g) => g.kind);
    expect(kinds.filter((k) => k === "aws.availability-zone")).toHaveLength(2);
    expect(kinds.filter((k) => k === "aws.subnet.public")).toHaveLength(2);
    expect(kinds.filter((k) => k === "aws.subnet.private").length).toBeGreaterThanOrEqual(2);
    expect(kinds.filter((k) => k === "aws.auto-scaling-group")).toHaveLength(2);
    const services = doc.diagram.nodes.map((n) => n.service);
    expect(services).toContain("aws.elb.alb");
    expect(services.filter((s) => s === "aws.ec2")).toHaveLength(2);
    const rds = doc.diagram.nodes.filter((n) => n.service === "aws.rds");
    expect(rds.length).toBeGreaterThanOrEqual(1);
    for (const n of rds) expect(n.config?.["multiAz"]).toBe("true");
    // the ASGs sit in the private application subnets, one per AZ
    const parent = new Map(doc.diagram.groups.map((g) => [g.id, g]));
    for (const g of doc.diagram.groups.filter((x) => x.kind === "aws.auto-scaling-group"))
      expect(parent.get(g.parentId!)!.kind).toBe("aws.subnet.private");
  });

  it("a database in a public subnet is refused, repaired once, then reported", async () => {
    const bad = withComponent(AWS_THREE_TIER, "db", { boundaryId: "pub-a" });
    const { fetch, calls } = scriptedFetch([ok(bad), ok(AWS_THREE_TIER)]);
    const r = await run(archBody(), fetch);
    if (!r.body.ok) throw new Error(r.body.message);
    expect(r.body.meta.repaired).toBe(true);
    expect(calls).toHaveLength(2);
    // the model saw the exact placement problem
    const repairUser = (calls[1]!.body["messages"] as { content: string }[])[1]!.content;
    expect(repairUser).toMatch(/public subnet|service_bad_parent/);

    const always = scriptedFetch([ok(bad), ok(bad), ok(bad), ok(bad)]);
    const r2 = await run(archBody(), always.fetch);
    expect(r2.status).toBe(502);
    expect(r2.body.ok === false && r2.body.code).toBe("llm.invalid_reply");
  });

  it("an unknown service id is refused", async () => {
    const bad = withComponent(AWS_THREE_TIER, "web-a", { service: "aws.hyper-compute" });
    const { fetch } = scriptedFetch([ok(bad), ok(bad), ok(bad), ok(bad)]);
    const r = await run(archBody(), fetch);
    expect(r.body.ok).toBe(false);
    // and the browser refuses it too, even if a server let it through
    const s = sanitizeProposal(bad);
    expect(s.ok).toBe(false);
  });

  it("SVG, HTML and script in labels and config values are stripped before anyone sees them", async () => {
    const bad = clone(AWS_THREE_TIER);
    const alb = bad.components.find((c) => c.id === "alb")!;
    alb.label = 'ALB <svg onload="alert(1)"><script>alert(1)</script></svg>';
    alb.config = { scheme: "<b>internet-facing</b>", note: "javascript:alert(1)" };
    bad.overview = "<img src=x onerror=alert(1)> Three tiers";
    const { fetch } = scriptedFetch([ok(bad)]);
    const r = await run(archBody(), fetch);
    if (!r.body.ok) throw new Error(r.body.message);
    const text = JSON.stringify(r.body.result);
    for (const bad of ["<svg", "<script", "<img", "onerror=alert", "javascript:", "<b>"])
      expect(text).not.toContain(bad);
    const p = r.body.result as ArchitectureProposal;
    expect(p.components.find((c) => c.id === "alb")!.config!["scheme"]).toBe("internet-facing");
    const d = proposalToDocument(p);
    expect(d.ok).toBe(true);
  });
});

describe("AWS alternatives (mocked)", () => {
  it("two AWS alternatives are returned and each maps to an AWS document", async () => {
    const set = {
      schema: "archflow.alternatives/1",
      alternatives: [AWS_THREE_TIER, AWS_SERVERLESS],
      recommendation: {
        alternativeId: "ALT-A",
        why: "Meets the explicit EC2 and RDS requirements.",
        sacrifices: "Higher fixed cost.",
        keyAssumptions: ["Steady traffic"],
        betterAlternativeWhen: ["Traffic is spiky"],
      },
    };
    const { fetch, calls } = scriptedFetch([ok(set)]);
    const r = await run(
      JSON.stringify({ workflow: "alternatives", input: { spec: AWS_SPEC, count: 2 } }),
      fetch,
    );
    if (!r.body.ok) throw new Error(r.body.message);
    expect(systemOf(calls[0]!)).toContain("AWS architecture guidance");
    const parsed = readAssistantResponse(
      "alternatives",
      r.status,
      JSON.parse(JSON.stringify(r.body)),
    );
    if (!parsed.ok) throw new Error(parsed.message);
    const s = sanitizeAlternatives(parsed.reply, AWS_SPEC);
    if (!s.ok) throw new Error(s.errors.join("; "));
    for (const a of s.set.alternatives) {
      const d = proposalToDocument(a);
      if (!d.ok) throw new Error(d.errors.join("; "));
      expect(validateAwsHierarchy(d.document).errors).toEqual([]);
    }
  });
});

describe("AWS change proposals (mocked)", () => {
  const doc = (() => {
    const r = proposalToDocument(AWS_THREE_TIER);
    if (!r.ok) throw new Error(r.errors.join());
    return r.document;
  })();
  const context = buildAssistantContext(doc);
  const base = { reason: "Cache hot reads", requirementIds: [], adrIds: [] };
  const reply: ChangeProposal = {
    schema: "archflow.change/1",
    id: "CHG-1",
    summary: "Add ElastiCache in the data subnet",
    operations: [
      {
        ...base,
        opId: "op1",
        op: "add_node",
        node: {
          id: "cache",
          label: "ElastiCache",
          kind: "cache",
          groupId: "data-a",
          service: "aws.elasticache",
          config: { engine: "redis" },
        },
      },
      {
        ...base,
        opId: "op2",
        op: "add_edge",
        edge: { id: "r20", from: "web-a", to: "cache", label: "GET", interaction: "sync_request" },
      },
      {
        ...base,
        opId: "op3",
        op: "add_node",
        node: {
          id: "ghost",
          label: "Ghost",
          kind: "service",
          groupId: "app-a",
          service: "aws.ghost",
        },
      },
    ],
    expectedBenefits: ["Fewer database reads"],
    risks: ["Stale reads"],
  };
  const body = JSON.stringify({
    workflow: "change",
    input: { instruction: "Add a Redis cache for the app servers", context },
  });

  it("adds an AWS service through proposal -> preview -> approval; unknown services are dropped", async () => {
    const { fetch } = scriptedFetch([ok(reply)]);
    const r = await run(body, fetch);
    if (!r.body.ok) throw new Error(r.body.message);
    expect(r.body.dropped).toBe(1);
    const parsed = readAssistantResponse("change", r.status, JSON.parse(JSON.stringify(r.body)));
    if (!parsed.ok) throw new Error(parsed.message);
    const clean = sanitizeChangeProposal(parsed.reply, doc);
    expect(clean.proposal.operations.map((o) => o.opId)).toEqual(["op1", "op2"]);
    const bound = bindProposal(clean.proposal, doc);
    expect(bound.baseFingerprint).toBe(context.fingerprint);
    // nothing is applied before approval: the document is untouched
    expect(doc.diagram.nodes.some((n) => n.id === "cache")).toBe(false);
    const preview = previewChange(doc, bound, ["op1", "op2"]);
    if (!preview.ok) throw new Error(preview.message);
    const cache = preview.after.diagram.nodes.find((n) => n.id === "cache")!;
    expect(cache).toMatchObject({ service: "aws.elasticache", groupId: "data-a" });
    expect(validateAwsHierarchy(preview.after).errors).toEqual([]);
    // partial approval keeps dependencies honest
    const partial = previewChange(doc, bound, ["op2"]);
    expect(partial.ok === false && partial.code).toBe("change.invalid");
  });

  it("stale detection: an edit made after the proposal refuses it", () => {
    const bound = bindProposal(sanitizeChangeProposal(reply, doc).proposal, doc);
    const edited = clone(doc);
    edited.diagram.nodes.find((n) => n.id === "db")!.config = { multiAz: "false" };
    const r = previewChange(edited, bound, "all");
    expect(r.ok === false && r.code).toBe("change.stale");
  });

  it("existing non-AWS change cases still pass", async () => {
    const { fetch } = scriptedFetch([ok(CASES.change.reply)]);
    const r = await run(requestBody("change"), fetch);
    expect(r.body.ok).toBe(true);
  });
});
