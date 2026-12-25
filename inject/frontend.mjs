// t3+'s copy of T3's own page, for T3 builds that load a custom frontend (View → Use Custom
// Frontend…): T3's bundled page out of its app.asar, with t3+'s boot stub (inject/frontend-boot.js)
// inlined first in index.html, so it runs before any of T3's code. The stub connects to t3+'s
// service, which loads t3+ into the page. Kept in <home>/frontend; T3 reloads its window when
// that folder changes, so it is only ever swapped whole, and only when something changed.
// The one call T3's page makes for a native context menu goes to t3+ instead
// (window.__t3plusShowContextMenu, set by the stub), for "Move to profile" in a project's menu.
import { createHash } from "node:crypto";
import { constants, copyFileSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { appVersion, t3Home as t3HomeOf } from "./app.mjs";
import { openAsar } from "./asar.mjs";

const { bootScript } = createRequire(import.meta.url)("./page-hooks.js");

const HERE = dirname(fileURLToPath(import.meta.url));
const CLIENT = "apps/server/dist/client";
const STAMP = "t3plus-frontend.json";
const MENU_CALL = "window.desktopBridge.showContextMenu(";
const OWN_MENU_CALL = "window.__t3plusShowContextMenu(";

const asarOf = (bundle) => join(bundle, "Contents", "Resources", "app.asar");
const readJson = (file) => { try { return JSON.parse(readFileSync(file, "utf8")); } catch { return null; } };
const t3plusVersion = () => readJson(join(HERE, "..", "extension", "package.json"))?.version ?? "0.0.0";

/** The app's bundled page as it is now, from a stat and its Info.plist (the archive is not read). */
export function bundledClientInfo(bundle) {
  const asar = asarOf(bundle);
  const { size, mtimeMs } = statSync(asar);
  let plist = "";
  try { plist = readFileSync(join(bundle, "Contents", "Info.plist"), "utf8"); } catch {}
  // A binary plist (none so far) is read by plutil.
  const t3Version = /<key>CFBundleShortVersionString<\/key>\s*<string>([^<]*)<\/string>/.exec(plist)?.[1] ?? appVersion(bundle) ?? "unknown";
  return { asar, asarSize: size, asarMtimeMs: mtimeMs, t3Version };
}

// The stamp minus what follows from the rest: two builds with the same key are the same. Not
// where the app is: the same app by another path (a link, a copy) builds the same page.
const keyOf = ({ t3Version, asarMtimeMs, asarSize, builtBy, bootHash }) => JSON.stringify([t3Version, asarMtimeMs, asarSize, builtBy, bootHash]);
// The app's part of the key: what a T3 started before a change could no longer match.
const appKeyOf = ({ t3Version, asarMtimeMs, asarSize }) => JSON.stringify([t3Version, asarMtimeMs, asarSize]);
function stampFor({ bundle, boot }) {
  const { asarSize, asarMtimeMs, t3Version } = bundledClientInfo(bundle);
  let bundlePath = bundle;
  try { bundlePath = realpathSync(bundle); } catch {}
  return { t3Version, bundlePath, asarMtimeMs, asarSize, menu: null, builtBy: t3plusVersion(), bootHash: createHash("sha256").update(boot).digest("hex") };
}
// Read only while it names a whole build: a folder without index.html is none.
const builtStamp = (dir) => (existsSync(join(dir, "index.html")) ? readJson(join(dir, STAMP)) : null);

// `rel` under the folder `dir`, or a throw if it would lead out of it.
function inside(dir, rel) {
  const base = resolve(dir);
  const at = resolve(base, rel);
  if (!at.startsWith(base + sep)) throw new Error(`a path in the app's archive leads out of its folder: ${rel}`);
  return at;
}

const countOf = (buf, what) => {
  let n = 0;
  for (let at = buf.indexOf(what); at >= 0; at = buf.indexOf(what, at + what.length)) n += 1;
  return n;
};

// The stub as index.html's first element. Inline, as the folder's policy allows: "</script" in
// the source would end the element early, so none is left in it.
const BOOT_OPEN = '<script id="t3plus-boot">';
const bootElement = (boot) => `${BOOT_OPEN}${boot.replace(/<\/script/gi, "<\\/script")}</script>`;

// T3's page into the folder `to`, with the boot stub first in index.html's head and the menu
// call site rewritten. Returns the stamp's menu: "rewritten", or "unrewritten" when T3's page
// has no such call or more than one (then it is left as it is, and the folder menu has no
// "Move to profile").
function writeBuild({ bundle, boot, to }) {
  const asar = asarOf(bundle);
  const archive = openAsar(asar);
  const sites = [];
  let html = null;
  try {
    const files = archive.list(CLIENT);
    // Only this user's: index.html holds the service's token.
    mkdirSync(to, { mode: 0o700 });
    for (const d of new Set(files.map((f) => dirname(f.path)))) {
      if (d !== CLIENT) mkdirSync(inside(to, d.slice(CLIENT.length + 1)), { recursive: true });
    }
    for (const f of files) {
      const rel = f.path.slice(CLIENT.length + 1);
      const out = inside(to, rel);
      const own = rel === "index.html" || /\.m?js$/.test(rel);
      // An APFS clone where it can: no bytes copied. Not the page or its scripts, which are read
      // (and maybe changed) wherever they are.
      if (f.unpacked && !own) { copyFileSync(inside(`${asar}.unpacked`, f.path), out, constants.COPYFILE_FICLONE); continue; }
      const data = f.unpacked ? readFileSync(inside(`${asar}.unpacked`, f.path)) : archive.read(f.path);
      if (rel === "index.html") { html = data.toString("utf8"); continue; }
      if (/\.m?js$/.test(rel)) { const n = countOf(data, MENU_CALL); if (n) sites.push({ out, data, n }); }
      writeFileSync(out, data);
    }
  } finally {
    archive.close();
  }
  if (html === null) throw new Error("no index.html in the app's bundled page");
  const head = /<head\b[^>]*>/i.exec(html);
  if (!head) throw new Error("no <head> in the app's index.html");
  const at = head.index + head[0].length;
  writeFileSync(join(to, "index.html"), html.slice(0, at) + bootElement(boot) + html.slice(at), { mode: 0o600 });
  if (sites.length !== 1 || sites[0].n !== 1) return "unrewritten";
  writeFileSync(sites[0].out, sites[0].data.toString("utf8").replace(MENU_CALL, OWN_MENU_CALL));
  return "rewritten";
}

/**
 * Builds <home>/frontend from the app at `bundle`, with the service's { port, token } baked
 * into the boot stub. Left as it is when that build is there already (T3 would reload for
 * nothing). Else built whole in frontend.next and swapped in by renames, so T3 sees one change.
 * `bootTemplate` and `hooks` stand in for the files (tests). Returns { swapped, stamp }.
 */
export function buildFrontend({ bundle, home, service, bootTemplate, hooks }) {
  const dir = join(home, "frontend");
  const next = join(home, "frontend.next");
  const old = join(home, "frontend.old");
  // Recover a previous swap interrupted between the two renames, even
  // while T3's updater is still writing the new app archive.
  if (!existsSync(dir) && builtStamp(old)) renameSync(old, dir);
  const boot = bootScript(service, { template: bootTemplate, hooks });
  const stamp = stampFor({ bundle, boot });
  const built = builtStamp(dir);
  if (built && keyOf(built) === keyOf(stamp)) return { swapped: false, stamp: built };

  rmSync(next, { recursive: true, force: true });
  try {
    stamp.menu = writeBuild({ bundle, boot, to: next });
    writeFileSync(join(next, STAMP), `${JSON.stringify(stamp, null, 1)}\n`);
  } catch (e) {
    rmSync(next, { recursive: true, force: true });
    throw e;
  }
  rmSync(old, { recursive: true, force: true });
  const replace = existsSync(dir);
  if (replace) renameSync(dir, old);
  try {
    renameSync(next, dir);
  } catch (e) {
    if (replace && !existsSync(dir)) renameSync(old, dir);
    rmSync(next, { recursive: true, force: true });
    throw e;
  }
  rmSync(old, { recursive: true, force: true });
  return { swapped: true, stamp };
}

/**
 * The boot stub alone made new in the build there (the service's port or token changed), T3's
 * page left as it is: for while the frontend is held back for a T3 that runs an older app,
 * whose page must still find the service. Whether it changed anything (T3 reloads then).
 */
export function refreshBoot({ home, service, bootTemplate, hooks }) {
  const dir = join(home, "frontend");
  const built = builtStamp(dir);
  if (!built) return false;
  const boot = bootScript(service, { template: bootTemplate, hooks });
  const bootHash = createHash("sha256").update(boot).digest("hex");
  if (built.bootHash === bootHash) return false;
  const html = readFileSync(join(dir, "index.html"), "utf8");
  const from = html.indexOf(BOOT_OPEN);
  const to = from < 0 ? -1 : html.indexOf("</script>", from);
  if (to < 0) throw new Error("no t3+ boot stub in the built index.html");
  // Each file written beside the folder and renamed in: T3 sees whole files, and one change.
  const put = (name, text, mode) => {
    const tmp = join(home, `frontend.${name}.next`);
    writeFileSync(tmp, text, { mode });
    renameSync(tmp, join(dir, name));
  };
  // Commit the stamp last. A failed page write must be retried on the
  // next check so the window can connect to the new service address.
  put("index.html", html.slice(0, from) + bootElement(boot) + html.slice(to + "</script>".length), 0o600);
  put(STAMP, `${JSON.stringify({ ...built, bootHash }, null, 1)}\n`, 0o644);
  return true;
}

/**
 * <home>/frontend as it stands: built (a whole build is there), upToDate (it is what
 * buildFrontend would build now), chosen (T3's settings name it as its custom frontend),
 * and its stamp's t3Version and menu. `service` is the service's { port, token }, by
 * default its state/service.json; T3's home by default as the feeds find it.
 */
export function frontendState({ bundle, home, service = readJson(join(home, "state", "service.json")), t3Home = t3HomeOf(home), bootTemplate, hooks }) {
  const dir = join(home, "frontend");
  const built = builtStamp(dir);
  let upToDate = false;
  // Whether T3's own part changed (a new app), not only t3+'s (its code, or the service's port or token).
  let appChanged = true;
  try {
    const want = stampFor({ bundle, boot: bootScript(service, { template: bootTemplate, hooks }) });
    upToDate = !!built && !!service && keyOf(built) === keyOf(want);
    appChanged = !built || appKeyOf(built) !== appKeyOf(want);
  } catch {}
  let chosen = false;
  try { chosen = readJson(join(t3Home, "userdata", "desktop-settings.json"))?.customFrontend?.directory === realpathSync(dir); } catch {}
  return { built: !!built, upToDate, appChanged, chosen, t3Version: built?.t3Version ?? null, menu: built?.menu ?? null };
}
