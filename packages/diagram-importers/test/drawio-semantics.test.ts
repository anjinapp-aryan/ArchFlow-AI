import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { CanonicalDocument } from "@archflow/canonical-model";
import { importDrawio, type ImportIssue, type ImportResult } from "../src/index.ts";
import { parseBool, parseDurationMs } from "../src/drawio.ts";

const model = (cells: string): string =>
  `<mxfile><diagram id="p" name="P"><mxGraphModel><root><mxCell id="0"/><mxCell id="1" parent="0"/>${cells}</root></mxGraphModel></diagram></mxfile>`;
const cell = (id: string, label: string, x: number, style = "rounded=1;"): string =>
  `<mxCell id="${id}" value="${label}" style="${style}" vertex="1" parent="1"><mxGeometry x="${x}" y="0" width="120" height="60" as="geometry"/></mxCell>`;
const wrapped = (id: string, attrs: string, inner: string, tag = "UserObject"): string =>
  `<${tag} id="${id}" ${attrs}>${inner}</${tag}>`;
const vertexIn = (x: number, style = "rounded=1;"): string =>
  `<mxCell style="${style}" vertex="1" parent="1"><mxGeometry x="${x}" y="0" width="120" height="60" as="geometry"/></mxCell>`;
const edgeIn = (s: string, t: string, style = ""): string =>
  `<mxCell style="${style}" edge="1" parent="1" source="${s}" target="${t}"><mxGeometry relative="1" as="geometry"/></mxCell>`;
const edge = (id: string, s: string, t: string, style = ""): string =>
  `<mxCell id="${id}" style="${style}" edge="1" parent="1" source="${s}" target="${t}"><mxGeometry relative="1" as="geometry"/></mxCell>`;

function ok(r: ImportResult): CanonicalDocument {
  if (!r.ok) throw new Error(JSON.stringify(r.errors));
  return r.document;
}
const issue = (r: ImportResult, code: string, source?: string): ImportIssue[] =>
  r.warnings.filter((w) => w.code === code && (source === undefined || w.source === source));
const fixture = readFileSync(
  new URL("../../../fixtures/drawio/semantic-metadata.drawio", import.meta.url),
  "utf8",
);

describe("draw.io semantic metadata: fixture", () => {
  it("imports explicit kinds, icon kinds and strict label kinds", async () => {
    const r = await importDrawio(fixture);
    const kinds = Object.fromEntries(ok(r).diagram.nodes.map((n) => [n.id, n.kind]));
    expect(kinds).toEqual({
      browser: "client", // explicit kind="client"
      edge: "balancer", // explicit kind="Load Balancer" (alias)
      usersvc: "service", // "User Service" is not a user
      redis: "cache", // aws4 elasticache icon
      sqs: "queue", // aws4 sqs icon
      cosmos: "db", // azure2 Azure_Cosmos_DB icon
      gclb: "balancer", // gcp2 load_balancing icon
      ing: "gateway", // kubernetes ingress icon
      pg: "db", // label keyword
      mixed: "service", // "Redis DB" is ambiguous
      worker: "service", // "Kafka Consumer" is a role, not the broker
      billing: "service", // invalid explicit kind, nothing to infer
    });
    const inferred = issue(r, "drawio.kind_inferred");
    expect(inferred).toHaveLength(1);
    expect(inferred[0]!.message).toContain('"Sessions" -> cache (icon aws4.elasticache)');
    expect(inferred[0]!.message).toContain('"PostgreSQL" -> db (keyword "PostgreSQL")');
    expect(issue(r, "drawio.kind_ambiguous", "mixed")[0]!.message).toContain("cache, db");
  });

  it("maps async to the connector interaction, explicitly in both directions", async () => {
    const d = ok(await importDrawio(fixture));
    const byId = Object.fromEntries(d.diagram.edges.map((e) => [e.id, e]));
    expect(byId["e4"]).toMatchObject({ stroke: "solid", interaction: "async_message" });
    expect(byId["e5"]).toMatchObject({ stroke: "dashed", interaction: "sync_request" });
    // no attribute: no explicit interaction (dashed still infers async downstream)
    expect(byId["e6"]!.interaction).toBeUndefined();
    expect(byId["e1"]!.interaction).toBeUndefined();
    // invalid value: not applied
    expect(byId["e7"]!.interaction).toBeUndefined();
  });

  it("reports unsupported and invalid metadata with stable codes, never silently", async () => {
    const r = await importDrawio(fixture);
    expect(issue(r, "drawio.attribute_unsupported", "e2").map((w) => w.message)).toEqual([
      "timeout=2000 ms is valid but the canonical model has no connector timeout yet; not applied",
      "isolates_failure=true is valid but the canonical model has no failure isolation yet; not applied",
    ]);
    expect(issue(r, "drawio.attribute_invalid", "billing").map((w) => w.message)).toEqual([
      expect.stringContaining('kind="mainframe" is not a component kind'),
      expect.stringContaining('timeout="soon" is not a duration'),
      expect.stringContaining('isolates_failure="maybe" is not true/false/1/0'),
    ]);
    expect(issue(r, "drawio.attribute_invalid", "e7")[0]!.message).toContain(
      'async="sometimes" is not true/false/1/0',
    );
    expect(issue(r, "drawio.attribute_ignored", "edge")[0]!.message).toContain("owner");
  });

  it("keeps ids, labels, styles and geometry of wrapped cells", async () => {
    const d = ok(await importDrawio(fixture));
    expect(d.diagram.nodes.find((n) => n.id === "edge")).toMatchObject({
      label: "Edge Proxy",
      x: 200,
      y: 200,
      w: 120,
      h: 60,
    });
    expect(d.diagram.edges.find((e) => e.id === "e5")).toMatchObject({
      from: "usersvc",
      to: "cosmos",
      label: "read catalog",
      routing: "orthogonal",
    });
  });
});

describe("draw.io semantic metadata: rules", () => {
  it("explicit kind beats icon, shape and label", async () => {
    const xml = model(
      wrapped(
        "a",
        'label="Redis" kind="db"',
        vertexIn(0, "shape=mxgraph.aws4.resourceIcon;resIcon=mxgraph.aws4.sqs;"),
      ) + wrapped("b", 'label="Kafka" kind="external"', vertexIn(200, "shape=cylinder3;")),
    );
    const d = ok(await importDrawio(xml));
    expect(d.diagram.nodes.map((n) => n.kind)).toEqual(["db", "external"]);
  });

  it("icon beats generic shape and label; generic shape beats label", async () => {
    const xml = model(
      cell("a", "Kafka", 0, "shape=mxgraph.aws4.elasticache_for_redis;") +
        cell("b", "Redis", 200, "shape=cylinder3;") +
        cell("c", "Redis", 400),
    );
    const d = ok(await importDrawio(xml));
    expect(d.diagram.nodes.map((n) => n.kind)).toEqual(["cache", "db", "cache"]);
  });

  it("legacy diagrams without metadata import as before (no metadata warnings)", async () => {
    const r = await importDrawio(
      model(cell("a", "A", 0) + cell("b", "B", 200) + edge("e", "a", "b")),
    );
    const d = ok(r);
    expect(d.diagram.nodes.map((n) => n.kind)).toEqual(["service", "service"]);
    expect(d.diagram.edges[0]!.interaction).toBeUndefined();
    expect(r.warnings.filter((w) => /attribute|kind/.test(w.code))).toEqual([]);
  });

  it("supports the <object> wrapper and wrapped connectors", async () => {
    const xml = model(
      wrapped("a", 'label="A"', vertexIn(0), "object") +
        wrapped("b", 'label="B"', vertexIn(200), "object") +
        wrapped("e", 'label="go" async="1"', edgeIn("a", "b"), "object"),
    );
    const d = ok(await importDrawio(xml));
    expect(d.diagram.edges[0]).toMatchObject({
      id: "e",
      label: "go",
      interaction: "async_message",
    });
  });

  it("works for shapes nested in containers", async () => {
    const xml = model(
      `<mxCell id="g" value="VPC" style="swimlane;" vertex="1" parent="1"><mxGeometry x="0" y="0" width="400" height="200" as="geometry"/></mxCell>` +
        `<UserObject id="n" label="Store" kind="db"><mxCell style="rounded=1;" vertex="1" parent="g"><mxGeometry x="20" y="40" width="120" height="60" as="geometry"/></mxCell></UserObject>`,
    );
    const d = ok(await importDrawio(xml));
    expect(d.diagram.nodes[0]).toMatchObject({ id: "n", kind: "db", x: 20, y: 40, groupId: "g" });
  });

  it("reports misplaced and container metadata", async () => {
    const xml = model(
      wrapped("a", 'label="A" async="true"', vertexIn(0)) +
        cell("b", "B", 200) +
        wrapped("e", 'label="" kind="db"', edgeIn("a", "b")) +
        `<UserObject id="g" label="Zone" kind="db"><mxCell style="swimlane;" vertex="1" parent="1"><mxGeometry x="0" y="200" width="300" height="200" as="geometry"/></mxCell></UserObject>` +
        `<UserObject id="c" label="C"><mxCell style="rounded=1;" vertex="1" parent="g"><mxGeometry x="10" y="30" width="120" height="60" as="geometry"/></mxCell></UserObject>`,
    );
    const r = await importDrawio(xml);
    ok(r);
    expect(issue(r, "drawio.attribute_unsupported", "a")[0]!.message).toBe(
      "async applies to connectors, not shapes; ignored",
    );
    expect(issue(r, "drawio.attribute_unsupported", "e")[0]!.message).toBe(
      "kind applies to shapes, not connectors; ignored",
    );
    expect(issue(r, "drawio.attribute_ignored", "g")[0]!.message).toContain("container");
    // a wrapper without custom attributes is not reported
    expect(issue(r, "drawio.attribute_ignored", "c")).toEqual([]);
  });

  it("never applies an empty or missing value", async () => {
    const xml = model(
      wrapped("a", 'label="Redis" kind=""', vertexIn(0)) +
        cell("b", "B", 200) +
        wrapped("e", 'label="" async=""', edgeIn("a", "b", "dashed=1;")),
    );
    const r = await importDrawio(xml);
    const d = ok(r);
    expect(d.diagram.nodes[0]!.kind).toBe("cache"); // invalid explicit kind -> inferred from label
    expect(d.diagram.edges[0]!.interaction).toBeUndefined();
    expect(issue(r, "drawio.attribute_invalid").map((w) => w.source)).toEqual(["a", "e"]);
  });
});

describe("attribute value parsing", () => {
  it("booleans follow draw.io's true/false/1/0", () => {
    expect(["true", "TRUE", " 1 ", "false", "0", "yes", "", "2"].map(parseBool)).toEqual([
      true,
      true,
      true,
      false,
      false,
      undefined,
      undefined,
      undefined,
    ]);
  });
  it("durations are milliseconds; s and ms suffixes accepted", () => {
    expect(
      ["250", "250ms", "1.5s", " 2 S ", "600s", "0", "-5", "5m", "abc", "", "600001"].map(
        parseDurationMs,
      ),
    ).toEqual([
      250,
      250,
      1500,
      2000,
      600_000,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
    ]);
  });
});
