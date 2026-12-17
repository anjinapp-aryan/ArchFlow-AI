#!/usr/bin/env node
// Production build of the web app into apps/web/dist (static files for Cloudflare Workers
// Static Assets or any static host). Deterministic: content-hashed asset names, no timestamps.
//
// `node apps/web/build.mjs --test-hooks --out <dir>` makes the browser tests' build instead: the
// same bundle with `__ARCHFLOW_TEST_HOOKS__` defined as true (the automation hook
// `globalThis.__archflowWorkspace` is installed), written to <dir>, never to apps/web/dist, so
// it cannot be deployed. The production build defines the flag as false and refuses a bundle
// that still contains the hook.
import { createHash } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { build } from "esbuild";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "..", "..");
const args = process.argv.slice(2);
const testHooks = args.includes("--test-hooks");
const outIdx = args.indexOf("--out");
const outArg = outIdx >= 0 ? args[outIdx + 1] : undefined;
const unknown = args.filter((a, i) => a !== "--test-hooks" && i !== outIdx && i !== outIdx + 1);
if (unknown.length > 0 || (outIdx >= 0 && !outArg)) {
  console.error(`[web] usage: build.mjs [--test-hooks --out <dir>] (got: ${args.join(" ")})`);
  process.exit(2);
}
const prodDist = join(here, "dist");
const dist = outArg ? resolve(outArg) : prodDist;
if (testHooks && (!outArg || dist === prodDist || dist.startsWith(prodDist + sep))) {
  console.error("[web] --test-hooks needs --out <dir> outside apps/web/dist (never deployable)");
  process.exit(2);
}
// never empty a folder that is not ours: <dir> must be missing, empty or an earlier build
if (
  outArg &&
  existsSync(dist) &&
  readdirSync(dist).length > 0 &&
  !existsSync(join(dist, "build-manifest.json"))
) {
  console.error(`[web] ${dist} is not empty and not an earlier build; refusing to replace it`);
  process.exit(2);
}
const assets = join(dist, "assets");
const hash8 = (buf) => createHash("sha256").update(buf).digest("hex").slice(0, 10);

const engineSrc = join(root, "build", "engine", "ad_player_engine.js");
if (!existsSync(engineSrc)) {
  console.error(
    "[web] missing build/engine/ad_player_engine.js - run `npm run engine:build` first",
  );
  process.exit(1);
}

rmSync(dist, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
mkdirSync(assets, { recursive: true });

const common = {
  bundle: true,
  minify: true,
  write: false,
  legalComments: "none",
  logLevel: "warning",
  target: "es2022",
};
// The app is an ES module with code splitting: the AWS importer (service catalogue,
// CloudFormation, Terraform/draw.io AWS service ids) is a dynamic `import()` that becomes its own
// chunk, fetched only when an AWS source is imported. Same-origin module scripts and dynamic
// imports are allowed by `script-src 'self'`; nothing is inline.
const js = await build({
  ...common,
  entryPoints: { app: join(here, "src", "main.ts") },
  format: "esm",
  splitting: true,
  outdir: join(dist, "assets"),
  entryNames: "[name]",
  chunkNames: "chunk-[hash]",
  loader: { ".txt": "text", ".mmd": "text", ".drawio": "text", ".puml": "text" },
  define: {
    "process.env.NODE_ENV": '"production"',
    __ARCHFLOW_TEST_HOOKS__: testHooks ? "true" : "false",
  },
});
const css = await build({ ...common, entryPoints: [join(here, "src", "styles.css")] });
const entryOut = js.outputFiles.find((f) => f.path.endsWith(`${sep}app.js`));
const chunkOuts = js.outputFiles.filter((f) => f !== entryOut);
const appJs = entryOut.contents;
const appCss = css.outputFiles[0].contents;
for (const f of js.outputFiles)
  if (/\beval\(|new Function\(/.test(Buffer.from(f.contents).toString("utf8"))) {
    console.error(`[web] ${f.path} contains eval/new Function - refusing to build`);
    process.exit(1);
  }
// the browser tests' automation hook ships only in the test build
for (const f of js.outputFiles)
  if (!testHooks && Buffer.from(f.contents).toString("utf8").includes("__archflowWorkspace")) {
    console.error(`[web] ${f.path} contains the test hook __archflowWorkspace - refusing to build`);
    process.exit(1);
  }
const engine = readFileSync(engineSrc);
const files = {
  APP: `assets/app-${hash8(appJs)}.js`,
  CSS: `assets/app-${hash8(appCss)}.css`,
  ENGINE: `assets/engine-${hash8(engine)}.js`,
};
writeFileSync(join(dist, files.APP), appJs);
// chunks keep the content-hashed names esbuild gave them (the app imports them by relative path)
for (const f of chunkOuts) {
  const name = `assets/${basename(f.path)}`;
  writeFileSync(join(dist, name), f.contents);
  files[`CHUNK:${basename(f.path)}`] = name;
}
writeFileSync(join(dist, files.CSS), appCss);
writeFileSync(join(dist, files.ENGINE), engine);

let html = readFileSync(join(here, "index.html"), "utf8");
for (const [k, v] of Object.entries(files))
  if (!k.startsWith("CHUNK:")) html = html.replace(`{{${k}}}`, v);
if (/\{\{[A-Z]+\}\}/.test(html)) throw new Error("unfilled placeholder in index.html");
writeFileSync(join(dist, "index.html"), html);
for (const f of readdirSync(join(here, "public")))
  copyFileSync(join(here, "public", f), join(dist, f));

// Licences shipped with the page (the bundle contains MIT/ISC/Zlib/Apache code: notices must travel with it).
const lic = join(dist, "licenses");
mkdirSync(lic, { recursive: true });
copyFileSync(join(root, "THIRD_PARTY_NOTICES.md"), join(lic, "THIRD_PARTY_NOTICES.txt"));
copyFileSync(join(root, "LICENSE"), join(lic, "ArchFlow-LICENSE.txt"));
for (const f of readdirSync(join(root, "licenses")))
  if (f.endsWith(".txt")) copyFileSync(join(root, "licenses", f), join(lic, f));

// Security and caching headers (Cloudflare Static Assets `_headers` format; also used by `npm run web:serve`).
const csp = [
  "default-src 'none'",
  "script-src 'self' 'wasm-unsafe-eval'",
  "style-src 'self'",
  "img-src 'self' data: blob:",
  "media-src 'self' blob:",
  "connect-src 'self' data:",
  "font-src 'self'",
  "worker-src 'self' blob:",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
  "object-src 'none'",
].join("; ");
writeFileSync(
  join(dist, "_headers"),
  `/*
  Content-Security-Policy: ${csp}
  X-Content-Type-Options: nosniff
  Referrer-Policy: no-referrer
  Permissions-Policy: camera=(), microphone=(), geolocation=(), payment=(), usb=()
  Cross-Origin-Opener-Policy: same-origin
  X-Frame-Options: DENY

/index.html
  Cache-Control: no-cache

/
  Cache-Control: no-cache

/assets/*
  Cache-Control: public, max-age=31536000, immutable
`,
);
writeFileSync(join(dist, "robots.txt"), "User-agent: *\nAllow: /\n");

const report = Object.fromEntries(
  Object.values(files).map((f) => {
    const b = readFileSync(join(dist, f));
    return [f, { bytes: b.length, gzip: gzipSync(b).length }];
  }),
);
writeFileSync(join(dist, "build-manifest.json"), JSON.stringify(report, null, 2) + "\n");
for (const [f, s] of Object.entries(report))
  console.log(`[web] ${f}  ${s.bytes} B  (${s.gzip} B gzip)`);
console.log(`[web] built ${dist}${testHooks ? " (test build: automation hook included)" : ""}`);
