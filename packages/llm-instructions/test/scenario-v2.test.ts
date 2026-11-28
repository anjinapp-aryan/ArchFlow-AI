import { describe, expect, it } from "vitest";
import { textToAnimation } from "@archflow/scenario-synthesizer";
import { renderInstructions, validateScenario } from "../src/index.ts";

const step = (from: string, to: string, kind: string, label = "") => ({ from, to, kind, label });
const reply = (scenarios: unknown[], extra: Record<string, unknown> = {}) => ({
  title: "Checkout",
  request: "POST /orders",
  scenarios,
  monitors: [],
  ...extra,
});
const problems = (x: unknown): string => {
  const v = validateScenario(x);
  return v.ok ? "" : v.problems.join(" | ");
};

const SYNC = {
  name: "Payment ok",
  steps: [
    step("Client", "Order Service", "request", "POST /orders"),
    step("Order Service", "Payment Service", "request", "POST /payments"),
    step("Payment Service", "Order Service", "response", "201"),
    step("Order Service", "Kafka", "async", "OrderPlaced"),
    step("Order Service", "Client", "response", "201 Created"),
  ],
  failures: [{ from: "Order Service", to: "Payment Service", mode: "timeout", retries: 2 }],
};

describe("output schema 2 (Zod structure + semantic checks)", () => {
  it("renders named scenarios, async arrows, scoped failures and health checks", () => {
    const v = validateScenario(
      reply(
        [
          SYNC,
          {
            name: "Payment declined",
            steps: [
              step("Client", "Order Service", "request", "POST /orders"),
              step("Order Service", "Payment Service", "request", "POST /payments"),
              step("Payment Service", "Order Service", "response", "402 declined"),
              step("Order Service", "Client", "response", "402"),
            ],
          },
        ],
        {
          monitors: [
            {
              from: "Health Checks",
              to: ["Order Service", "Payment Service"],
              label: "GET /health every 30s",
            },
          ],
        },
      ),
    );
    expect(v.ok).toBe(true);
    if (!v.ok) return;
    expect(renderInstructions(v.scenario)).toBe(`title: Checkout
request: POST /orders
monitor: Health Checks -> Order Service, Payment Service : GET /health every 30s

scenario: Payment ok
Client -> Order Service : POST /orders
Order Service -> Payment Service : POST /payments
Payment Service -> Order Service : 201
Order Service ..> Kafka : OrderPlaced
Order Service -> Client : 201 Created
fail: Order Service -> Payment Service timeout retries 2

scenario: Payment declined
Client -> Order Service : POST /orders
Order Service -> Payment Service : POST /payments
Payment Service -> Order Service : 402 declined
Order Service -> Client : 402
`);
  });

  it("is closed and strict", () => {
    expect(problems(reply([{ ...SYNC, extra: 1 }]))).toMatch(
      /scenarios\[0\] has an unexpected field "extra"/,
    );
    expect(problems(reply([SYNC], { notes: "x" }))).toMatch(
      /reply has an unexpected field "notes"/,
    );
    expect(problems(reply([{ ...SYNC, steps: [step("A", "B", "reply")] }]))).toMatch(
      /scenarios\[0\]\.steps\[0\]\.kind must be one of "request", "response", "async"/,
    );
    expect(problems(reply([]))).toMatch(/scenarios is empty/);
    expect(problems(reply([SYNC, SYNC, SYNC, SYNC, SYNC]))).toMatch(/more than 4 entries/);
    expect(problems({ title: "T", scenarios: [{ name: "x" }] })).toMatch(/steps is missing/);
    expect(problems(reply([{ ...SYNC, failures: [{ ...SYNC.failures[0], retries: 7 }] }]))).toMatch(
      /retries is above 3/,
    );
  });

  it("checks that requests, responses and messages are consistent", () => {
    expect(problems(reply([{ name: "x", steps: [step("API", "DB", "response")] }]))).toMatch(
      /is a response, but "DB" has no unanswered request to "API"/,
    );
    expect(
      problems(
        reply([{ name: "x", steps: [step("API", "DB", "request"), step("DB", "API", "request")] }]),
      ),
    ).toMatch(/make it a response/);
    expect(
      problems(
        reply([
          { name: "x", steps: [step("API", "Kafka", "async"), step("API", "Kafka", "request")] },
        ]),
      ),
    ).toMatch(/both synchronous and asynchronous/);
    expect(
      problems(
        reply([
          {
            name: "x",
            steps: [step("API", "DB", "request"), step("DB", "API", "response")],
            failures: [{ from: "DB", to: "API", mode: "error", retries: 1 }],
          },
        ]),
      ),
    ).toMatch(/"DB" sends no request to "API" in this scenario/);
    expect(problems(reply([SYNC, { ...SYNC, name: "payment OK" }]))).toMatch(/is used twice/);
  });

  it("keeps health checks apart from requests", () => {
    expect(
      problems(
        reply([SYNC], { monitors: [{ from: "Order Service", to: ["Kafka"], label: "ping" }] }),
      ),
    ).toMatch(/also sends or receives requests/);
    expect(
      problems(reply([SYNC], { monitors: [{ from: "Checks", to: ["Billing"], label: "ping" }] })),
    ).toMatch(/checks "Billing", which takes part in no scenario/);
  });

  it("refuses names the instruction grammar would misread", () => {
    expect(problems(reply([{ name: "x", steps: [step("1. API", "DB", "async")] }]))).toMatch(
      /list marker/,
    );
    expect(problems(reply([{ name: "x", steps: [step("Scenario", "DB", "async")] }]))).toMatch(
      /keyword/,
    );
    expect(problems(reply([{ name: "x", steps: [step("A..B", "DB", "async")] }]))).toMatch(
      /reserved/,
    );
  });

  it("the rendered scenarios animate as written: shared components, one flow per scenario", () => {
    const v = validateScenario(reply([SYNC, { ...SYNC, name: "Retry free", failures: [] }]));
    if (!v.ok) throw new Error(v.problems.join());
    const r = textToAnimation(renderInstructions(v.scenario));
    expect(r.ok && r.warnings).toEqual([]);
    if (!r.ok) return;
    expect(r.document.diagram.nodes.map((n) => n.label)).toEqual([
      "Client",
      "Order Service",
      "Payment Service",
      "Kafka",
    ]);
    const flows = r.document.scenario!.flows.map((f) => f.label);
    expect(flows).toEqual(expect.arrayContaining(["Payment ok", "Retry free"]));
    const packets = r.document.scenario!.events.filter((e) => e.type === "packet");
    // 5 + 5 steps, plus 2 failed attempts only in the first scenario (the failure is scoped)
    expect(packets).toHaveLength(12);
    const kafkaId = r.document.diagram.nodes.find((n) => n.label === "Kafka")!.id;
    const kafka = packets.filter((p) => p.type === "packet" && p.to === kafkaId);
    expect(kafka.map((p) => p.type === "packet" && [p.variant, p.shape])).toEqual([
      ["event", "envelope"],
      ["event", "envelope"],
    ]);
  });
});
