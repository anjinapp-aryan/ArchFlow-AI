import type { ExplainContext } from "../src/index.ts";

/** Shared "Explain with AI" fixtures (server and Worker tests). */
export const CONTEXT: ExplainContext = {
  name: "Shop",
  truncated: false,
  components: [
    { id: "web", label: "Web", kind: "client", role: "client" },
    { id: "api", label: "Orders API", kind: "service", role: "compute", boundary: "VPC" },
    { id: "db", label: "Orders DB", kind: "db", role: "data_store", attrs: { engine: "postgres" } },
  ],
  relationships: [
    {
      id: "e1",
      from: "web",
      to: "api",
      interaction: "sync_request",
      protocol: "HTTP",
      explicit: true,
    },
    {
      id: "e2",
      from: "api",
      to: "db",
      interaction: "sync_request",
      protocol: "SQL",
      explicit: false,
    },
  ],
  patterns: [
    { id: "three_tier", name: "Three tier", confidence: "high", nodeIds: ["web", "api", "db"] },
  ],
  findings: [{ id: "spof:db", title: "Single database", severity: "warning", nodeIds: ["db"] }],
};

export const REPLY = {
  title: "Shop architecture",
  summary: "A web client calls the Orders API, which stores orders in a database.",
  sections: [
    {
      heading: "Components",
      points: [
        {
          text: "The Orders API serves the web client over HTTP.",
          basis: "source",
          refs: ["api", "e1"],
        },
        {
          text: "The database is likely a single point of failure.",
          basis: "inferred",
          refs: ["db"],
        },
      ],
    },
  ],
  walkthrough: [
    {
      title: "Entry",
      text: "Requests start at the web client.",
      nodeIds: ["web"],
      edgeIds: ["e1"],
    },
    {
      title: "Data",
      text: "Orders are written to the database.",
      nodeIds: ["api", "db"],
      edgeIds: ["e2"],
    },
  ],
};
