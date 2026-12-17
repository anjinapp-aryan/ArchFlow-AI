import { readFileSync, readdirSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import config from "../../../vitest.config.ts";

/**
 * The exact wall-clock bounds (`*.timing.test.ts`) run in their own serial vitest project,
 * `timing`, never inside the parallel unit/browser workload. This guards that split: every timing
 * file runs exactly once (neither skipped nor duplicated), `npm test` (and so `npm run ci`) runs
 * it and propagates its failure, and the CI workflow runs it as a mandatory step.
 */
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

interface Project {
  test: { name: string; include?: string[]; exclude?: string[]; fileParallelism?: boolean };
}
const projects = (config as { test: { projects: Project[] } }).test.projects;
const project = (name: string): Project["test"] => {
  const p = projects.find((x) => x.test.name === name);
  if (!p) throw new Error(`no vitest project ${name}`);
  return p.test;
};

function testFiles(): string[] {
  const out: string[] = [];
  for (const top of ["packages", "apps"])
    for (const pkg of readdirSync(resolve(root, top))) {
      const walk = (dir: string): void => {
        let entries;
        try {
          entries = readdirSync(dir, { withFileTypes: true });
        } catch {
          return;
        }
        for (const e of entries) {
          if (e.name === "node_modules") continue;
          const p = resolve(dir, e.name);
          if (e.isDirectory()) walk(p);
          else if (e.name.endsWith(".test.ts")) out.push(relative(root, p).replaceAll("\\", "/"));
        }
      };
      walk(resolve(root, top, pkg, "test"));
    }
  return out;
}

/** Which projects would run a file, following the include/exclude globs of vitest.config.ts. */
function projectsOf(file: string): string[] {
  const match = (glob: string): boolean => {
    const re = glob
      .replace(/[.+^${}()|[\]\\]/g, "\\$&")
      .replace(/\*\*\//g, "@@")
      .replace(/\*/g, "[^/]*")
      .replace(/@@/g, "(?:.*/)?");
    return new RegExp(`^${re}$`).test(file);
  };
  return projects
    .filter(
      (p) =>
        (p.test.include ?? []).some(match) &&
        !(p.test.exclude ?? []).filter((g) => !g.includes("node_modules")).some(match),
    )
    .map((p) => p.test.name);
}

describe("timing tests run alone, once, and gate CI", () => {
  const files = testFiles();
  const timing = files.filter((f) => f.endsWith(".timing.test.ts"));

  it("the Terraform importer bound is a timing test with its original 8000 ms assertion", () => {
    expect(timing).toContain("packages/diagram-importers/test/infra/pathological.timing.test.ts");
    const text = readFileSync(
      resolve(root, "packages/diagram-importers/test/infra/pathological.timing.test.ts"),
      "utf8",
    );
    expect(text).toContain("expect(ms).toBeLessThan(8000);");
    expect(text).not.toMatch(/\.(skip|only|todo)\(|skipIf|runIf/);
  });

  it("every timing file belongs to the timing project only; every other file to one project", () => {
    expect(project("timing").fileParallelism).toBe(false);
    for (const f of timing) expect(projectsOf(f), f).toEqual(["timing"]);
    for (const f of files.filter((x) => !x.endsWith(".timing.test.ts")))
      expect(projectsOf(f), f).toEqual([f.endsWith(".browser.test.ts") ? "browser" : "unit"]);
  });

  it("npm test runs the timing project after the parallel run and fails with it", () => {
    const pkg = JSON.parse(readFileSync(resolve(root, "package.json"), "utf8")) as {
      scripts: Record<string, string>;
    };
    expect(pkg.scripts["test:timing"]).toBe("vitest run --project timing");
    expect(pkg.scripts["test"]).toBe(
      "vitest run --project unit --project browser && npm run test:timing",
    );
    expect(pkg.scripts["ci"]).toContain("npm run test &&");
  });

  it("the CI workflow runs the timing project as a mandatory step", () => {
    const yml = readFileSync(resolve(root, ".github/workflows/ci.yml"), "utf8");
    expect(yml.match(/npm run test:timing/g)).toHaveLength(1);
    expect(yml).not.toMatch(/continue-on-error/);
    expect(yml).not.toMatch(/run: npm test\b|npm run test\s*$/m);
  });
});
