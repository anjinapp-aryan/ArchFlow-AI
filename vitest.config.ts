import { configDefaults, defineConfig } from "vitest/config";

const TIMING = ["packages/*/test/**/*.timing.test.ts", "apps/*/test/**/*.timing.test.ts"];

export default defineConfig({
  test: {
    projects: [
      {
        test: {
          name: "unit",
          environment: "node",
          include: ["packages/*/test/**/*.test.ts", "apps/*/test/**/*.test.ts"],
          exclude: [
            "packages/*/test/**/*.browser.test.ts",
            "apps/*/test/**/*.browser.test.ts",
            ...TIMING,
          ],
        },
      },
      {
        test: {
          name: "browser",
          environment: "node",
          include: ["packages/*/test/**/*.browser.test.ts", "apps/*/test/**/*.browser.test.ts"],
          exclude: [...configDefaults.exclude, ...TIMING],
          testTimeout: 120_000,
          hookTimeout: 120_000,
          fileParallelism: false,
        },
      },
      {
        // Exact wall-clock bounds (`*.timing.test.ts`), run alone and serially by
        // `npm run test:timing` (its own CI step, after the parallel unit/browser run), so the
        // load of the other projects cannot make them fail. Each file belongs to this project only.
        test: {
          name: "timing",
          environment: "node",
          include: TIMING,
          fileParallelism: false,
        },
      },
    ],
  },
});
