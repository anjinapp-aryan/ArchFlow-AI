import { describe, expect, it } from "vitest";
import type { CanonicalDocument } from "@archflow/canonical-model";
import type { ImportResult } from "../../src/common.ts";
import { importTerraform } from "../../src/infra/terraform.ts";

/**
 * Wall-clock regression bound of the infrastructure importers, run in the `timing` vitest
 * project: alone and serially (`npm run test:timing`, its own CI step), never next to the
 * parallel unit and browser workload, whose load made this bound fail although the code is
 * unchanged. Moved verbatim from security.test.ts; the assertion and its 8000 ms bound are the
 * original ones.
 */

const timed = <T>(f: () => T): { value: T; ms: number } => {
  const t0 = performance.now();
  const value = f();
  return { value, ms: performance.now() - t0 };
};
const docOf = (r: ImportResult): CanonicalDocument => {
  if (!r.ok) throw new Error(JSON.stringify(r.errors).slice(0, 500));
  return r.document;
};

describe("pathological input stays fast (regressions)", { timeout: 30_000 }, () => {
  it("Terraform: a security group allowing ingress from itself with many users", () => {
    let tf = `resource "aws_security_group" "sg" {\n  ingress {\n    from_port = 0\n    to_port = 0\n    protocol = "-1"\n    security_groups = [aws_security_group.sg.id]\n  }\n}\n`;
    for (let i = 0; i < 4000; i++)
      tf += `resource "aws_instance" "i${i}" {\n  vpc_security_group_ids = [aws_security_group.sg.id]\n}\n`;
    const { value, ms } = timed(() => importTerraform(tf));
    expect(ms).toBeLessThan(8000); // ~2 s alone, ~5.5 s in the full parallel suite; was ~10 s alone (quadratic)
    const d = docOf(value); // was invalid: node height above the canonical maximum
    expect(d.diagram.nodes.length).toBe(500);
    expect(value.warnings.some((w) => w.code === "terraform.too_many_components")).toBe(true);
  });
});
