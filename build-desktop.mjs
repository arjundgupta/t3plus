// Builds the desktop bundle (minified) from extension/ into dist/ next to this file
// (~/.t3plus/dist in the standard install).
//   node ~/.t3plus/build-desktop.mjs <path to the extension folder, with `npm ci` done>
// Written into a scratch folder first and moved into place file by file, so a
// window reload during a build never loads half-written files.
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, renameSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
const src = resolve(process.argv[2] ?? ".");
const out = join(dirname(fileURLToPath(import.meta.url)), "dist");
const work = `${out}.building`;
const require = createRequire(join(src, "package.json"));
const esbuild = require("esbuild");
const queue = join(dirname(src), "inject/queue");
rmSync(work, { recursive: true, force: true });
mkdirSync(work, { recursive: true });
mkdirSync(out, { recursive: true });
await esbuild.build({ entryPoints: [join(src, "src/content/index.js")], outfile: join(work, "content.js"), bundle: true, format: "iife", target: "chrome120", minify: true, legalComments: "eof", define: { __T3PLUS_FEED_BASE__: '""' }, logLevel: "warning" });
await esbuild.build({ entryPoints: [join(src, "src/styles/content.css")], outfile: join(work, "content.css"), minify: true, logLevel: "warning" });
for (const sample of ["sample-spectrum.svg", "sample-spectrum-light.svg"]) copyFileSync(join(src, `assets/${sample}`), join(work, sample));
for (const file of ["sample-spectrum.svg", "sample-spectrum-light.svg", "content.css", "content.js"]) renameSync(join(work, file), join(out, file));
if (require(join(queue, "bridge.cjs")).enabled(dirname(out))) {
  execFileSync("xcrun", ["swiftc", "-O", join(queue, "Power.swift"), "-o", join(work, "queue-power")], { stdio: "inherit" });
  renameSync(join(work, "queue-power"), join(out, "queue-power"));
}
rmSync(work, { recursive: true, force: true });
console.log("built", out);
