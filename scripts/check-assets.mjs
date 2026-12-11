// Verifies the third-party asset inventory licenses/ASSETS.json against assets/.
//
//   node scripts/check-assets.mjs           check; exits 1 on any mismatch
//   node scripts/check-assets.mjs --write   recompute fileCount/folderSha256/sha256 fields of the
//                                           entries already listed (never adds or removes entries)
//
// Every file under assets/ must be covered by exactly one inventory entry:
// - a `folder` entry covers every file below its `path`; its `folderSha256` is the SHA-256 of the
//   sorted lines "<path relative to the folder>\t<sha256 of the file>\n", and `fileCount` must match;
// - a `file` entry covers one file and carries its `sha256`.
// Files in the inventory that do not exist are errors too. `npm run licenses:check` covers npm
// packages; this script covers everything that is not an npm package.

import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const INVENTORY = join(root, "licenses", "ASSETS.json");
const ASSETS = join(root, "assets");

const sha256 = (buf) => createHash("sha256").update(buf).digest("hex");
const posix = (p) => p.split(sep).join("/");

function listFiles(dir) {
  if (!existsSync(dir)) return [];
  const out = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...listFiles(p));
    else out.push(p);
  }
  return out.sort();
}

/** Folder digest: SHA-256 over sorted "<relative path>\t<file sha256>\n" lines. */
export function folderDigest(dirRel) {
  const dir = join(root, ...dirRel.split("/"));
  const lines = listFiles(dir)
    .map((f) => `${posix(relative(dir, f))}\t${sha256(readFileSync(f))}\n`)
    .sort();
  return { fileCount: lines.length, folderSha256: sha256(Buffer.from(lines.join(""), "utf8")) };
}

/** All entries of the inventory that describe files under assets/ (folder or file). */
const coverageEntries = (inv) =>
  (inv.assets ?? []).flatMap((a) => (Array.isArray(a.coverage) ? a.coverage : []));

/** Returns a list of problems; empty when the inventory matches assets/. */
export function checkAssets() {
  const problems = [];
  if (!existsSync(INVENTORY)) return ["missing licenses/ASSETS.json"];
  const inv = JSON.parse(readFileSync(INVENTORY, "utf8"));
  const covered = new Map();
  for (const c of coverageEntries(inv)) {
    if (typeof c.path !== "string" || !c.path.startsWith("assets/")) {
      problems.push(`coverage path must be under assets/: ${c.path}`);
      continue;
    }
    const abs = join(root, ...c.path.split("/"));
    if (c.type === "folder") {
      if (!existsSync(abs) || !statSync(abs).isDirectory()) {
        problems.push(`listed folder missing: ${c.path}`);
        continue;
      }
      const d = folderDigest(c.path);
      if (d.fileCount !== c.fileCount)
        problems.push(`${c.path}: fileCount ${c.fileCount} listed, ${d.fileCount} on disk`);
      if (d.folderSha256 !== c.folderSha256) problems.push(`${c.path}: folderSha256 mismatch`);
      for (const f of listFiles(abs)) {
        if (covered.has(f)) problems.push(`covered twice: ${posix(relative(root, f))}`);
        covered.set(f, c.path);
      }
    } else if (c.type === "file") {
      if (!existsSync(abs)) {
        problems.push(`listed file missing: ${c.path}`);
        continue;
      }
      if (sha256(readFileSync(abs)) !== c.sha256) problems.push(`${c.path}: sha256 mismatch`);
      if (covered.has(abs)) problems.push(`covered twice: ${c.path}`);
      covered.set(abs, c.path);
    } else problems.push(`unknown coverage type ${c.type} for ${c.path}`);
  }
  for (const f of listFiles(ASSETS))
    if (!covered.has(f))
      problems.push(`not listed in licenses/ASSETS.json: ${posix(relative(root, f))}`);
  return problems;
}

function write() {
  const inv = JSON.parse(readFileSync(INVENTORY, "utf8"));
  for (const c of coverageEntries(inv)) {
    if (c.type === "folder") Object.assign(c, folderDigest(c.path));
    else if (c.type === "file") c.sha256 = sha256(readFileSync(join(root, ...c.path.split("/"))));
  }
  writeFileSync(INVENTORY, JSON.stringify(inv, null, 2) + "\n");
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  if (process.argv.includes("--write")) write();
  const problems = checkAssets();
  if (problems.length > 0) {
    for (const p of problems) console.error(p);
    console.error(`check-assets: ${problems.length} problem(s)`);
    process.exit(1);
  }
  console.log("check-assets: every file under assets/ is inventoried with matching hashes");
}
