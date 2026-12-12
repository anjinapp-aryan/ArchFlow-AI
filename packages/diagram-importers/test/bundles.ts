import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { build, type Plugin } from "esbuild";

/**
 * Builds the importer bundles the way the size budgets define them (browser.browser.test.ts):
 *
 * - `diagrams` / `all`: the always-loaded importers as one minified IIFE each, with the lazily
 *   loaded AWS importer (`src/aws/index.ts`, reached only through `import()` in `aws-loader.ts`)
 *   replaced by an empty stub, so nothing of the AWS catalogue can be counted or hidden in them.
 *   The infrastructure importers' own size is `all - diagrams`, as since Phase 4.
 * - `aws`: the lazily loaded AWS importer, measured as the code that only the dynamic `import()`
 *   reaches when `src/index.ts` is built as an ES module with code splitting (what a browser
 *   downloads when an AWS source is imported; shared code such as the YAML parser stays in the
 *   always-loaded bundle).
 */
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const common = {
  bundle: true,
  target: "es2022",
  minify: true,
  write: false,
  legalComments: "none",
  logLevel: "silent",
} as const;

const stubAws: Plugin = {
  name: "stub-aws-importer",
  setup(b) {
    b.onResolve({ filter: /[\\/]aws[\\/]index\.ts$/ }, () => ({ path: "aws", namespace: "stub" }));
    b.onLoad({ filter: /.*/, namespace: "stub" }, () => ({
      contents: "export const AWS_IMPORTER = undefined;",
      loader: "js",
    }));
  },
};

export interface BundleReport {
  /** Gzip bytes of the diagram importers (draw.io, Mermaid, PlantUML) without AWS code. */
  diagrams: number;
  /** Gzip bytes the infrastructure importers add on top of `diagrams`. */
  infra: number;
  /** Gzip bytes of the lazily loaded AWS importer chunk(s). */
  aws: number;
  /** Text of the always-loaded bundles (diagram importers + infrastructure), for content checks. */
  baseText: string;
  /** Text of the lazily loaded AWS chunk(s). */
  awsText: string;
}

const gz = (text: string): number => gzipSync(text).length;

async function base(entry: string): Promise<string> {
  const r = await build({
    ...common,
    entryPoints: [resolve(root, entry)],
    format: "iife",
    globalName: "X",
    plugins: [stubAws],
  });
  return r.outputFiles[0]!.text;
}

export async function measureBundles(): Promise<BundleReport> {
  const diagramsText = await base("packages/diagram-importers/src/diagrams.ts");
  const allText = await base("packages/diagram-importers/src/index.ts");
  const split = await build({
    ...common,
    entryPoints: [resolve(root, "packages/diagram-importers/src/index.ts")],
    format: "esm",
    splitting: true,
    outdir: resolve(root, "artifacts", "bundle-split-out"),
    metafile: true,
  });
  const norm = (p: string): string => p.replace(/\\/g, "/");
  const outputs = split.metafile.outputs;
  const key = (abs: string): string => norm(abs).slice(norm(abs).indexOf("bundle-split-out/"));
  const entryKey = Object.keys(outputs).find((k) =>
    outputs[k]!.entryPoint?.endsWith("src/index.ts"),
  )!;
  const staticSet = new Set<string>();
  const queue = [norm(entryKey)];
  while (queue.length > 0) {
    const k = queue.pop()!;
    if (staticSet.has(k)) continue;
    staticSet.add(k);
    for (const i of outputs[k]!.imports)
      if (i.kind === "import-statement") queue.push(norm(i.path));
  }
  const text = (k: string): string =>
    split.outputFiles.find((f) => key(f.path).endsWith(k.slice(k.indexOf("bundle-split-out/"))))!
      .text;
  const awsKeys = Object.keys(outputs).filter((k) => !staticSet.has(norm(k)));
  const awsText = awsKeys.map(text).join("");
  return {
    diagrams: gz(diagramsText),
    infra: gz(allText) - gz(diagramsText),
    aws: gz(awsText),
    baseText: allText,
    awsText,
  };
}
