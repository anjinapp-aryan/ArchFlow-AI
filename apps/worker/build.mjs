#!/usr/bin/env node
// Production build of the Cloudflare Worker (POST /api/instructions) into apps/worker/dist.
// The prompt library is loaded and checked here, in Node, and embedded into the bundle as
// data: the Worker has no project files at run time and does no prompt hashing per request.
// Refuses to build when a prompt file differs from versions/prompt-manifest.json, so the
// deployed prompt version is always exactly the one recorded in Git.
import { createHash } from "node:crypto";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { PROMPTS_DIR, loadPromptLibrary } from "../../packages/llm-instructions/src/index.ts";

const here = dirname(fileURLToPath(import.meta.url));
export const WORKER_DIST = join(here, "dist");

/**
 * Bundle the Worker. Returns the bundle text, the embedded prompt version and the output path.
 * options.promptsDir: another copy of the prompt library (tests); options.write: false keeps
 * the result in memory.
 */
export async function buildWorker(options = {}) {
  const library = loadPromptLibrary(options.promptsDir ?? PROMPTS_DIR);
  if (library.modified.length)
    throw new Error(
      `prompt files differ from the manifest: ${library.modified.join(", ")}. ` +
        "Record the change with scripts/prompt-manifest.mjs --write before building the Worker.",
    );
  const out = await build({
    entryPoints: [join(here, "src", "index.ts")],
    bundle: true,
    format: "esm",
    platform: "neutral",
    mainFields: ["module", "main"],
    target: "es2022",
    // provided by the Workers runtime under the nodejs_compat flag
    external: ["node:*"],
    minify: false,
    legalComments: "none",
    logLevel: "warning",
    write: false,
    define: { __ARCHFLOW_PROMPT_LIBRARY__: JSON.stringify(library) },
  });
  const code = out.outputFiles[0].text;
  // AI output must never be executed; the bundle may not contain dynamic code primitives.
  // (zod's JIT is a `new F(...)` behind a capability probe that zod skips on Cloudflare.)
  if (/\beval\(|new Function\(/.test(code))
    throw new Error("the Worker bundle contains eval/new Function - refusing to build");
  const file = join(WORKER_DIST, "index.js");
  if (options.write !== false) {
    rmSync(WORKER_DIST, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    mkdirSync(WORKER_DIST, { recursive: true });
    writeFileSync(file, code);
  }
  return {
    code,
    file,
    promptVersion: library.manifest.promptVersion,
    sha256: createHash("sha256").update(code).digest("hex"),
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const r = await buildWorker();
    console.log(
      `[worker] ${r.file} (${(r.code.length / 1024).toFixed(0)} KB, prompt ${r.promptVersion}, sha256 ${r.sha256.slice(0, 12)})`,
    );
  } catch (e) {
    console.error(`[worker] ${e.message}`);
    process.exit(1);
  }
}
