(() => {
  window.__t3QueueDispose?.();
  const host = document.createElement("div");
  host.id = "t3-job-queue";
  function own(node) {
    node.setAttribute("data-t3plus-owned", "");
    node.setAttribute("data-t3plus-queue", "");
    return node;
  }
  own(host);
  const root = host.attachShadow({ mode: "open" });
  root.innerHTML = __PANEL__;
  document.body.append(host);
  const dialog = root.querySelector("dialog");
  const el = (id) => root.getElementById(id);
  let disposed = false;
  // The scheduler is shared across profiles. Keep its real thread names, job
  // prompts, machine names and paths out of screenshot mode entirely.
  function hidden() {
    const settings = window.__t3plusApp?.state?.settings;
    return disposed || settings?.general?.profilesOnly || settings?.demo?.enabled ||
      document.documentElement.hasAttribute("data-t3plus-demo");
  }
  const send = (type, fields = {}) => {
    if (!hidden()) window.__t3plusTell("jobQueue", { command: { type, ...fields } });
  };
  const icon = (size = 16) =>
    '<svg aria-hidden="true" width="' +
    size +
    '" height="' +
    size +
    '" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M4 6h16M4 12h9M4 18h6M18 10l-3 5h5l-3 5"/></svg>';
  function node(parent, tag, text, style = "") {
    const n = document.createElement(tag);
    n.className = style;
    n.textContent = text;
    parent?.append(n);
    return n;
  }
  function button(parent, text, action, style = "") {
    const b = node(parent, "button", text, style);
    b.type = "button";
    b.onclick = action;
    return b;
  }
  function choices(group, items, value, change) {
    group.replaceChildren();
    for (const [id, name] of items) {
      const option = button(group, name, () => {
        if (group.dataset.value === id) return;
        choose(group, id);
        change(id);
      });
      option.dataset.value = id;
      option.title = name;
    }
    choose(group, value);
  }
  function choose(group, value) {
    group.dataset.value = value;
    for (const item of group.children)
      item.setAttribute("aria-pressed", String(item.dataset.value === value));
  }
  let s,
    tab = 0,
    frame,
    context,
    index,
    dirty = false,
    lastProjects = "",
    sidebarSignature = "",
    composeSignature = "",
    marksSignature = "",
    stale = false,
    draft = { host: "local" },
    lastPeer = "",
    lastPeerEnv,
    retry,
    awaiting,
    submitTimer;
  const expanded = new Set();
  const cards = new Map();
  const hosts = () => [
    ["auto", "Auto"],
    ["local", "This Mac"],
    ...(s.remote ? [["remote", s.remote.name]] : []),
  ];
  const WORKLOADS = [
    "auto",
    "interactive",
    "browser",
    "build",
    "ml",
    "render",
    "monitor",
    "apple",
  ];
  const PROFILES = [
    "Interactive",
    "Battery saver",
    "Plugged in",
    "Overnight",
    "Remote only",
    "Deadline",
  ];
  const capitalize = (text) => text.charAt(0).toUpperCase() + text.slice(1);
  const differentPeer = (j) => j.remoteEnv && j.remoteEnv !== s.remote?.env;
  const hostName = (id, j) => id === "remote" && differentPeer(j)
    ? "Original Mac" : hosts().find(([h]) => h === id)?.[1] || id;
  const terminal = (j) => ["done", "cancelled"].includes(j.phase);
  const isThreadJob = (j) => (j.kind || "thread") === "thread";
  const trackingOnly = (j) => j.registered || j.trackingOnly || (j.kind === "process" && j.phase === "review");
  const jobById = (id) => index.jobs.get(id);
  const jobName = (j) => j.title || j.id;
  const kindLabel = (j) =>
    j.kind === "process"
      ? "Process"
      : j.kind === "external"
        ? "External"
        : null;
  const waitingOn = (j) =>
    (j.dependsOn || []).map(jobById).filter((d) => d && d.phase !== "done");
  const processesOf = (key) => index.processes.get(key) || [];
  function group(items, keyOf) {
    const groups = new Map();
    for (const item of items) {
      const key = keyOf(item);
      if (groups.has(key)) groups.get(key).push(item);
      else groups.set(key, [item]);
    }
    return groups;
  }
  function buildIndex() {
    const managed = s.jobs.filter((j) => j.thread && !terminal(j)).reverse();
    return {
      jobs: new Map(s.jobs.map((j) => [j.id, j])),
      managed: new Map(managed.map((j) => [threadKey(j), j])),
      processes: group(
        s.jobs.filter((j) => !j.thread && j.owner && !terminal(j)),
        (j) => localKey(j.owner),
      ),
      live: group(s.live, (r) => localKey(r.thread)),
      children: new Map((s.children || []).map((c) => [localKey(c.thread), c])),
      projects: new Map(s.projects.map((p) => [p.id, p])),
    };
  }
  function duration(ms) {
    if (!(ms > 0)) return "";
    const minutes = Math.max(1, Math.round(ms / 60000));
    if (minutes < 60) return minutes + "m";
    return (
      Math.floor(minutes / 60) +
      "h" +
      (minutes % 60 ? " " + (minutes % 60) + "m" : "")
    );
  }
  const clock = (at) =>
    at
      ? new Date(at).toLocaleString([], {
          month: "short",
          day: "numeric",
          hour: "numeric",
          minute: "2-digit",
        })
      : "";
  const localInput = (at) =>
    at
      ? new Date(at - new Date(at).getTimezoneOffset() * 60000)
          .toISOString()
          .slice(0, 16)
      : "";
  function activityText(a) {
    if (!a) return "";
    return [
      a.kind,
      a.children ? a.children + " subagents" : null,
      a.liveProcesses ? a.liveProcesses + " processes" : null,
      a.failedTools ? a.failedTools + " failed tools" : null,
    ]
      .filter(Boolean)
      .join(" · ");
  }
  function jobStatus(j, queued = 0) {
    if (["armed", "ready", "draining"].includes(j.phase)) {
      const deps = waitingOn(j);
      const broken = deps.find((d) =>
        ["failed", "cancelled"].includes(d.phase),
      );
      if (broken) return "Blocked · " + jobName(broken) + " " + broken.phase;
      if (deps.length)
        return (
          "Waiting on " + deps.length + (deps.length === 1 ? " job" : " jobs")
        );
    }
    const process = j.kind === "process";
    const label = {
      armed: queued ? "Queued" : "Next run",
      draining: "Queued",
      ready:
        j.ac && !s.ac
          ? "Waiting for power"
          : s.paused
            ? "Paused"
            : j.run
              ? "Waiting to resume"
              : "Queued",
      running: process
        ? j.process?.stalled
          ? "Stalled"
          : "Running"
        : j.status === "waiting"
          ? "Waiting for input"
          : "Working",
      sending: "Starting",
      stopping: "Pausing",
      review: isThreadJob(j) ? "Check T3" + (j.note ? " · " + j.note : "") : "Check job",
      done: "Completed",
      failed:
        "Failed" +
        (j.process?.exitCode != null ? " · exit " + j.process.exitCode : ""),
      cancelled: trackingOnly(j) ? "Tracking stopped" : "Cancelled",
      suspended: "Suspended",
    }[j.phase];
    return label || capitalize(String(j.phase || "Unknown"));
  }
  const localKey = (id) => s.env + ":" + id;
  const threadKey = (j) =>
    (j.assignedHost === "remote" ? j.remoteEnv ?? s.remote?.env : s.env) + ":" + j.thread;
  const split = (key) => [
    key.slice(0, key.indexOf(":")),
    key.slice(key.indexOf(":") + 1),
  ];
  function route() {
    try {
      const path = location.hash.startsWith("#/") ? location.hash.slice(1) : location.pathname;
      const [env, id] = path.split(/[?#]/)[0].split("/").slice(1);
      if (!env || !id || ["draft", "settings"].includes(env)) return "";
      return [env, id].map(decodeURIComponent).join(":");
    } catch { return ""; }
  }
  const childFor = (key) => index.children.get(key);
  const owner = (key) => {
    const child = childFor(key);
    return child?.origin === "provider_native" &&
      !index.live.has(key)
      ? localKey(child.parent)
      : key;
  };
  const managed = (key) => index.managed.get(owner(key));
  const powerLabel = (j) => (j.ac ? "AC only" : "Any power");
  const entries = () => [
    ...document.querySelectorAll("[data-thread-item] [data-sidebar-row]"),
  ];
  function describe(key) {
    const target = owner(key);
    const [env, id] = split(target);
    const viaParent = target !== key;
    const job = managed(key);
    const runs = index.live.get(target) || [];
    const pending = runs.filter((r) => r.status === "queued");
    const active = runs.filter((r) => r.status !== "queued");
    const run = active[0];
    const queued = pending.length;
    const remote = env !== s.env;
    const blocked =
      active.length > 1
        ? "Multiple turns are active"
        : run?.status === "waiting" || run?.asking
          ? "Answer the pending question in T3"
          : null;
    const status = job
      ? jobStatus(job, queued)
      : remote
        ? "Remote"
        : blocked
          ? "Busy"
          : run
            ? "Working"
            : queued
              ? "Queued"
              : "Idle";
    return { job, run, blocked, remote, status, id, queued, viaParent };
  }
  function openThread(key) {
    dialog.close();
    const row = entries().find((r) => r.dataset.sidebarRow === key && !r.closest("[inert]"));
    if (row) return row.click();
    location.hash = "#/" + split(key).map(encodeURIComponent).join("/");
  }
  function options(key) {
    const { job, remote, blocked, run, id, queued, viaParent } = describe(key);
    const choices = [];
    function option(name, label, action, extra = {}) {
      choices.push({ id: "job-queue:" + name, label, action, ...extra });
    }
    if (viaParent)
      option("scope", "Controls the parent and its subagents", null, {
        disabled: true,
      });
    if (remote && !job)
      option("remote", "Power controls unavailable for remote threads", null, {
        disabled: true,
      });
    else if (job) {
      if (job.reason) option("reason", job.reason, null, { disabled: true });
      option("ac", "Plugged in only", () => send("toggle", { id: job.id }), {
        checked: job.ac === true,
        disabled: job.ac === true,
      });
      option("any", "Any power", () => send("toggle", { id: job.id }), {
        checked: !job.ac,
        disabled: !job.ac,
      });
      if (job.phase === "ready")
        option("first", "Move first", () => send("first", { id: job.id }));
      if (["review", "failed"].includes(job.phase))
        option("retry", "Retry", () => send("retry", { id: job.id }));
      if (job.phase !== "failed")
        option("cancel", "Cancel job", () => send("cancel", { id: job.id }), {
          disabled: ["stopping", "sending"].includes(job.phase),
        });
      option(
        "remove",
        job.phase === "running" ? "Stop managing" : "Remove from queue",
        () => send("remove", { id: job.id }),
        { disabled: ["stopping", "sending"].includes(job.phase) },
      );
    } else if (blocked)
      option("busy", blocked, null, {
        disabled: true,
      });
    else {
      const prefix = viaParent
        ? "Manage parent"
        : queued
          ? "Manage queue (" + queued + " waiting)"
          : run
            ? "Manage run"
            : "Manage next run";
      for (const ac of [true, false])
        option(
          ac ? "ac" : "any",
          prefix +
            " · " +
            (ac
              ? run && !s.ac
                ? "Pause until plugged in"
                : "Plugged in only"
              : "Any power"),
          () => send("watch", { thread: id, ac }),
        );
    }
    const processes = remote ? [] : processesOf(owner(key));
    if (processes.length)
      option("processes", "Processes · " + processes.length, null, {
        children: processes.flatMap((p) => [
          {
            id: "job-queue:process:" + p.id,
            label: jobName(p) + " · " + jobStatus(p),
            disabled: true,
          },
          ...(terminal(p) || p.phase === "failed"
            ? []
            : [
                {
                  id: "job-queue:process-cancel:" + p.id,
                  label: (trackingOnly(p) ? "Stop tracking " : "Cancel ") + jobName(p),
                  action: () => send("cancel", { id: p.id }),
                },
              ]),
        ]),
      });
    option("show", "Open job queue", () => show(job ? 1 : 0), {
      separatorBefore: true,
    });
    return choices;
  }
  const nativeMenu = window.__t3plusShowContextMenu;
  const menuItems = (choices) =>
    choices.map(({ action, children, ...item }) =>
      children ? { ...item, children: menuItems(children) } : item,
    );
  const flatten = (choices) =>
    choices.flatMap((c) => [c, ...flatten(c.children || [])]);
  function pick(choices, result) {
    if (hidden()) return;
    flatten(choices)
      .find((c) => c.id === result && !c.disabled)
      ?.action?.();
  }
  async function showOptions(b, key) {
    if (!s || !key || hidden()) return;
    if (!nativeMenu) return show();
    const choices = options(key);
    const rect = b.getBoundingClientRect();
    try {
      const result = await nativeMenu(
        menuItems(choices),
        { x: Math.round(rect.left), y: Math.round(rect.bottom) },
        "mouse",
      );
      pick(choices, result);
    } catch {
      if (!hidden()) show();
    }
  }
  function remember(event) {
    const row = event.target.closest?.("[data-thread-item]");
    context = row ? { key: row.dataset.threadItem, at: Date.now() } : null;
  }
  window.addEventListener("contextmenu", remember, true);
  const queueMenu = async (items, ...args) => {
    const target = context;
    context = null;
    if (
      hidden() || !s ||
      !target ||
      Date.now() - target.at > 1500 ||
      !Array.isArray(items) ||
      !items.some((i) => i?.id === "rename") ||
      !items.some((i) => i?.id === "organize" || i?.id === "snooze")
    )
      return nativeMenu(items, ...args);
    const choices = options(target.key);
    const input = [...items];
    const at = input.findIndex(
      (i) => i?.id === "copy" || i?.id === "archive" || i?.destructive,
    );
    input.splice(at < 0 ? input.length : at, 0, {
      id: "job-queue:menu",
      label: managed(target.key)
        ? "Job queue · " + powerLabel(managed(target.key))
        : "Job queue",
      children: menuItems(choices),
    });
    const picked = await nativeMenu(input, ...args);
    if (typeof picked === "string" && picked.startsWith("job-queue:")) {
      pick(choices, picked);
      return null;
    }
    return picked;
  };
  if (nativeMenu) window.__t3plusShowContextMenu = queueMenu;
  const trigger = button(
    null,
    "",
    () => show(),
    "flex w-full items-center gap-2 rounded-md text-sm font-medium text-sidebar-muted-foreground hover:bg-sidebar-row-hover hover:text-sidebar-foreground",
  );
  own(trigger).id = "t3-job-queue-button";
  trigger.setAttribute("aria-haspopup", "dialog");
  trigger.ariaLabel = "Job queue";
  trigger.innerHTML =
    icon() + '<span>Job queue</span><span style="margin-left:auto"></span>';
  trigger.style.cssText =
    "height:32px;padding:0 8px;cursor:pointer;-webkit-app-region:no-drag";
  const style = node(
    document.head,
    "style",
    `#t3-job-queue-detail{display:flex;width:100%;min-width:0;justify-content:flex-start;overflow:hidden}
    #t3-job-queue-detail>svg{flex:none;width:14px;height:14px}
    #t3-job-queue-button>svg{flex:none}
    #t3-job-queue-detail>span:first-of-type{margin-left:2px}
    #t3-job-queue-detail>span:first-of-type,#t3-job-queue-button>span:first-of-type{min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
    #t3-job-queue-detail>span+span,#t3-job-queue-button>span+span{margin-left:auto;flex:none}
    #t3-job-queue-button{min-width:0;overflow:hidden}
    [data-t3plus-bot-top]:has(> .t3q-mark[data-managed=true]),
    [data-sidebar-row]:is(:hover,:focus-within) [data-t3plus-bot-top]:has(> .t3q-mark){grid-template-columns:minmax(0,1fr) auto auto}
    [data-t3plus-bot-top]>.t3q-mark[data-t3plus-queue]{grid-area:1/2}
    [data-t3plus-bot-top]:has(> .t3q-mark[data-managed=true])>[data-t3plus-bot-status],
    [data-sidebar-row]:is(:hover,:focus-within) [data-t3plus-bot-top]:has(> .t3q-mark)>[data-t3plus-bot-status]{grid-area:1/3}
    [data-t3plus-bot-top]:has(> .t3q-mark)>[data-t3plus-bot-title]{grid-column-end:-1!important}
    #t3-job-queue-button>span:empty{display:none}
    .t3q-mark{display:inline-flex;align-items:center;justify-content:center;border-radius:4px;cursor:pointer;color:var(--muted-foreground);height:16px;width:18px;flex:none}.t3q-mark[data-managed=true]{color:var(--primary)}.t3q-mark:hover{background:var(--sidebar-row-hover)}[data-sidebar-row]:not(:hover):not(:focus-within) .t3q-mark[data-managed=false]{display:none}`,
  );
  const detail = button(null, "", () => showOptions(detail, route()));
  own(detail).id = "t3-job-queue-detail";
  let suppressed = false;
  function unmount() {
    document.querySelectorAll(".t3q-mark").forEach((b) => b.remove());
    detail.remove();
    trigger.remove();
    if (dialog.open) dialog.close();
  }
  function mount() {
    frame = null;
    if (hidden()) {
      if (!suppressed) unmount();
      suppressed = true;
      return;
    }
    if (suppressed) {
      suppressed = false;
      send("snapshot");
    }
    if (!trigger.isConnected) {
      const group =
        document
          .querySelector('button[aria-label="Projects"]')
          ?.closest('[data-sidebar="group"]') ||
        document.querySelector('[data-sidebar="group"]');
      if (group) group.append(trigger);
    }
    if (!s) return;
    const workspace = document.querySelector('[data-thread-details-unit] section[aria-label="Workspace"]');
    const block = workspace?.querySelector('[data-thread-details-block-id="scripts"]');
    const anchor = block?.querySelector('button[aria-label="Add project script"]') ||
      workspace?.querySelector('[data-thread-details-block-id="openIn"] [data-toolbar-control]') ||
      document.querySelector('[data-thread-details-unit] button[aria-label="Add project script"]') ||
      document.querySelector('[data-thread-details-unit] button[aria-label="Open in Finder"]');
    const unit = block?.parentElement || anchor?.closest("[data-thread-details-block-id]")?.parentElement ||
      workspace?.lastElementChild || anchor?.closest("[data-thread-details-unit]");
    const key = route();
    if (unit && key.includes(":")) {
      const job = managed(key);
      const caption = job
        ? powerLabel(job)
        : split(key)[0] === s.env
          ? ""
          : "Remote";
      const info = describe(key);
      const text = info.viaParent
        ? "Parent job queue"
        : job
          ? "Job queue · " + info.status
          : info.queued
            ? "Job queue · " + info.queued + " waiting"
            : "Job queue";
      if (anchor && detail.className !== anchor.className) detail.className = anchor.className;
      if (detail.dataset.label !== text + caption) {
        detail.innerHTML = icon(14);
        node(detail, "span", text, "truncate");
        if (caption) node(detail, "span", caption, "ml-auto text-xs text-muted-foreground");
        detail.title = detail.ariaLabel = (text + " " + caption).trim();
        detail.dataset.label = text + caption;
      }
      if (detail.parentElement !== unit) unit.append(detail);
    } else detail.remove();
    const rows = entries();
    for (const row of rows) {
      const key = row.closest("[data-thread-item]").dataset.threadItem;
      const line = row.querySelector("[data-t3plus-bot-top]") || row.firstElementChild;
      if (!line || !key) continue;
      const job = managed(key);
      let mark = row.querySelector(".t3q-mark");
      if (!mark) {
        mark = button(
          null,
          "",
          (e) => {
            e.stopPropagation();
            showOptions(e.currentTarget, e.currentTarget.dataset.key);
          },
          "t3q-mark",
        );
        mark.innerHTML = icon(14);
        own(mark);
        mark.setAttribute("aria-haspopup", "menu");
        mark.setAttribute("data-thread-selection-safe", "true");
        mark.onpointerdown = (e) => e.stopPropagation();
        mark.onkeydown = (e) => e.stopPropagation();
        mark.onmousedown = (e) => e.stopPropagation();
      }
      if (mark.parentNode !== line) {
        const status = line.querySelector(":scope > [data-t3plus-bot-status], :scope > .ml-auto");
        line.insertBefore(mark, status);
      }
      const processes = processesOf(key).length;
      const status = job ? describe(key).status : "";
      const signature = JSON.stringify([
        key,
        status,
        job?.ac,
        job?.reason,
        processes,
      ]);
      if (mark.dataset.signature === signature) continue;
      mark.dataset.signature = signature;
      mark.dataset.key = key;
      mark.dataset.managed = String(!!job || processes > 0);
      mark.title = mark.ariaLabel =
        (job
          ? "Job queue · " +
            status +
            " · " +
            powerLabel(job) +
            (job.reason ? " · " + job.reason : "")
          : "Job queue options") +
        (processes ? " · " + processes + " processes" : "");
    }
    if (dialog.open) {
      const signature = rows
        .map(
          (r) =>
            r.dataset.sidebarRow +
            r.firstElementChild?.firstElementChild?.textContent,
        )
        .join("|");
      if (signature !== sidebarSignature) {
        sidebarSignature = signature;
        draw();
      }
    }
    observer.takeRecords();
  }
  function schedule() {
    if (!disposed && !frame) frame = requestAnimationFrame(mount);
  }
  const surfaces = "[data-sidebar], [data-thread-details-unit], [data-thread-item]";
  function affectsQueue(change) {
    if (change.type === "attributes") return true;
    // Keep streamed tokens, typing and our own counter out of the sidebar scan.
    if (change.target.closest?.(".messages-timeline-scroll, [data-testid=composer-editor], [data-t3plus-owned]")) return false;
    if (change.target.closest?.(surfaces)) return true;
    return [...change.addedNodes].some((n) => n.nodeType === 1 && (n.matches(surfaces) || n.querySelector(surfaces)));
  }
  const observer = new MutationObserver((changes) => {
    if (!frame && !suppressed && changes.some(affectsQueue)) schedule();
  });
  observer.observe(document.body, {
    subtree: true,
    childList: true,
    attributes: true,
    attributeFilter: ["data-thread-item", "data-sidebar-row", "data-t3plus-bot-top"],
  });
  const privacyObserver = new MutationObserver(() => {
    if (hidden()) {
      if (!suppressed) unmount();
      suppressed = true;
    } else if (suppressed) schedule();
  });
  privacyObserver.observe(document.documentElement, { attributeFilter: ["data-t3plus-fast", "data-t3plus-demo"] });
  window.addEventListener("hashchange", schedule);
  window.__t3QueueDispose = () => {
    disposed = true;
    observer.disconnect();
    privacyObserver.disconnect();
    clearTimeout(submitTimer);
    cancelAnimationFrame(frame);
    window.removeEventListener("hashchange", schedule);
    window.removeEventListener("contextmenu", remember, true);
    if (window.__t3plusShowContextMenu === queueMenu) window.__t3plusShowContextMenu = nativeMenu;
    if (window.__t3plusReceive === receiveQueue) window.__t3plusReceive = receive;
    unmount();
    style.remove();
    host.remove();
    delete window.__t3QueueDispose;
  };
  function threads() {
    const all = new Map();
    for (const row of entries()) {
      const key = row.closest("[data-thread-item]").dataset.threadItem;
      if (!key) continue;
      const label = row.getAttribute("aria-label");
      const title = row.querySelector("[data-t3plus-bot-title]")?.textContent ||
        [...row.querySelectorAll("span[dir]")].map((c) => c.textContent).find((text) => text && (label === text || label?.startsWith(text + ", "))) ||
        row.querySelector(".sr-only")?.textContent || row.firstElementChild?.firstElementChild?.textContent;
      if (title) all.set(key, { key, title });
    }
    for (const t of [...(s.threads || []), ...(s.children || []), ...s.live]) {
      const key = localKey(t.thread);
      all.set(key, { ...all.get(key), ...t, key });
    }
    const running = new Set(
      [...all.keys()].filter((key) => describe(key).run),
    );
    return [...all.values()].sort(
      (a, b) => running.has(b.key) - running.has(a.key),
    );
  }
  function show(i = tab) {
    if (hidden()) return;
    tab = i;
    if (!dialog.open) dialog.showModal();
    send("snapshot");
    if (s) renderDialog();
    if (!el("compose").hidden) el("prompt").focus();
    else if (el("policy").hidden) el("filter").focus();
  }
  function fields(parent, values, change, { self, hostLocked } = {}) {
    const grid = node(parent, "div", "", "fields");
    const labeled = (text, input, style = "") => {
      const label = node(grid, "label", "", style);
      node(label, "span", text);
      label.append(input);
      return input;
    };
    const choiceField = (text, items, value, key) => {
      const field = node(grid, "div", "", "choice-field");
      node(field, "span", text);
      const group = node(field, "div", "", "choices");
      group.setAttribute("role", "group");
      group.setAttribute("aria-label", text);
      group.dataset.option = key;
      choices(group, items, value, (id) => change({ [key]: id }));
      return group;
    };
    const number = (text, value, min, max, key, scale = 1) => {
      const input = document.createElement("input");
      input.type = "number";
      input.min = min;
      if (max != null) input.max = max;
      input.value = value ?? "";
      input.dataset.option = key;
      input.onchange = () =>
        change({
          [key]:
            input.value === ""
              ? null
              : Math.min(max ?? Infinity, Math.max(min, +input.value)) * scale,
        });
      return labeled(text, input);
    };
    const check = (text, value, key) => {
      const input = document.createElement("input");
      input.type = "checkbox";
      input.checked = !!value;
      input.dataset.option = key;
      input.onchange = () => change({ [key]: input.checked });
      return labeled(text, input, "check");
    };
    const host = choiceField("Host", hosts(), differentPeer(values) ? "" : values.host ?? "local", "host");
    if (hostLocked) {
      for (const b of host.children) b.disabled = true;
      host.title = "Dispatched jobs stay on their host";
    }
    choiceField(
      "Workload",
      WORKLOADS.map((w) => [w, capitalize(w)]),
      values.workload || "auto",
      "workload",
    );
    number("Priority", values.priority ?? 5, 0, 10, "priority");
    number(
      "Estimate (min)",
      values.estimateMs ? Math.round(values.estimateMs / 60000) : "",
      1,
      null,
      "estimateMs",
      60000,
    );
    const deadline = document.createElement("input");
    deadline.type = "datetime-local";
    deadline.value = localInput(values.deadline);
    deadline.dataset.option = "deadline";
    deadline.onchange = () =>
      change({
        deadline: deadline.value ? new Date(deadline.value).getTime() : null,
      });
    labeled("Deadline", deadline);
    check("Exclusive", values.exclusive, "exclusive");
    if (!isThreadJob(values) && values.sync && values.checkpoint && !values.transferred)
      check("Allow migration", values.migration, "migration");
    if (self && values.phase !== "ready") return;
    const chosen = new Set(values.dependsOn || []);
    const candidates = s.jobs.filter(
      (j) =>
        j.id !== self && (!terminal(j) || chosen.has(j.id)) && !(j.dependsOn || []).includes(self),
    );
    const deps = node(parent, "fieldset", "", "deps");
    node(deps, "legend", "Depends on");
    if (!candidates.length) node(deps, "small", "No other open jobs");
    for (const j of candidates) {
      const label = node(deps, "label", "", "check");
      const input = document.createElement("input");
      input.type = "checkbox";
      input.value = j.id;
      input.checked = chosen.has(j.id);
      input.onchange = () => {
        input.checked ? chosen.add(j.id) : chosen.delete(j.id);
        change({ dependsOn: [...chosen] });
      };
      label.append(input);
      node(label, "span", jobName(j) + " · " + jobStatus(j));
    }
  }
  function details(parent, j) {
    const box = node(parent, "div", "", "details");
    const facts = node(box, "dl", "", "facts");
    const fact = (name, value, style = "") => {
      if (value === undefined || value === null || value === "") return;
      node(facts, "dt", name);
      node(facts, "dd", String(value), style);
    };
    const ownerThread =
      j.owner && s.threads?.find((t) => t.thread === j.owner)?.title;
    fact("Status", jobStatus(j));
    fact("Why", j.reason);
    fact("Kind", kindLabel(j) || "Thread");
    fact(
      "Host",
      [
        hostName(j.host || "auto", j),
        j.assignedHost && "on " + hostName(j.assignedHost, j),
      ]
        .filter(Boolean)
        .join(" "),
    );
    fact(
      "Workload",
      capitalize(j.workload || "auto") + (j.exclusive ? " · exclusive" : ""),
    );
    fact("Priority", j.priority);
    fact(
      "Estimate",
      j.estimateMs
        ? duration(j.estimateMs) + " (set)"
        : j.predictedMs
          ? duration(j.predictedMs) + " (predicted)"
          : "",
    );
    fact("Progress", j.progress != null ? Math.round(j.progress) + "%" : "");
    fact("ETA", clock(j.eta));
    fact("Deadline", clock(j.deadline));
    fact(
      "Depends on",
      (j.dependsOn || [])
        .map((id) => {
          const d = jobById(id);
          return d ? jobName(d) + " (" + jobStatus(d) + ")" : id + " (missing)";
        })
        .join(", "),
    );
    fact("Activity", activityText(j.activity));
    for (const c of j.activity?.childActivity || [])
      fact(
        "Child " + (c.thread || "").slice(0, 8),
        c.kind + " · " + c.liveProcesses + " commands",
      );
    if (j.process) {
      fact("PID", j.process.pid);
      fact("CPU", j.process.cpu != null ? Math.round(j.process.cpu) + "%" : "");
      fact(
        "Memory",
        j.process.rssMB != null ? Math.round(j.process.rssMB) + " MB" : "",
      );
      fact("Exit code", j.process.exitCode);
      fact("Stalled", j.process.stalled ? "Yes" : "");
      fact("Log", j.process.log, "path");
    }
    for (const [name, value] of Object.entries(j.metrics || {})) {
      if (name === "kinds") {
        for (const [kind, ms] of Object.entries(value))
          fact(
            kind === "model" ? "Model wait (inferred)" : capitalize(kind),
            duration(ms),
          );
        continue;
      }
      if (name === "cpu") {
        if (value.samples) fact("Peak CPU", Math.round(value.peak) + "%");
        continue;
      }
      if (
        [
          "failedByRun",
          "lastAt",
          "lastPhase",
          "lastKind",
          "lastChildren",
          "samples",
        ].includes(name)
      )
        continue;
      if (name.endsWith("At")) {
        if (value)
          fact(capitalize(name.replace(/([A-Z])/g, " $1")), clock(value));
        continue;
      }
      if (name.endsWith("Ms")) {
        if (value != null) fact(capitalize(name.slice(0, -2)), duration(value));
        continue;
      }
      fact(
        capitalize(name.replace(/([a-z])([A-Z])/g, "$1 $2").replace(/_/g, " ")),
        typeof value === "object" ? JSON.stringify(value) : value,
      );
    }
    fact("Outputs", (j.outputs || []).join("\n"), "path");
    fact("Checkpoint", j.checkpoint, "path");
    fact("Delivery", j.delivery);
    fact(
      "Migration",
      j.transferred
        ? "Transferred from this Mac"
        : j.migration
          ? "Allowed"
          : isThreadJob(j)
            ? "Live threads stay on their host"
            : "",
    );
    fact("Agent resumed", clock(j.agentResumedAt));
    fact("Agent finished", clock(j.agentFinishedAt));
    fact("Compute slots", j.slotsUsed);
    fact("Estimate source", j.estimateSource);
    fact("Owner", ownerThread || j.owner);
    fact("Job ID", j.id, "path");
    if (terminal(j) || j.registered) return;
    // While a field has focus, draw() defers replacing its card. The
    // clicked host is the one on that card, even after another window pairs.
    const remoteEnv = s.remote?.env;
    fields(box, j, (options) => send("configure", { id: j.id, options, remoteEnv }), {
      self: j.id,
      hostLocked: !!j.assignedHost || !!j.run || j.phase !== "ready",
    });
  }
  function place(list, wanted) {
    const keep = new Set(wanted);
    for (const child of [...list.children])
      if (!keep.has(child)) child.remove();
    wanted.forEach((card, i) => {
      if (list.children[i] !== card)
        list.insertBefore(card, list.children[i] || null);
    });
  }
  const tabNames = ["Threads", "Managed", "Finished"];
  const tabButtons = tabNames.map((_, i) =>
    button(el("tabs"), "", () => {
      tab = i;
      el("filter").value = "";
      el("list").scrollTop = 0;
      draw();
    }),
  );
  function draw() {
    if (!s || !dialog.open || !el("compose").hidden || !el("policy").hidden) return;
    const list = el("list");
    const focused = root.activeElement;
    if (focused && list.contains(focused) && focused.closest(".details")) {
      stale = true;
      return;
    }
    stale = false;
    const queue = s.jobs.filter((j) => !terminal(j));
    const lists = [
      threads(),
      queue,
      s.jobs.filter((j) => terminal(j)).reverse(),
    ];
    tabButtons.forEach((b, i) => {
      b.textContent = tabNames[i] + "  " + lists[i].length;
      b.className = tab === i ? "selected" : "";
      b.setAttribute("aria-pressed", String(tab === i));
    });
    const query = el("filter").value.toLowerCase().trim();
    const wanted = new Map();
    for (const item of lists[tab]) {
      const listed = tab > 0;
      const key = listed
        ? item.thread
          ? threadKey(item)
          : item.owner
            ? localKey(item.owner)
            : ""
        : item.key || localKey(item.thread);
      const info = key && (!listed || isThreadJob(item)) ? describe(key) : null;
      const job = listed ? item : info.job;
      const project = index.projects.get(item.project);
      const processes = !listed && key ? processesOf(owner(key)).length : 0;
      const meta = [
        job && kindLabel(job),
        info?.viaParent
          ? "Subagent · managed via parent"
          : item.subagent || (key && childFor(key))
            ? "Subagent"
            : null,
        info?.queued ? info.queued + " queued" : null,
        processes
          ? processes + (processes === 1 ? " process" : " processes")
          : null,
        project?.title,
        item.machine ||
          (job?.assignedHost
            ? hostName(job.assignedHost, job)
            : info?.remote
              ? "Remote"
              : "This Mac"),
        job && isThreadJob(job) && powerLabel(job),
        job?.priority != null && job.priority !== 5 ? "P" + job.priority : null,
        job?.deadline ? "Due " + clock(job.deadline) : null,
      ]
        .filter(Boolean)
        .join(" · ");
      if (![item.title, item.id, meta].join(" ").toLowerCase().includes(query))
        continue;
      const cardId = tab + ":" + (listed ? item.id : key);
      const open = !!job && listed && expanded.has(job.id);
      const status = listed ? jobStatus(item, info?.queued || 0) : info.status;
      // A live job's resource counters can change on every sample. Only its
      // expanded detail view uses those counters. Keep the card and focus.
      const signature = JSON.stringify([
        key, meta, status, item.title, !!info?.run, info?.blocked, info?.viaParent,
        job?.id, job?.phase, job?.registered, job?.reason, job?.progress, job?.eta, !!job?.run,
        open && [job, s.remote?.name, s.remote?.env, s.jobs.map((j) => [j.id, jobName(j), jobStatus(j)])],
      ]);
      const existing = cards.get(cardId);
      if (existing?.signature === signature) {
        wanted.set(cardId, existing);
        continue;
      }
      const card = node(null, "div", "", "card");
      wanted.set(cardId, { signature, card });
      card.dataset.key = key;
      if (job) card.dataset.job = job.id;
      if (job && tab !== 2)
        node(card, "span", "", "managed").innerHTML = icon();
      const body = node(card, "div", "", "meta");
      const title = listed ? jobName(item) : item.title;
      if (
        key &&
        (!tab || job.run || job.phase === "armed" || !isThreadJob(job))
      )
        button(body, title, () => openThread(key), "title");
      else node(body, "span", title, "title");
      node(body, "small", meta);
      if (job?.reason && tab !== 2) node(body, "small", job.reason, "reason");
      if (job?.progress != null && !terminal(job)) {
        const bar = node(body, "progress", "");
        bar.setAttribute("aria-label", title || "Job progress");
        bar.max = 100;
        bar.value = job.progress;
        bar.title =
          Math.round(job.progress) +
          "%" +
          (job.eta ? " · ETA " + clock(job.eta) : "");
      }
      node(
        card,
        "span",
        status,
        "status" +
          (info?.run || item.phase === "running" ? " busy" : "") +
          (["failed"].includes(item.phase) || status.startsWith("Blocked")
            ? " bad"
            : ""),
      );
      const actions = node(card, "div", "", "actions");
      if (tab === 2) {
        if (job.phase === "cancelled" && !trackingOnly(job))
          button(actions, "Retry", () => send("retry", { id: job.id }));
        button(actions, "Remove", () => send("remove", { id: job.id }));
      } else if (info?.viaParent)
        button(actions, "Parent options", (e) =>
          showOptions(e.currentTarget, key),
        );
      else if (job) {
        if (job.phase === "ready")
          button(actions, "Move first", () => send("first", { id: job.id }));
        if (!job.registered && (job.phase === "failed" || (isThreadJob(job) && job.phase === "review")))
          button(actions, "Retry", () => send("retry", { id: job.id }));
        if (isThreadJob(job)) {
          button(actions, powerLabel(job), () =>
            send("toggle", { id: job.id }),
          ).title = "Switch power policy";
          if (!["sending", "stopping"].includes(job.phase))
            button(
              actions,
              job.phase === "running" ? "Unmanage" : "Remove",
              () => send("remove", { id: job.id }),
            );
        } else if (job.phase === "failed")
          button(actions, "Remove", () => send("remove", { id: job.id }));
        else button(actions, trackingOnly(job) ? "Stop tracking" : "Cancel", () => send("cancel", { id: job.id }));
      } else if (info.remote) button(actions, "Open", () => openThread(key));
      else if (info.blocked) node(actions, "small", info.blocked);
      else
        button(
          actions,
          info.queued ? "Manage queue" : info.run ? "Manage run" : "Next run",
          (e) => showOptions(e.currentTarget, key),
        );
      if (job && listed) {
        button(
          actions,
          open ? "Hide" : "Details",
          () => {
            open ? expanded.delete(job.id) : expanded.add(job.id);
            draw();
          },
          "plain",
        ).ariaExpanded = String(open);
        if (open) {
          if (isThreadJob(job) && !terminal(job) && job.phase !== "failed")
            button(actions, "Cancel", () => send("cancel", { id: job.id }));
          details(card, job);
        }
      }
    }
    cards.clear();
    for (const [id, entry] of wanted) cards.set(id, entry);
    if (wanted.size) place(list, [...wanted.values()].map((entry) => entry.card));
    else {
      list.replaceChildren();
      node(
        list,
        "div",
        query
          ? "No matching threads."
          : [
              "No open threads.",
              "Choose a thread or add a new job.",
              "No finished jobs yet.",
            ][tab],
        "empty",
      );
    }
  }
  function valid() {
    const project = index?.projects.get(el("project").dataset.value);
    el("submit").disabled = Boolean(awaiting) || !draft.host || !el("prompt").value.trim() ||
      !project || (!project.model && draft.host === "local") || (draft.host === "remote" && !s.remote);
  }
  function model() {
    const p = index.projects.get(el("project").dataset.value);
    el("model").textContent = p
      ? p.title + " · " + (p.model?.model || "Set a default model in T3") + " · Approval required"
      : "Choose a project";
    valid();
  }
  function filterProjects() {
    const query = el("projectSearch").value.trim().toLowerCase();
    let count = 0;
    for (const button of el("project").children) {
      button.hidden = !button.textContent.toLowerCase().includes(query);
      if (!button.hidden) count += 1;
    }
    el("projectEmpty").hidden = count > 0;
  }
  function composeOptions(force) {
    const box = el("composeFields");
    const signature = JSON.stringify([
      s.remote?.host, s.remote?.env,
      s.jobs.filter((j) => !terminal(j)).map((j) => [j.id, j.title, j.phase]),
    ]);
    if (
      !force &&
      (signature === composeSignature || box.contains(root.activeElement))
    )
      return;
    composeSignature = signature;
    box.replaceChildren();
    fields(box, draft, (options) => {
      if (options.host) el("submitError").textContent = "";
      Object.assign(draft, options);
      valid();
    });
  }
  const settingInputs = [
    "slots",
    "browsers",
    "cpuLimit",
    "batteryFloor",
  ];
  function resourcesText() {
    const r = s.resources;
    const m = s.remote;
    return [
      r?.cpu != null ? "CPU " + Math.round(r.cpu) + "%" : null,
      r?.cores ? r.cores + " cores" : null,
      r?.memory ? "Memory " + r.memory : null,
      r?.freeMB != null ? Math.round(r.freeMB / 1024) + " GB free" : null,
      r?.thermal ? "Thermal " + r.thermal : null,
      r?.battery != null ? "Battery " + Math.round(r.battery) + "%" : null,
      r?.gpu ? "GPU active" : null,
      m
        ? m.name + " " +
          (m.online
            ? "online" +
              (m.cpu != null ? " · CPU " + Math.round(m.cpu) + "%" : "") +
              (m.ac === false ? " · on battery" : "")
            : "offline") +
          (m.online && m.reason ? " (" + m.reason + ")" : "")
        : null,
    ]
      .filter(Boolean)
      .join(" · ");
  }
  function analyticsText() {
    const a = s.analytics;
    if (!a) return "";
    const hours = (h) => (Math.round((h || 0) * 10) / 10).toString() + "h";
    return [
      " · " + hours(a.agentHours) + " agent time",
      a.elapsedHours ? " in " + hours(a.elapsedHours) : "",
      a.estimatedSavedHours
        ? " · ~" + hours(a.estimatedSavedHours) + " saved"
        : "",
    ].join("");
  }
  function render(data) {
    if (data?.requestId) {
      if (data.requestId !== awaiting) return;
      finishSubmit(data.accepted, data.warning);
      return;
    }
    if (!data || hidden()) return;
    const warning = data.warning || "";
    if (el("warning").textContent !== warning) el("warning").textContent = warning;
    if (!data.jobs) {
      if (warning && !dialog.open) trigger.title = warning;
      return;
    }
    const firstSnapshot = !s;
    s = data;
    index = buildIndex();
    dirty = true;
    const pending = s.jobs.filter((j) => !terminal(j) && j.phase !== "failed");
    const count = pending.length ? String(pending.length) : "";
    if (trigger.lastElementChild.textContent !== count) trigger.lastElementChild.textContent = count;
    trigger.title = s.paused
      ? "Starts paused"
      : s.ac
        ? "Plugged in"
        : "On battery";
    // Telemetry updates frequently. Only queue state that changes a row label
    // or its controls needs to walk the sidebar again.
    const marks = JSON.stringify([
      s.ac, s.paused, s.env, s.remote?.env,
      s.jobs.filter((j) => !terminal(j)).map((j) =>
        [j.id, j.thread, j.owner, j.assignedHost, j.phase, j.ac, j.status, j.reason, j.note, j.dependsOn]),
      s.live.map((r) => [r.thread, r.status, r.asking]),
      (s.children || []).map((c) => [c.thread, c.parent, c.origin]),
    ]);
    if (firstSnapshot) {
      cancelAnimationFrame(frame);
      mount();
    } else if (marks !== marksSignature) schedule();
    marksSignature = marks;
    if (dialog.open) renderDialog();
  }
  function renderDialog() {
    if (dirty) renderSummary();
    dirty = false;
    draw();
  }
  function renderSummary() {
    const key = JSON.stringify(s.projects);
    if (key !== lastProjects) {
      const pick = el("project");
      const project = index.projects.get(pick.dataset.value);
      choices(pick, s.projects.map((p) => [p.id, p.title]), project?.id ?? "", model);
      el("projectSearch").hidden = s.projects.length < 8;
      if (el("projectSearch").hidden) el("projectSearch").value = "";
      filterProjects();
      lastProjects = key;
      model();
    }
    for (const id of ["pause", "limit", "new", "policyToggle"]) el(id).disabled = false;
    el("power").textContent =
      (s.ac ? "Plugged in" : "On battery") +
      (s.settings?.profile ? " · " + s.settings.profile : "");
    el("pause").textContent = s.paused ? "Resume starts" : "Pause starts";
    if (root.activeElement !== el("limit")) el("limit").value = s.limit;
    el("resources").title = el("resources").textContent = resourcesText();
    const peer = s.remote?.host ?? "";
    if (lastPeer !== peer || lastPeerEnv !== s.remote?.env) {
      lastPeer = peer;
      el("remote").value = peer;
      if (draft.host === "remote" && lastPeerEnv !== s.remote?.env) {
        draft.host = "";
        el("submitError").textContent = "The paired Mac changed. Choose a host again.";
      }
      if (!el("compose").hidden) composeOptions(true);
      lastPeerEnv = s.remote?.env;
      valid();
    }
    pairingControls();
    if (s.settings) {
      choose(el("profile"), s.settings.profile);
      for (const id of settingInputs)
        if (s.settings[id] != null && root.activeElement !== el(id)) el(id).value = s.settings[id];
      el("adaptive").checked = !!s.settings.adaptive;
    }
    const a = s.analytics;
    el("totals").textContent = a
      ? [
          (a.measured || 0) +
            " measured · " +
            (a.estimated || 0) +
            " estimated · " +
            (a.unknown || 0) +
            " unknown",
          a.queueDelayMinutes != null
            ? "Mean queue " + a.queueDelayMinutes + " min"
            : "",
          ...Object.entries(a.kindHours || {}).map(
            ([k, v]) =>
              (k === "model" ? "Model (inferred)" : capitalize(k)) +
              " " +
              v +
              "h",
          ),
          (a.retries || 0) +
            " retries · " +
            (a.failedTools || 0) +
            " failed tools · " +
            (a.interruptions || 0) +
            " interruptions",
          (a.peakCpu || 0) + "% peak CPU · " + (a.peakMemMB || 0) + " MB peak",
        ]
          .filter(Boolean)
          .join(" · ")
      : "";
    const failed = s.jobs.filter((j) => j.phase === "failed").length;
    el("connection").textContent = !s.connected
      ? "Waiting for T3"
      : s.jobs.filter((j) => j.phase === "running").length +
        " running · " +
        s.projects.length +
        " projects" +
        (failed ? " · " + failed + " failed" : "") +
        (s.paused ? " · Paused" : "") +
        analyticsText();
    if (!el("compose").hidden) composeOptions();
  }
  choices(el("profile"), PROFILES.map((mode) => [mode, mode]), "", (profile) => send("settings", { settings: { profile } }));
  for (const id of settingInputs) {
    el(id).onchange = () => {
      const input = el(id);
      if (!input.value || !input.validity.valid) input.value = s.settings[id];
      else send("settings", { settings: { [id]: +input.value } });
    };
  }
  el("adaptive").onchange = () => send("settings", { settings: { adaptive: el("adaptive").checked } });
  function pairingControls() {
    const host = el("remote").value.trim();
    el("pair").disabled = !/^\w[\w.@:%-]*$/.test(host) || host === lastPeer;
    el("unpair").hidden = !lastPeer;
    const status = lastPeer ? "Paired with " + lastPeer : "";
    if (el("paired").textContent !== status) el("paired").textContent = status;
  }
  // Typing, pasting or tabbing away never opens an SSH connection.
  el("remote").oninput = pairingControls;
  el("pair").onclick = () => send("remote", { host: el("remote").value.trim() });
  el("unpair").onclick = () => send("remote", { host: "" });
  function expand(section) {
    el("heading").textContent = section === "compose" ? "New job" : section === "policy" ? "Scheduling policy" : "Job queue";
    el("policy").hidden = section !== "policy";
    el("compose").hidden = section !== "compose";
    el("policyToggle").ariaExpanded = String(!el("policy").hidden);
    el("policyToggle").textContent = el("policy").hidden ? "Policy" : "Done";
    el("policyToggle").hidden = section === "compose";
    el("new").hidden = section === "policy";
    el("new").ariaExpanded = String(!el("compose").hidden);
    el("new").textContent = el("compose").hidden ? "+ New job" : "Back";
    dialog.scrollTop = 0;
    if (!section) draw();
  }
  el("policyToggle").onclick = () => expand(el("policy").hidden ? "policy" : null);
  el("list").addEventListener("focusout", () =>
    setTimeout(() => stale && draw()),
  );
  el("filter").oninput = draw;
  el("close").onclick = () => dialog.close();
  el("new").onclick = () => {
    expand(el("compose").hidden ? "compose" : null);
    if (!el("compose").hidden) {
      if (s) composeOptions(true);
      const search = el("projectSearch");
      (search.hidden ? el("project").firstElementChild : search)?.focus();
    }
  };
  el("projectSearch").oninput = filterProjects;
  el("prompt").oninput = valid;
  el("pause").onclick = () => send("pause");
  el("limit").onchange = () => {
    if (el("limit").value && el("limit").validity.valid) send("limit", { value: +el("limit").value });
    else el("limit").value = s.limit;
  };
  el("submit").onclick = () => {
    if (awaiting || hidden()) return;
    const command = {
      text: el("prompt").value,
      project: el("project").dataset.value,
      ac: el("ac").checked,
      remoteEnv: draft.host === "remote" ? s.remote?.env : undefined,
      options: { ...draft },
    };
    // A dropped acknowledgement can happen after the scheduler persisted the
    // job. Resend the same request ID on a retry of that exact draft.
    const signature = JSON.stringify(command);
    awaiting = retry?.signature === signature ? retry.requestId : crypto.randomUUID();
    retry = { signature, requestId: awaiting };
    el("compose").inert = true;
    el("submit").textContent = "Adding…";
    el("submitError").textContent = "";
    valid();
    submitTimer = setTimeout(() => finishSubmit(false, "No confirmation. Check Managed before trying again."), 15000);
    send("new", { requestId: awaiting, ...command });
  };
  function finishSubmit(accepted, warning) {
    clearTimeout(submitTimer);
    awaiting = null;
    el("compose").inert = false;
    el("submit").textContent = "Add to queue";
    if (!accepted) {
      el("submitError").textContent = warning || "Could not add this job.";
      valid();
      return;
    }
    retry = null;
    draft = { host: "local" };
    el("prompt").value = "";
    el("composeOptions").open = false;
    el("filter").value = "";
    tab = 1;
    expand(null);
    valid();
  }
  dialog.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      e.preventDefault();
      dialog.close();
    }
    e.stopPropagation();
  });
  dialog.onclick = (e) => {
    if (e.target !== dialog) return;
    const rect = dialog.getBoundingClientRect();
    if (
      e.clientX < rect.left ||
      e.clientX > rect.right ||
      e.clientY < rect.top ||
      e.clientY > rect.bottom
    )
      dialog.close();
  };
  const receive = window.__t3plusReceive;
  function receiveQueue(message) {
    if (message?.kind !== "jobQueue") return receive(message);
    if (message.state?.jobs) window.__t3plusApp?.jobProgress?.(message.state.jobs);
    render(message.state);
  }
  window.__t3plusReceive = receiveQueue;
  mount();
  send("snapshot");
})();
