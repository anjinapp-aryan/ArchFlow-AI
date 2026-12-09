#!/usr/bin/env node
// Records the versions and SHA-256 of the LLM prompt library in
// packages/llm-instructions/prompts/versions/prompt-manifest.json.
//
//   node scripts/prompt-manifest.mjs --check
//       exit 1 when a prompt file differs from the manifest (CI runs the same check as a test)
//   node scripts/prompt-manifest.mjs --write --prompt-version 1.1.0 --notes "what changed"
//       record changed files. Every changed file must carry a new `version` (front matter for
//       Markdown, the `version` field for examples), and the master prompt version must grow.
//
// After a change run `npm test`: the evaluation suite runs against the new prompt version.
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { parseArgs } from "node:util";
import {
  MANIFEST_PATH,
  PROMPTS_DIR,
  parsePromptFile,
  promptHash,
} from "../packages/llm-instructions/src/prompts.ts";

const { values } = parseArgs({
  options: {
    check: { type: "boolean" },
    write: { type: "boolean" },
    "prompt-version": { type: "string" },
    notes: { type: "string" },
  },
});

const manifestFile = join(PROMPTS_DIR, MANIFEST_PATH);
const manifest = JSON.parse(readFileSync(manifestFile, "utf8"));
const semver = (v) => v.split(".").map(Number);
const newer = (a, b) => {
  const [x, y] = [semver(a), semver(b)];
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] > y[i];
  return false;
};

/** Every prompt file on disk with its version and hash, for the given directories. */
function scan(dirs) {
  const out = {};
  for (const dir of dirs) {
    if (!existsSync(join(PROMPTS_DIR, dir))) continue;
    for (const f of readdirSync(join(PROMPTS_DIR, dir)).sort()) {
      const path = `${dir}/${f}`;
      const text = readFileSync(join(PROMPTS_DIR, path), "utf8");
      const version = f.endsWith(".json")
        ? JSON.parse(text).version
        : parsePromptFile(path, text).version;
      out[path] = { version, sha256: promptHash(text) };
    }
  }
  return out;
}

// "Convert to Instructions" files live in `files`; the "Explain with AI" prompts (explain/) and the
// architecture assistant prompts (assistant/) in their own sections, under the same master
// prompt version.
const files = scan(["core", "domains", "examples"]);
const explainFiles = scan(["explain"]);
const assistantFiles = scan(["assistant"]);
const changed = [];
const problems = [];
function compare(onDisk, recorded) {
  for (const [path, now] of Object.entries(onDisk)) {
    const was = recorded[path];
    if (!was) changed.push(`${path}: new (${now.version})`);
    else if (was.sha256 !== now.sha256) {
      if (!newer(now.version, was.version))
        problems.push(`${path}: text changed but version is still ${now.version}; raise it`);
      changed.push(`${path}: ${was.version} -> ${now.version}`);
    }
  }
  for (const path of Object.keys(recorded)) if (!onDisk[path]) changed.push(`${path}: removed`);
}
compare(files, manifest.files);
compare(explainFiles, manifest.explain?.files ?? {});
compare(assistantFiles, manifest.assistant?.files ?? {});

const rel = relative(process.cwd(), manifestFile);
if (values.check || !values.write) {
  if (!changed.length) {
    console.log(`prompt manifest up to date (prompt ${manifest.promptVersion})`);
    process.exit(0);
  }
  console.error(`${rel} is out of date:\n  ${[...changed, ...problems].join("\n  ")}`);
  process.exit(1);
}

if (!changed.length) {
  console.log("nothing changed");
  process.exit(0);
}
const next = values["prompt-version"];
if (!next || !/^\d+\.\d+\.\d+$/.test(next) || !newer(next, manifest.promptVersion))
  problems.push(`pass --prompt-version greater than ${manifest.promptVersion}`);
if (!values.notes) problems.push('pass --notes "what changed"');
if (problems.length) {
  console.error(problems.join("\n"));
  process.exit(1);
}
manifest.promptVersion = next;
manifest.files = files;
if (Object.keys(explainFiles).length || manifest.explain) {
  const core = ["explain/system-prompt.md", "explain/grounding-rules.md"];
  manifest.explain = {
    outputSchema: manifest.explain?.outputSchema ?? "archflow.explanation/1",
    generation: manifest.explain?.generation ?? { temperature: 0.2, maxOutputTokens: 3000 },
    core: (manifest.explain?.core ?? core).filter((p) => explainFiles[p]),
    files: explainFiles,
  };
}
if (Object.keys(assistantFiles).length || manifest.assistant) {
  const core = [
    "assistant/system-prompt.md",
    "assistant/safety-rules.md",
    "assistant/grounding-rules.md",
  ];
  manifest.assistant = {
    outputSchemas: manifest.assistant?.outputSchemas ?? {
      requirements: "archflow.requirements/1",
      architecture: "archflow.architecture/1",
      alternatives: "archflow.alternatives/1",
      decisions: "archflow.adr/1",
      review: "archflow.review/1",
      change: "archflow.change/1",
      chat: "archflow.chat/1",
    },
    generation: manifest.assistant?.generation ?? { temperature: 0.2, maxOutputTokens: 4000 },
    core: (manifest.assistant?.core ?? core).filter((p) => assistantFiles[p]),
    files: assistantFiles,
  };
}
manifest.history.unshift({
  promptVersion: next,
  date: new Date().toISOString().slice(0, 10),
  outputSchema: manifest.outputSchema,
  notes: values.notes,
});
writeFileSync(manifestFile, `${JSON.stringify(manifest, null, 2)}\n`);
console.log(`prompt ${next} recorded:\n  ${changed.join("\n  ")}`);
