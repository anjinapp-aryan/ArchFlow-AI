import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");

interface AssetEntry {
  id: string;
  owner?: string;
  license?: string;
  status?: string;
  terms?: string[];
  permission?: string;
  usageConstraints?: string[];
  packageSha256?: string;
  retrieved?: string;
  coverage?: { type: string; path: string }[];
}

describe("third-party asset inventory (licenses/ASSETS.json)", () => {
  const inv = JSON.parse(readFileSync(join(root, "licenses", "ASSETS.json"), "utf8")) as {
    assets: AssetEntry[];
  };

  it("scripts/check-assets.mjs passes: every file under assets/ is listed with matching hashes", () => {
    const r = spawnSync(process.execPath, [join(root, "scripts", "check-assets.mjs")], {
      encoding: "utf8",
    });
    expect(r.stderr).toBe("");
    expect(r.status).toBe(0);
  });

  it("records the AWS icons with owner, terms, permission and the open legal status", () => {
    const aws = inv.assets.find((a) => a.id === "aws-architecture-icons");
    expect(aws?.owner).toBe("Amazon Web Services, Inc.");
    expect(aws?.packageSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(aws?.retrieved).toBe("2026-12-11");
    expect(aws?.terms).toEqual([
      "https://aws.amazon.com/architecture/icons/",
      "https://aws.amazon.com/trademark-guidelines/",
      "https://aws.amazon.com/terms/",
    ]);
    expect(aws?.permission).toContain("to create architecture diagrams");
    expect(aws?.status).toContain("UNRESOLVED");
    expect(aws?.usageConstraints?.length).toBeGreaterThan(0);
  });

  it("records the ported data tables with their licences", () => {
    const byId = new Map(inv.assets.map((a) => [a.id, a]));
    expect(byId.get("awslabs-diagram-as-code-definitions")?.license).toBe("Apache-2.0");
    expect(byId.get("dataengileb-diagramon-iac-catalog")?.license).toBe("MIT");
  });
});
