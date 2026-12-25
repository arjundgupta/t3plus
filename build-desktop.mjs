// Builds the desktop bundle (minified) from extension/ into dist/ next to this file
// (~/.t3plus/dist in the standard install).
//   node ~/.t3plus/build-desktop.mjs <path to the extension folder, with `npm ci` done>
// Written into a scratch folder first and moved into place file by file, so a
// window reload during a build never loads half-written files.
import { copyFileSync, mkdirSync, mkdtempSync, renameSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
const src = resolve(process.argv[2] ?? ".");
const out = join(dirname(fileURLToPath(import.meta.url)), "dist");
const esbuild = createRequire(join(src, "package.json"))("esbuild");
mkdirSync(out, { recursive: true });
// The app and a verification run can build at the same time.
const work = mkdtempSync(join(out, ".building-"));
try {
  await esbuild.build({ entryPoints: [join(src, "src/content/index.js")], outfile: join(work, "content.js"), bundle: true, format: "iife", target: "chrome120", minify: true, legalComments: "eof", define: { __T3PLUS_FEED_BASE__: '""' }, logLevel: "warning" });
  await esbuild.build({ entryPoints: [join(src, "src/styles/content.css")], outfile: join(work, "content.css"), minify: true, logLevel: "warning" });
  for (const sample of ["sample-spectrum.svg", "sample-spectrum-light.svg"]) copyFileSync(join(src, `assets/${sample}`), join(work, sample));
  for (const file of ["sample-spectrum.svg", "sample-spectrum-light.svg", "content.css", "content.js"]) renameSync(join(work, file), join(out, file));
} finally {
  rmSync(work, { recursive: true, force: true });
}
console.log("built", out);
