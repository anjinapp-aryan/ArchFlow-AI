import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parseEnv } from "node:util";
import { describe, expect, it } from "vitest";
import {
  convertToInstructions,
  defaultPromptLibrary,
  describeAttempts,
  readLlmConfig,
  type InstructionScenario,
} from "../src/index.ts";
import { DIMENSIONS, evaluateReply, loadCases, type EvalResult } from "./evaluate.ts";

/**
 * Live evaluation against the configured providers (real, possibly paid API calls).
 * Never runs in CI or in a normal `npm test`: it needs `ARCHFLOW_LIVE_EVAL=1` and the
 * git-ignored `.env.local`. Run it by hand after changing a prompt version:
 *
 *   ARCHFLOW_LIVE_EVAL=1 npx vitest run --project unit packages/llm-instructions/test/eval-live.test.ts
 *
 * One conversion per evaluation case (6 calls when the first provider answers). The report
 * (scores, findings, versions, provider, model, timing; no credentials) is written to
 * `artifacts/prompt-eval/` and printed.
 */

const root = fileURLToPath(new URL("../../../", import.meta.url));
const envFile = `${root}.env.local`;
const enabled = process.env["ARCHFLOW_LIVE_EVAL"] === "1" && !process.env["CI"];

/** The validated scenario as a schema-2 reply, so the scorer sees what the model said. */
function asReply(s: InstructionScenario): unknown {
  return {
    title: s.title,
    request: s.request,
    scenarios: s.scenarios.map((p, i) => ({
      name: p.name || `Scenario ${i + 1}`,
      steps: p.steps,
      failures: p.failures,
    })),
    monitors: s.monitors,
  };
}

describe.skipIf(!enabled)("live prompt evaluation (manual; real providers)", () => {
  it("scores every evaluation case", { timeout: 900_000 }, async () => {
    expect(existsSync(envFile)).toBe(true);
    const config = readLlmConfig(parseEnv(readFileSync(envFile, "utf8")));
    if (!config.ok) throw new Error(config.message);
    const lib = defaultPromptLibrary();
    const rows: (EvalResult & {
      provider?: string;
      model?: string;
      ms: number;
      attempts: string;
      meta?: unknown;
      instructions?: string;
    })[] = [];
    const ranAt = new Date().toISOString();
    const dir = `${root}artifacts/prompt-eval/`;
    mkdirSync(dir, { recursive: true });
    const file = `${dir}prompt-${lib.manifest.promptVersion}-${ranAt.replace(/[:.]/g, "-")}.json`;
    const save = () => {
      const report = {
        promptVersion: lib.manifest.promptVersion,
        outputSchema: lib.manifest.outputSchema,
        ranAt,
        passed: rows.filter((r) => r.passed).length,
        cases: rows,
      };
      // written after every case, so an interrupted run still leaves its results
      writeFileSync(
        file,
        `${JSON.stringify(report, null, 2)}
`,
      );
      return report;
    };
    // optional: ARCHFLOW_LIVE_EVAL_CASES=id1,id2 re-runs only those cases
    const only = (process.env["ARCHFLOW_LIVE_EVAL_CASES"] ?? "").split(",").filter(Boolean);
    const selected = loadCases().filter((c) => !only.length || only.includes(c.id));
    for (const c of selected) {
      const t0 = Date.now();
      const r = await convertToInstructions(c.question, config.config);
      const ms = Date.now() - t0;
      const attempts = describeAttempts(r.attempts, config.config.timeoutMs);
      if (!r.ok) {
        const zero = Object.fromEntries(DIMENSIONS.map((d) => [d, 0])) as EvalResult["scores"];
        rows.push({
          caseId: c.id,
          scores: zero,
          overall: 0,
          passed: false,
          findings: [r.message],
          ms,
          attempts,
        });
        save();
        continue;
      }
      rows.push({
        ...evaluateReply(c, asReply(r.scenario)),
        provider: r.provider,
        model: r.model,
        ms,
        attempts,
        meta: r.meta,
        instructions: r.instructions,
      });
      save();
    }
    const report = save();
    console.log(
      [
        `prompt ${report.promptVersion} — ${report.passed}/${rows.length} passed — ${file}`,
        "case | provider | ms | technical components ordering scenarios semantics renderer | overall",
        ...rows.map(
          (r) =>
            `${r.caseId} | ${r.provider ?? "-"} | ${r.ms} | ${DIMENSIONS.map((d) => r.scores[d].toFixed(2)).join(" ")} | ${r.overall.toFixed(2)}${r.passed ? "" : " FAIL"}\n    ${r.attempts}${r.findings.length ? `\n    ${r.findings.join("\n    ")}` : ""}`,
        ),
      ].join("\n"),
    );
    expect(rows).toHaveLength(selected.length);
  });
});
