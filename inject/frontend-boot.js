// t3+'s boot script in T3's custom frontend: inject/frontend.mjs puts it first in index.html's
// head, so it runs before any of T3's code. It puts t3+'s keys first, makes the folder menu
// T3's page calls (window.__t3plusShowContextMenu, in place of desktopBridge.showContextMenu),
// and stays connected to the t3+ service (inject/service.mjs), which loads t3+ into the page
// and talks to it. A template: bootScript() in inject/page-hooks.js fills in the service's
// address and the hooks. Nothing here may throw into T3's page.
(() => {
  try {
    const service = __T3PLUS_SERVICE__;
    /*__T3PLUS_HOOKS__*/
    window.__t3plusShowContextMenu = wrapMenu((...a) => window.desktopBridge.showContextMenu(...a));

    let socket = null;
    let wait = 250;
    const send = (message) => {
      try { if (socket && socket.readyState === 1) socket.send(JSON.stringify(message)); } catch {}
    };
    const seen = () => ({ visible: document.visibilityState === "visible", focused: document.hasFocus() });
    let shown = "";
    const report = () => {
      const now = seen();
      if (JSON.stringify(now) === shown) return;
      shown = JSON.stringify(now);
      send({ type: "visibility", ...now });
    };

    // Code runs as an inline script: the page's policy allows those, not eval. What it
    // gives back is a promise on its element; a syntax error comes as the window's error event,
    // and is marked notRun (nothing of the code ran).
    const run = (body) => {
      const el = document.createElement("script");
      el.textContent = `document.currentScript.__t3plusRun = (async () => {\n${body}\n})();`;
      let failed = null;
      const onError = (e) => { failed = e.error || new Error(e.message); };
      window.addEventListener("error", onError);
      try { (document.head || document.documentElement).appendChild(el); } finally { window.removeEventListener("error", onError); el.remove(); }
      if (el.__t3plusRun) return el.__t3plusRun;
      const error = failed || new Error("the code did not run");
      try { error.notRun = true; } catch {}
      return Promise.reject(error);
    };
    const why = (e) => { try { return String(e); } catch { return "error"; } };

    // The hub's messages for t3+ (window.__t3plusReceive, set by its page stub). Ones that come
    // before t3+ has run, its load waiting for the document, are kept for it until it has.
    let held = [];
    const receive = (message) => {
      if (typeof window.__t3plusReceive !== "function") { if (held.length < 50) held.push(message); return; }
      try { window.__t3plusReceive(message); } catch {}
    };

    // t3+ into the page: a copy already running is stopped first, as main-loader.js does
    // (no reload), its styles stay until the new ones replace them, and the new styles
    // go first in the head, so T3's rules still win ties.
    const load = ({ boot, css, stub, js }) => {
      if (window.__t3plusInjected) {
        if (window.__t3plusApp) { try { window.__t3plusApp.stop(); } catch {} window.__t3plusApp = null; }
        window.__t3plusInjected = false;
      }
      let el = document.getElementById("t3plus-css");
      if (!el) { el = document.createElement("style"); el.id = "t3plus-css"; }
      if (el.textContent !== css) el.textContent = css;
      const head = document.head || document.documentElement;
      if (head.firstChild !== el) head.insertBefore(el, head.firstChild);
      window.__t3plusBoot = boot;
      run(`${stub}\n;window.__t3plusInjected = true;\n${js}`).catch((e) => send({ type: "note", text: "[t3plus]" + JSON.stringify({ what: "loadFailed", error: why(e) }) }));
      // The stub ran by now (the script runs as it is added): what came for it meanwhile, in order.
      const kept = held;
      held = [];
      for (const message of kept) receive(message);
    };
    // t3+ out of the page (stopped, its styles gone), and then the page reloads clean, as
    // main-loader.js does. One that has no t3+ in it (a second off) is left as it is.
    const remove = () => {
      const had = window.__t3plusInjected === true || document.getElementById("t3plus-css") !== null;
      try { removeT3plus(); } catch {}
      window.__t3plusApp = null;
      window.__t3plusInjected = false;
      if (had) location.reload();
    };
    // An expression's value; code that is not one runs as a function body (statements, and
    // `return` for a value), as T3's inspector took it.
    const evaluate = ({ id, code }) => {
      const answer = (result) => {
        try { JSON.stringify(result.value); } catch { result = { ok: false, error: "the result is not JSON" }; }
        send({ type: "evalResult", id, ...result });
      };
      run(`return (\n${code}\n);`)
        .catch((e) => (e && e.notRun && e.name === "SyntaxError" ? run(code) : Promise.reject(e)))
        .then((value) => answer({ ok: true, value }), (e) => answer({ ok: false, error: why(e) }));
    };

    // A load, remove or off waits for the document to be parsed, and only the latest of them is done.
    let latest = 0;
    const handle = (m) => {
      if (m.type === "message") receive(m.message);
      else if (m.type === "eval") evaluate(m);
      else if (m.type === "load" || m.type === "remove" || m.type === "off") {
        if (m.type !== "load") held = [];
        const n = (latest += 1);
        const act = () => {
          if (n !== latest) return;
          try {
            if (m.type === "load") load(m);
            else if (m.type === "remove") remove();
          } catch {}
        };
        if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", act, { once: true });
        else act();
      }
    };

    // Connected for as long as the page lives: again after each drop, sooner after one that
    // came once the service had answered, never faster than every 250 ms. The token goes as
    // the subprotocol, not in the URL: the browser puts a URL that fails on the page's console.
    const connect = () => {
      let ws;
      try { ws = new WebSocket(`ws://127.0.0.1:${service.port}/page`, `t3plus.${service.token}`); } catch { return retry(); }
      socket = window.__t3plusSocket = ws;
      ws.onopen = () => {
        const now = seen();
        shown = JSON.stringify(now);
        send({ type: "hello", ...now, href: location.href, t3plusLoaded: window.__t3plusInjected === true });
      };
      ws.onmessage = (e) => {
        wait = 250;
        try { handle(JSON.parse(e.data)); } catch {}
      };
      ws.onclose = () => { socket = null; retry(); };
    };
    const retry = () => {
      setTimeout(connect, wait);
      wait = Math.min(wait * 2, 5000);
    };
    document.addEventListener("visibilitychange", report);
    window.addEventListener("focus", report);
    window.addEventListener("blur", report);
    connect();
  } catch {}
})();
