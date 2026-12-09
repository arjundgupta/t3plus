// What t3+ puts into T3's page besides itself, as source text: its keys first, its part of the
// project folder menu and its way out. The custom frontend's boot script
// (inject/frontend-boot.js) has them inlined. CommonJS, so both kinds of module can take it.
const fs = require("fs");
const path = require("path");

// T3's own scheme and host: its page is served from there, a custom frontend too.
const APP_ORIGIN = "t3code://app";

// T3 handles its thread keys (Cmd+Shift+[ and ]) at the window, in the capture phase, and
// stops them there; t3+'s profiles keep them to the open profile's threads, so t3+ must see
// them first. A window listener added before T3's own runs before it: in each new document,
// by a script that runs before the page's. It hands keys to window.__t3plusKeydown, which
// t3+ sets; T3 skips a key t3+ took (defaultPrevented). In the app's own page only.
const KEYS_FIRST_SOURCE = `(() => {
  const at = location.href;
  if (window.top !== window || (at !== ${JSON.stringify(APP_ORIGIN)} && !at.startsWith(${JSON.stringify(`${APP_ORIGIN}/`)})) || window.__t3plusKeysFirst) return;
  window.__t3plusKeysFirst = (e) => { const f = window.__t3plusKeydown; if (typeof f === "function") { try { f(e); } catch {} } };
  window.addEventListener("keydown", window.__t3plusKeysFirst, true);
})();`;

// T3's native menu for a project folder gets t3+'s "Move to profile" submenu, as main-loader.js
// does from T3's main process on older builds. Here from the page: T3's page asks its preload's
// desktopBridge.showContextMenu(items, position, source) for each menu. Given that real
// function, this makes the one to call instead. A menu goes through unchanged while t3+ is not
// loaded, or has no submenu to add.
const PROJECT_MENU_WRAPPER = `(realShow) => {
  const isProjectMenu = (items) => Array.isArray(items) && items.some((i) => i && i.id === "copy-path") && items.some((i) => i && i.id === "project-settings");
  return async (items, ...rest) => {
    let input = items;
    try {
      const extra = window.__t3plusInjected && isProjectMenu(items) ? window.__t3plusApp?.projectMenu?.() ?? null : null;
      if (extra && typeof extra.id === "string" && Array.isArray(extra.children)) {
        // Before T3's destructive items (kept last, after their separator), else at the end.
        const at = items.findIndex((i) => i && i.destructive === true);
        input = [...items];
        if (at >= 0) input[at] = { ...input[at], separatorBefore: true };
        input.splice(at < 0 ? input.length : at, 0, extra);
      }
    } catch {}
    const picked = await realShow(input, ...rest);
    // Told whenever t3+'s submenu was in it, a pick of its or not (T3 ignores ids it does not know).
    if (input !== items) { try { window.__t3plusApp?.projectMenuPick?.(typeof picked === "string" && picked.startsWith("t3plus:") ? picked : null); } catch {} }
    return picked;
  };
}`;

/** t3+ out of a page: its app stopped, its styles gone (the page reloads after). */
const REMOVE_SOURCE = `(() => { try { window.__t3plusApp?.stop(); } catch {} document.getElementById("t3plus-css")?.remove(); })();`;

// What the boot script's hooks spot gets: the keys first, then wrapMenu(realShow) and
// removeT3plus() for the script to use.
const HOOKS_SOURCE = `${KEYS_FIRST_SOURCE}
const wrapMenu = ${PROJECT_MENU_WRAPPER};
const removeT3plus = () => { ${REMOVE_SOURCE} };`;

/**
 * The boot script for a service at { port, token }: inject/frontend-boot.js with the service's
 * address and the hooks in place of its two placeholders. `template` and `hooks` stand in for
 * those (tests).
 */
function bootScript(service, { template = fs.readFileSync(path.join(__dirname, "frontend-boot.js"), "utf8"), hooks = HOOKS_SOURCE } = {}) {
  if (!template.includes("__T3PLUS_SERVICE__") || !template.includes("/*__T3PLUS_HOOKS__*/")) throw new Error("the boot script's template lacks its placeholders");
  // Functions as replacements: a "$" in the sources stays as it is.
  return template
    .replace("__T3PLUS_SERVICE__", () => JSON.stringify({ port: service.port, token: service.token }))
    .replace("/*__T3PLUS_HOOKS__*/", () => hooks);
}

module.exports = { APP_ORIGIN, HOOKS_SOURCE, bootScript };
