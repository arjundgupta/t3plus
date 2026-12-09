// Evaluated inside the T3 Code desktop app's main process (through Node's inspector), on T3
// builds that still open it. Newer builds turned that off: there, inject/service.mjs does
// this job for t3+'s copy of T3's page. Injects t3+ into the app window, re-injects after
// reloads, and keeps the usage feed fresh (with inject/hub.js, which both loaders share).
// Everything here ends when the app quits. `globalThis.__t3plus.dispose()` undoes it.
// `require` is the inspector's while this is evaluated, gone after its first await: every
// module is taken at the top.
(async () => {
  const electron = require("electron");
  const fs = require("fs");
  const path = require("path");
  const os = require("os");
  const HOME = path.join(os.homedir(), ".t3plus");
  // The shared parts and the data feeds, loaded fresh on every run of the loader.
  const fresh = (file) => {
    const module = path.join(HOME, file);
    delete require.cache[require.resolve(module)];
    return require(module);
  };
  const { createHub, readBundle } = fresh("inject/hub.js");
  const createFeeds = fresh("inject/feeds.js");
  // Checked before the copy that is running is touched: with files missing (a rebuild under
  // way, or never built) it keeps its styles and feeds rather than being stopped for nothing.
  if (!readBundle(HOME)) return "files:error t3+ files missing in ~/.t3plus";
  if (globalThis.__t3plus) { try { globalThis.__t3plus.dispose(); } catch {} }
  const state = { cssKeys: new Map(), undo: [], log: [], injected: new Set() };
  const log = (...a) => { state.log.push(`${new Date().toISOString()} ${a.join(" ")}`); if (state.log.length > 60) state.log.shift(); };
  const appOrigin = __APP_ORIGIN__;
  // The origin itself, not a prefix of it ("t3code://app" must not match "t3code://apple").
  const isTarget = (wc) => {
    try {
      if (wc.isDestroyed() || wc.getType() !== "window") return false;
      const url = wc.getURL();
      return url === appOrigin || url.startsWith(`${appOrigin}/`);
    } catch {
      return false;
    }
  };
  // The same check in the page, as each script given to it runs: the window may have gone
  // to another page since it was checked here, and that page gets nothing of t3+'s.
  const PAGE_GUARD = `if (location.href !== ${JSON.stringify(appOrigin)} && !location.href.startsWith(${JSON.stringify(`${appOrigin}/`)})) throw new Error("t3+: not the app page");\n`;
  const inPage = (code) => PAGE_GUARD + code;
  const uncss = (wc, key) => { try { Promise.resolve(wc.removeInsertedCSS(key)).catch(() => {}); } catch {} };
  const contentsById = (id) => electron.webContents.getAllWebContents().find((wc) => wc.id === id) ?? null;
  // The hub's messages, for the stand-in in the page (inject/page-stub.js).
  const pageOf = (wc) => ({ id: wc.id, send: (message) => wc.executeJavaScript(inPage(`window.__t3plusReceive?.(${JSON.stringify(message)});0`)) });
  // "In use": its window shown and not minimized. The page says when it is hidden, but only
  // once T3 has shown the window (T3 keeps background throttling off until then, and with it
  // the page reports itself visible). Focus does not matter: T3 on a second screen while you
  // work elsewhere still gets fresh data.
  const inUse = (id) => {
    const wc = contentsById(id);
    if (!wc || !isTarget(wc)) return false;
    const win = electron.BrowserWindow.fromWebContents(wc);
    if (!win) return true;
    return win.isVisible() && !win.isMinimized();
  };
  const hub = createHub({
    home: HOME,
    log,
    createFeeds,
    t3Version: () => electron.app.getVersion(),
    pages: () => electron.webContents.getAllWebContents().filter((wc) => isTarget(wc) && state.injected.has(wc.id)).map(pageOf),
    inUse,
  });
  state.undo.push(() => hub.dispose());

  async function inject(wc) {
    // Asked again after each wait: by then the window may show another page, or a newer
    // loader may have taken over (it injects this window itself).
    const gone = () => state.disposed || !isTarget(wc);
    if (gone()) return "skip";
    // The new files first: missing (a rebuild under way), the copy that is running stays
    // as it is rather than being stopped for nothing.
    const files = hub.bundle();
    if (!files) throw new Error("t3+ files missing in ~/.t3plus");
    // A copy that is already running (re-run of `on`, or new files) is stopped first, so
    // the page never needs a reload: newer builds expose their app, the first one bows out
    // when its stand-in extension id goes away.
    const replaced = await wc.executeJavaScript(inPage(`(async () => {
      if (!window.__t3plusInjected) return false;
      if (window.__t3plusApp) { try { window.__t3plusApp.stop(); } catch {} window.__t3plusApp = null; }
      else if (window.chrome && window.chrome.runtime) {
        try { window.chrome.runtime.id = ""; } catch {}
        document.documentElement.appendChild(document.createComment("t3plus")).remove();
        await new Promise((r) => setTimeout(r, 800));
      }
      window.__t3plusInjected = false;
      return true;
    })()`));
    if (gone()) return "skip";
    // The stopped copy's styles: this loader's, or those of the one before it (its dispose
    // leaves them, so the copy was never unstyled while it still ran).
    const oldKey = state.cssKeys.get(wc.id) ?? globalThis.__t3plusCssKeys?.get(wc.id);
    if (oldKey) { try { await wc.removeInsertedCSS(oldKey); } catch {} }
    // This machine as T3 names it, for t3+'s per-machine settings: waited for briefly,
    // else handed over when T3's server answers (t3+ is not held back for it).
    const asking = hub.hostEnvironment();
    const environment = await Promise.race([asking, new Promise((r) => setTimeout(() => r(null), 400))]);
    if (gone()) return "skip";
    if (!environment) {
      asking.then((env) => env && !gone() && pageOf(wc).send({ kind: "environment", env }).catch(() => {}));
    }
    const { boot, feedTimes } = hub.boot(environment);
    const key = await wc.insertCSS(files.css);
    if (gone()) {
      uncss(wc, key);
      return "skip";
    }
    state.cssKeys.set(wc.id, key);
    (globalThis.__t3plusCssKeys ??= new Map()).set(wc.id, key);
    await wc.executeJavaScript(inPage(`window.__t3plusBoot=${JSON.stringify(boot)};\n${files.stub}\n;window.__t3plusInjected=true;\n${files.js}\n;0`));
    state.injected.add(wc.id);
    hub.delivered(wc.id, feedTimes); // boot.feeds carried these
    log(replaced ? "re-injected into" : "injected into", wc.id);
    return replaced ? "re-injected" : "injected";
  }
  // One injection at a time per window: a load (a reload, a new page) while the window is
  // still being injected waits for it, then finds that copy and replaces it. Run side by
  // side, both found none running and the page got two copies and two stylesheets. One
  // that never settles (a hung page) holds the next back a few seconds only.
  const injecting = new Map(); // webContents id -> the injection under way, settled
  function injectOnce(wc) {
    const id = wc.id;
    const before = injecting.get(id);
    const ready = before ? Promise.race([before, new Promise((r) => setTimeout(r, 5000))]) : Promise.resolve();
    const run = ready.then(() => inject(wc));
    const settled = run.then(() => {}, () => {});
    injecting.set(id, settled);
    settled.then(() => { if (injecting.get(id) === settled) injecting.delete(id); });
    return run;
  }
  // Each window's listeners, taken off on dispose, or as soon as the window is gone along
  // with all that was kept about it (T3 makes and drops web contents: previews, devtools).
  const detach = new Map(); // webContents id -> () => void
  function attach(wc) {
    if (detach.has(wc.id)) return;
    const id = wc.id;
    const onLoad = () => { injectOnce(wc).catch((e) => log("inject failed:", e && e.message)); };
    // Electron passes the text as the third argument (older) or on the event (newer).
    // Only the app's own page speaks for t3+, not a frame embedded in it. Nothing it says
    // may throw here: that would be an uncaught error in T3's main process.
    const onConsole = (event, _level, message) => {
      try {
        const frame = event && event.frame;
        const main = wc.mainFrame;
        if (frame && main && (frame.processId !== main.processId || frame.routingId !== main.routingId)) return;
        if (!isTarget(wc)) return;
        hub.onNote(pageOf(wc), typeof message === "string" ? message : event && event.message);
      } catch (e) {
        log("page note failed:", e && e.message);
      }
    };
    const onDestroyed = () => {
      off();
      hub.forget(id);
      state.injected.delete(id);
      state.cssKeys.delete(id);
      globalThis.__t3plusCssKeys?.delete(id);
    };
    const off = () => {
      detach.delete(id);
      try { wc.off("did-finish-load", onLoad); wc.off("console-message", onConsole); wc.off("destroyed", onDestroyed); } catch {}
    };
    wc.on("did-finish-load", onLoad);
    wc.on("console-message", onConsole);
    wc.once("destroyed", onDestroyed);
    detach.set(id, off);
  }
  const onCreated = (_e, wc) => attach(wc);
  electron.app.on("web-contents-created", onCreated);
  state.undo.push(() => electron.app.off("web-contents-created", onCreated));

  // T3's native menu for a project folder gets t3+'s "Move to profile" submenu. T3 builds
  // it here, in the main process, from items its page sends over IPC: as the menu opens
  // the page is asked for the submenu (window.__t3plusApp.projectMenu), and a pick from it
  // goes back to the page. T3 ignores a picked id it does not know. Its own handler is put
  // back on dispose; without it (a T3 that moved the menu) nothing changes.
  const MENU_CHANNEL = "desktop:context-menu";
  const invokeHandlers = electron.ipcMain._invokeHandlers;
  const t3Menu = invokeHandlers instanceof Map ? invokeHandlers.get(MENU_CHANNEL) : null;
  if (typeof t3Menu === "function") {
    const own = t3Menu.__t3plusOwn ?? t3Menu; // an older loader's wrapper left in place: T3's own under it
    const isProjectMenu = (items) => Array.isArray(items) && items.some((i) => i && i.id === "copy-path") && items.some((i) => i && i.id === "project-settings");
    const wrapped = async (event, raw) => {
      let input = raw;
      const wc = event && event.sender;
      try {
        if (!state.disposed && wc && isTarget(wc) && state.injected.has(wc.id) && raw && isProjectMenu(raw.items)) {
          const extra = await Promise.race([
            wc.executeJavaScript(inPage("(() => { try { return window.__t3plusApp?.projectMenu?.() ?? null; } catch { return null; } })()")),
            new Promise((r) => setTimeout(() => r(null), 300)),
          ]);
          if (extra && typeof extra.id === "string" && Array.isArray(extra.children)) {
            // Before T3's destructive items (kept last, after their separator), else at the end.
            // With an item of ours marked separatorBefore, T3 adds no separator of its own
            // before its destructive ones: the first of them gets it explicitly.
            const at = raw.items.findIndex((i) => i && i.destructive === true);
            const items = [...raw.items];
            if (at >= 0) items[at] = { ...items[at], separatorBefore: true };
            items.splice(at < 0 ? items.length : at, 0, extra);
            input = { ...raw, items };
          }
        }
      } catch {}
      const picked = await own(event, input);
      // Told whenever t3+'s submenu was in it, a pick of its or not: the folder right-clicked
      // is forgotten either way (a menu opened later, without a right-click, is not about it).
      if (input !== raw && wc && !wc.isDestroyed()) {
        const pick = typeof picked === "string" && picked.startsWith("t3plus:") ? picked : null;
        wc.executeJavaScript(inPage(`(() => { try { window.__t3plusApp?.projectMenuPick?.(${JSON.stringify(pick)}); } catch {} })();0`)).catch(() => {});
      }
      return picked;
    };
    wrapped.__t3plusOwn = own;
    electron.ipcMain.removeHandler(MENU_CHANNEL);
    electron.ipcMain.handle(MENU_CHANNEL, wrapped);
    state.undo.push(() => {
      // Only when it is still this wrapper (T3 may have registered a new handler since).
      if (invokeHandlers.get(MENU_CHANNEL) !== wrapped) return;
      electron.ipcMain.removeHandler(MENU_CHANNEL);
      electron.ipcMain.handle(MENU_CHANNEL, own);
    });
    log("project menu: Move to profile added");
  } else log("project menu: T3's handler not found, Move to profile off");

  state.publish = hub.publish;
  state.data = hub.data;
  state.debug = hub.debug;

  state.dispose = (reload = false) => {
    // A loader still injecting (a second `on` arrived mid-loop) stops attaching and
    // injecting from here on.
    state.disposed = true;
    for (const off of [...detach.values()]) off();
    for (const fn of state.undo.splice(0)) fn();
    // `off` takes t3+'s styles away with its page. A newer loader leaves them to the copy
    // still running until it has stopped that copy (its inject removes them then).
    if (reload) {
      for (const wc of electron.webContents.getAllWebContents()) {
        const key = state.cssKeys.get(wc.id);
        if (key) { uncss(wc, key); globalThis.__t3plusCssKeys?.delete(wc.id); }
        try { if (state.injected.has(wc.id) && !wc.isDestroyed()) wc.reload(); } catch {}
      }
    }
    delete globalThis.__t3plus;
    return "disposed";
  };
  globalThis.__t3plus = state;

  const results = [];
  for (const wc of electron.webContents.getAllWebContents()) {
    if (state.disposed) break;
    attach(wc);
    try { results.push(`${wc.id}:${await injectOnce(wc)}`); } catch (e) { results.push(`${wc.id}:error ${e && e.message}`); }
  }
  return results.join(", ");
})()
