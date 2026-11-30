import type { PromptLibrary } from "@archflow/llm-instructions";
import { createWorker } from "./worker.ts";

/**
 * Entry point of the production Worker (`main` in wrangler.jsonc, built by apps/worker/build.mjs).
 * The prompt library is loaded and checked at build time and embedded here as data, so the
 * Worker reads no files and hashes nothing at run time.
 */
declare const __ARCHFLOW_PROMPT_LIBRARY__: PromptLibrary;

export default createWorker({
  library: __ARCHFLOW_PROMPT_LIBRARY__,
  log: (line) => console.log(line),
});
