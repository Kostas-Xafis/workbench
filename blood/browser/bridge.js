// Installed by CDP before the board's scripts. The host only accepts messages
// from this document's default execution context, never a report frame.
(() => {
    if (window !== window.top || location.origin !== "http://127.0.0.1:24812" || location.pathname !== "/") return;
    const pending = new Map(), events = new Map();
    let serial = 0;
    function invoke(command, args = {}) {
        return new Promise((resolve, reject) => {
            const id = ++serial;
            pending.set(id, {resolve, reject});
            try { window.wbNative(JSON.stringify({id, command, args})); }
            catch (e) { pending.delete(id); reject(e); }
        });
    }
    function listen(name, fn) {
        if (!events.has(name)) events.set(name, new Set());
        const listeners = events.get(name);
        listeners.add(fn);
        return Promise.resolve(() => listeners.delete(fn));
    }
    window.wbDesktopInvoke = invoke;
    window.wbReply = (id, ok, value) => {
        const pair = pending.get(id);
        if (!pair) return;
        pending.delete(id);
        if (ok) pair.resolve(value);
        else pair.reject(new Error(value));
    };
    window.wbEvent = (name, payload) => {
        for (const f of events.get(name) || []) f({event: name, payload});
    };
    window.wbDesktop = {core: {invoke}, event: {listen}};

    // The screencast captures the document, so native select popups are
    // invisible. Keep the select as the form control and show its options
    // in the document's top layer.
    let picker, trigger;
    function selectAt(target) {
        const select = target.closest?.("select:enabled");
        return select && !select.multiple && select.size <= 1 ? select : null;
    }
    function closePicker(restoreFocus = false) {
        if (!picker) return;
        const select = trigger;
        picker.remove();
        picker = trigger = null;
        select.removeAttribute("aria-expanded");
        if (restoreFocus) select.focus({preventScroll: true});
    }
    function openPicker(select) {
        const same = trigger === select;
        closePicker();
        if (same || !select.options.length) return;
        trigger = select;
        picker = document.createElement("div");
        picker.className = "wb-select-picker";
        picker.setAttribute("popover", "manual");
        picker.setAttribute("role", "listbox");
        picker.setAttribute("aria-label", select.getAttribute("aria-label") || select.labels?.[0]?.textContent.trim() || "Options");
        picker.tabIndex = -1;
        for (const child of select.children) {
            const group = child.tagName === "OPTGROUP";
            if (group && child.hidden) continue;
            const list = group ? document.createElement("div") : picker;
            if (group) {
                list.setAttribute("role", "group");
                list.setAttribute("aria-label", child.label);
                const heading = document.createElement("div");
                heading.className = "wb-select-group";
                heading.textContent = child.label;
                list.append(heading);
                picker.append(list);
            }
            for (const option of group ? child.children : [child]) {
                if (option.tagName !== "OPTION" || option.hidden) continue;
                const button = document.createElement("button");
                button.type = "button";
                button.tabIndex = -1;
                button.textContent = option.label;
                button.disabled = option.disabled || (group && child.disabled);
                button.setAttribute("role", "option");
                button.setAttribute("aria-selected", String(option.selected));
                button.onclick = () => {
                    if (option.closest("select") !== select || select.matches(":disabled")) {
                        closePicker();
                        return;
                    }
                    closePicker(true);
                    if (select.selectedIndex === option.index) return;
                    select.selectedIndex = option.index;
                    select.dispatchEvent(new Event("input", {bubbles: true}));
                    select.dispatchEvent(new Event("change", {bubbles: true}));
                };
                list.append(button);
            }
        }
        const rect = select.getBoundingClientRect(), gap = 4;
        const below = innerHeight - rect.bottom - gap, above = rect.top - gap;
        const down = below >= Math.min(above, 224);
        Object.assign(picker.style, {
            left: `${rect.left}px`, minWidth: `${rect.width}px`, maxWidth: `${innerWidth - rect.left - gap}px`,
            maxHeight: `${down ? below : above}px`,
            [down ? "top" : "bottom"]: `${down ? rect.bottom + gap : innerHeight - rect.top + gap}px`
        });
        (select.closest("dialog[open]") || document.body).append(picker);
        select.setAttribute("aria-expanded", "true");
        picker.showPopover();
        (picker.querySelector('button[aria-selected="true"]:enabled') || picker.querySelector("button:enabled") || picker).focus();
    }
    document.addEventListener("pointerdown", e => {
        const select = selectAt(e.target);
        if (!picker?.contains(e.target) && select !== trigger) closePicker();
        if (select && e.button === 0) e.preventDefault();
    }, true);
    document.addEventListener("click", e => {
        const select = selectAt(e.target);
        if (!select) return;
        e.preventDefault();
        select.focus({preventScroll: true});
        openPicker(select);
    }, true);
    document.addEventListener("keydown", e => {
        if (!picker?.contains(e.target)) {
            const select = selectAt(e.target);
            if (!select || !(e.key === " " || e.key === "Enter" || (e.altKey && e.key === "ArrowDown"))) return;
            e.preventDefault();
            openPicker(select);
            return;
        }
        if (e.key === "Escape" || e.key === "Tab") {
            closePicker(true);
            if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); }
            return;
        }
        const options = [...picker.querySelectorAll("button:enabled")];
        const index = options.indexOf(document.activeElement);
        const next = {ArrowDown: Math.min(index + 1, options.length - 1), ArrowUp: Math.max(0, index - 1),
            Home: 0, End: options.length - 1}[e.key];
        if (next === undefined) return;
        e.preventDefault();
        options[next]?.focus();
    }, true);
    document.addEventListener("scroll", e => { if (picker && !picker.contains(e.target)) closePicker(); }, true);
    for (const name of ["resize", "hashchange", "blur"]) window.addEventListener(name, () => closePicker());
    document.addEventListener("DOMContentLoaded", () => {
        const style = document.createElement("style");
        style.textContent = `
            /* Keep the modal out of the board grid even when the reader sets position:relative. */
            dialog.rd-sheet { position: fixed; inset: 0 0 0 auto; }
            .us { max-width: none; }
            /* Blood skips transparent fill during SVG hit testing. Keep the paint invisible separately. */
            .us-chart rect[data-us="hit"] { fill: black; fill-opacity: 0; }
            .wb-select-picker {
                position: fixed; inset: auto; margin: 0; overflow: auto; overscroll-behavior: contain;
                padding: var(--sp-1); border: 1px solid var(--line); border-radius: var(--r-md);
                background: var(--card); color: var(--ink); box-shadow: var(--shadow);
            }
            .wb-select-picker button {
                display: block; width: 100%; padding: 5px var(--sp-2); text-align: left; overflow-wrap: anywhere;
                background: transparent; color: inherit; border: 0; border-radius: var(--r-sm);
            }
            .wb-select-picker button[aria-selected="true"] { color: var(--accent); font-weight: 600; }
            .wb-select-picker button:enabled:hover, .wb-select-picker button:focus-visible { background: var(--hover); }
            .wb-select-picker button:disabled, .wb-select-group { color: var(--muted); }
            .wb-select-group { padding: var(--sp-1) var(--sp-2); font-size: var(--fs-12); }
        `;
        document.head.append(style);

        // Blood computes CSS inset() on SVG groups but paints the full plot.
        // Animate a native SVG clip instead. It stays inside the chart so
        // inspectChart can finish the reveal as soon as the user hovers.
        if (typeof traceTrend !== "function" || typeof playMotion !== "function") return;
        let nextClip = 0;
        traceTrend = (plot, duration, delay = 0) => {
            if (!plot || !motionAllowed()) return;
            const clip = document.createElementNS(plot.namespaceURI, "clipPath");
            const rect = document.createElementNS(plot.namespaceURI, "rect");
            clip.id = "wb-trace-" + ++nextClip;
            rect.setAttribute("width", "100%");
            rect.setAttribute("height", "100%");
            clip.append(rect);
            plot.before(clip);
            const ref = `url(#${clip.id})`;
            plot.setAttribute("clip-path", ref);
            const reveal = playMotion(rect, [{transform: "scaleX(0)"}, {transform: "scaleX(1)"}],
                duration, delay, "cubic-bezier(.24, .45, .32, 1)");
            const clear = () => {
                if (plot.getAttribute("clip-path") === ref) plot.removeAttribute("clip-path");
                clip.remove();
            };
            if (reveal) reveal.finished.then(clear, clear);
            else clear();
        };
    });

    // Let the page end presence when the GTK window is put away. Losing
    // focus alone should enable notifications without ending presence.
    let focused = false, visible = true;
    // Blood still checks the scene every frame when a screencast produces no
    // output. When idle or unfocused, ask GTK for a brief capture only
    // after a change. Never stop the page's timers, notifications or socket.
    let changes, repaintTimer, reportTimer, idle = false, lastInput = performance.now();
    function repaint() {
        if ((focused && !idle) || !visible || repaintTimer) return;
        repaintTimer = setTimeout(() => {
            repaintTimer = null;
            if ((!focused || idle) && visible) invoke("repaint").catch(() => {});
        }, 180);
    }
    function observeBackground() {
        changes?.disconnect();
        clearInterval(reportTimer);
        clearTimeout(repaintTimer);
        repaintTimer = null;
        if ((focused && !idle) || !visible || !document.body) return;
        changes ??= new MutationObserver(repaint);
        changes.observe(document.body, {subtree:true, childList:true, characterData:true, attributes:true});
        // Changes inside sandboxed reports are invisible to the parent observer.
        reportTimer = setInterval(() => {
            if (typeof state !== "undefined" && state.report) repaint();
        }, 2000);
    }
    window.addEventListener("load", observeBackground);
    document.addEventListener("load", repaint, true);
    document.addEventListener("scroll", repaint, true);
    // Stock Blood Browser only checks the viewport scroll position between
    // its 250 ms fallback captures. Mark inner scrolling as a document change
    // without invalidating layout. Our renderer tracks these moves natively.
    if (!(/*SCROLL_MARKS*/false)) {
        const mark = document.createComment("");
        document.addEventListener("DOMContentLoaded", () => document.head.append(mark));
        document.addEventListener("scroll", e => {
            if (e.target !== document) mark.data = mark.data ? "" : "1";
        }, true);
    }
    function setIdle(on) {
        if (on === idle) return;
        idle = on;
        observeBackground();
        invoke("idle", {on}).catch(() => {});
    }
    function activity() {
        lastInput = performance.now();
        if (idle) setIdle(false);
    }
    for (const name of ["pointerdown", "pointermove", "wheel", "keydown", "input", "focusin"]) {
        window.addEventListener(name, activity, {capture:true, passive:true});
    }
    document.hasFocus = () => focused;
    Object.defineProperties(document, {
        hidden: {get: () => !visible},
        visibilityState: {get: () => visible ? "visible" : "hidden"}
    });
    window.wbVisible = on => {
        if (on === visible) return;
        visible = on;
        activity();
        observeBackground();
        document.dispatchEvent(new Event("visibilitychange", {bubbles: true}));
    };
    window.wbFocus = (on) => {
        if (on === focused) return;
        focused = on;
        activity();
        observeBackground();
        window.dispatchEvent(new Event(on ? "focus" : "blur"));
    };

    // Paired desktops may load an older board. Add the controls to the shared
    // header from the desktop package so they work without a server upgrade.
    function installWindowControls() {
        const header = document.querySelector("header.top");
        const actions = header?.querySelector(".top-right");
        function act(action) { return invoke("window", {action}).catch(() => {}); }
        if (!actions) {
            act("fallback");
            return;
        }
        if (actions.querySelector(".wb-window-controls")) return;
        const style = document.createElement("style");
        style.textContent = `
            header.top.wb-window-header {
                height: 48px; gap: var(--sp-3); padding: 0 var(--sp-2) 0 var(--sp-4);
                grid-template-columns: minmax(0, 1fr) minmax(0, 400px) auto;
                background: var(--bg); user-select: none;
                /* Settings normally clips the board header until search is focused. */
                position: relative !important; clip-path: none !important; box-shadow: none !important;
            }
            body:has(.wb-window-header) #nav { padding-top: 0; }
            body:has(.wb-window-header) .nav-brand { height: 48px; padding-block: 0; flex: none; }
            .wb-window-header #search, .wb-window-header #new { min-height: 32px; }
            .wb-window-header #search { padding-block: 5px; user-select: text; }
            .wb-window-header .here .plogo { width: 22px; height: 22px; }
            .wb-window-header .here b { font-size: var(--fs-14); }
            .wb-window-controls { display: flex; align-items: center; gap: var(--sp-1);
                padding-left: var(--sp-2); margin-left: var(--sp-1); border-left: 1px solid var(--line); }
            .wb-window-controls button { display: grid; place-items: center; width: 28px; height: 28px;
                padding: 0; border: 0; border-radius: var(--r-sm); color: var(--muted); background: transparent; }
            .wb-window-controls button:hover { color: var(--ink); background: var(--hover); }
            .wb-window-controls button[data-action="close"]:hover { color: var(--st-failed); background: var(--st-failed-bg); }
            .wb-window-controls button:focus-visible { outline: 2px solid var(--accent); outline-offset: -2px; }
            .wb-window-controls svg { width: 14px; height: 14px; }
            .wb-window-controls .restore, .wb-window-controls [data-maximized] .maximize { display: none; }
            .wb-window-controls [data-maximized] .restore { display: block; }
            body.solo header.top.wb-window-header { display: grid; }
            body.solo .wb-window-header :is(.here, .search-wrap, #upd-pill, #new) { display: none; }
            body.solo .wb-window-header .top-right { grid-column: -2; }
            @media (max-width: 760px) {
                header.top.wb-window-header { grid-template-columns: minmax(0, 1fr) minmax(0, 1.7fr) auto;
                    gap: var(--sp-2); padding-left: var(--sp-3); }
                .wb-window-header #new { padding-inline: var(--sp-2); }
                .wb-window-header #upd-pill { width: 28px; justify-content: center; gap: 0; padding-inline: 0; }
                .wb-window-header #upd-pill, .wb-window-header #upd-pill .pct { font-size: 0; }
            }
            @media (max-width: 360px) {
                header.top.wb-window-header { grid-template-columns: var(--sp-3) minmax(0, 1fr) auto; }
                .wb-window-header .here { visibility: hidden; }
                .wb-window-controls { gap: 0; padding-left: var(--sp-1); margin-left: 0; }
            }
        `;
        document.head.append(style);
        const controls = document.createElement("div");
        controls.className = "wb-window-controls";
        controls.setAttribute("role", "group");
        controls.setAttribute("aria-label", "Window controls");
        controls.innerHTML = `
            <button type="button" data-action="minimize" title="Minimize window" aria-label="Minimize window">
                <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3 8h10" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg>
            </button>
            <button type="button" data-action="toggle" title="Maximize window" aria-label="Maximize window">
                <svg class="maximize" viewBox="0 0 16 16" aria-hidden="true"><rect x="3.5" y="3.5" width="9" height="9" rx="1" fill="none" stroke="currentColor" stroke-width="1.4"/></svg>
                <svg class="restore" viewBox="0 0 16 16" aria-hidden="true"><path d="M6 3.5h6.5v6.5m-9-4h6.5v6.5H3.5z" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round"/></svg>
            </button>
            <button type="button" data-action="close" title="Close window" aria-label="Close window">
                <svg viewBox="0 0 16 16" aria-hidden="true"><path d="m4 4 8 8m0-8-8 8" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg>
            </button>`;
        actions.append(controls);
        header.classList.add("wb-window-header");
        controls.addEventListener("click", e => {
            const button = e.target.closest("button");
            if (e.isTrusted && button) act(button.dataset.action);
        });
        const maximize = controls.querySelector('[data-action="toggle"]');
        function showState(maximized) {
            maximize.toggleAttribute("data-maximized", maximized === true);
            maximize.title = maximized ? "Restore window" : "Maximize window";
            maximize.setAttribute("aria-label", maximize.title);
        }
        listen("window-state", ({payload}) => showState(payload));
        act("attach").then(showState);

        const dragArea = node => header.contains(node) && !node.closest(".search-wrap, button, a");
        let press;
        window.addEventListener("pointerdown", e => {
            press = e.isTrusted && e.button === 0 && dragArea(e.target) ? [e.clientX, e.clientY] : null;
        });
        window.addEventListener("pointerup", () => { press = null; });
        window.addEventListener("blur", () => { press = null; });
        window.addEventListener("pointermove", e => {
            if (!press || !e.isTrusted || !(e.buttons & 1)) return;
            if (Math.hypot(e.clientX - press[0], e.clientY - press[1]) < 4) return;
            press = null;
            act("move");
        });
        listen("window-double-click", ({payload: {x, y}}) => {
            const target = document.elementFromPoint(x, y);
            if (target && dragArea(target)) act("toggle");
        });
    }

    // Blood Browser 0.1.12 retains detached nodes for the document's
    // lifetime. Changing the selection used to rebuild every sidebar
    // link, icon and tab. Only optimize the board's known containers.
    function reuseNavigation() {
        if (typeof paint !== "function") return;
        const draw = paint;
        const current = ' aria-current="page"';
        function select(el, html) {
            if (!el._html || el._html.replace(current, "") !== html.replace(current, "")) return false;
            // Group toggles and hidden entries also occupy a position.
            // Fall back to the normal renderer on any structural change.
            const tags = html.match(/<(?:a|button)\b[^>]*>/g);
            const links = el.querySelectorAll("a,button");
            if (!tags || tags.length !== links.length) return false;
            for (let i = 0; i < tags.length; i++) {
                if (tags[i].includes(current)) links[i].setAttribute("aria-current", "page");
                else if (links[i].hasAttribute("aria-current")) links[i].removeAttribute("aria-current");
            }
            el._html = html;
            return true;
        }
        // Keep only the preceding heading, including its loaded logo.
        // A renamed project or a changed icon has different markup.
        let previous, nodes;
        paint = (el, html) => {
            if (el._html === html) return;
            if (el.id === "here") {
                const old = el._html, saved = [...el.childNodes];
                if (previous === html && nodes) {
                    el.replaceChildren(...nodes);
                    el._html = html;
                } else draw(el, html);
                previous = old;
                nodes = saved;
                return;
            }
            if ((el.id === "nav-projects" || el.id === "nav-entries" || el.id === "tabbar") &&
                select(el, html)) return;
            return draw(el, html);
        };
    }

    // Restore only the board's own UI preferences in a fresh renderer.
    const profile = /*PROFILE*/false;
    const saved = /*PREFERENCES*/{};
    // Seed only a fresh database. The board validates the member, script
    // versions, age and shape of each record before using it. If the page
    // opens its database first, let the normal network load win.
    async function restore() {
        const data = await invoke("snapshot_read");
        if (!data || typeof keep !== "undefined" || typeof indexedDB === "undefined") return;
        const records = JSON.parse(data);
        const request = indexedDB.open("workbench", 1);
        request.onupgradeneeded = () => {
            const store = request.result.createObjectStore("kept", {keyPath: "key"});
            for (const record of records) store.put(record);
            localStorage.setItem("wb.kept", "1");
        };
        request.onsuccess = () => request.result.close();
    }
    // Mirror only the page's curated cache, after its own idle-time save.
    // Avoid copying full API responses, credentials or other browser stores.
    function mirrorCache() {
        if (!profile || typeof keptSave !== "function" || typeof keptForget !== "function") return;
        const save = keptSave, forget = keptForget;
        let revision = 0, mirrored = "", mirroredAt = 0;
        keptForget = async options => {
            revision++;
            mirrored = "";
            await Promise.all([forget(options), invoke("snapshot_write").catch(() => {})]);
        };
        keptSave = async () => {
            const current = ++revision;
            await save();
            if (keep.off || keep.opening || !keep.wrote.size) return;
            try {
                // A 304 refreshes timestamps in IndexedDB. Avoid loading and
                // serializing megabytes through CDP for timestamps alone.
                // Checkpoint them hourly so the on-disk view still ages out.
                const version = JSON.stringify([...keep.wrote]);
                if (version === mirrored && performance.now() - mirroredAt < 3600000) return;
                const request = (await keptStore("readonly")).getAll();
                request.onsuccess = () => {
                    if (current !== revision || keep.off) return;
                    const data = JSON.stringify(request.result);
                    invoke("snapshot_write", data.length <= 8 * 1024 * 1024 ? {data} : {}).then(() => {
                        if (current !== revision) return;
                        mirrored = version;
                        mirroredAt = performance.now();
                    }).catch(() => {});
                };
            } catch {}
        };
    }
    try {
        if (!sessionStorage.getItem("profile-loaded")) {
            for (const [k,v] of Object.entries(saved)) {
                if (k !== "wb.kept") localStorage.setItem(k,v);
            }
            sessionStorage.setItem("profile-loaded","yes");
            if (profile) restore().catch(() => {});
        }
    } catch {}
    let last = "", count = -1;
    function showCount(projects) {
        const n = projects?.reduce((sum,p) => sum + (p.archived_at ? 0 : Number(p.mine || 0)),0) ?? null;
        if (n !== count) { count = n; invoke("count",{count}).catch(() => {}); }
    }
    setInterval(async () => {
        if (visible || typeof api !== "function") return;
        const projects = await api("/api/projects").catch(() => null);
        if (!visible) showCount(projects);
    }, 30000);
    function publish() {
        // The gateway's retry page has the same URL but no board state.
        if (typeof state === "undefined") return;
        if (visible && focused) {
            // Keep carets, reports and animation playing. Input resumes full
            // capture immediately without waiting for the next timer tick.
            const editing = document.activeElement?.matches("textarea,input,[contenteditable]");
            setIdle(performance.now() - lastInput > 5000 && !editing && !state.report &&
                !document.getAnimations?.().length);
        }
        try {
            const prefs = {};
            for (let i=0; i<localStorage.length; i++) {
                const k=localStorage.key(i);
                // Only mark the cache present after seeding IndexedDB.
                if (k.startsWith("wb.") && k !== "wb.kept") prefs[k] = localStorage.getItem(k);
            }
            const str = JSON.stringify(prefs);
            if (str !== last) {
                last = str;
                invoke("preferences", prefs).catch(() => {});
            }
        } catch {}
        if (visible || count === -1) showCount(document.getElementById("board-lost")?.hidden === false ? null : state.projects);
    }
    window.addEventListener("load", () => {
        installWindowControls();
        reuseNavigation();
        mirrorCache();
        publish();
        // Keep the board's existing update dialog and change the instructions
        // for this package only. The other desktop installers aren't compatible.
        if (typeof UPD_KIND !== "undefined" && typeof updHow === "function") {
            UPD_KIND.source = "Blood Browser build. Rebuild from source to install an update.";
            UPD_KIND.browser = "Blood Browser build. Only signed releases from this publisher can be installed.";
            const original = updHow;
            updHow = offer => {
                if (offer.from !== "app") return original(offer);
                return offer.install === "app"
                    ? "<p>The desktop will verify the signed Blood Browser build and restart after confirmation.</p>"
                    : "<p>Update your Workbench checkout, rebuild the Blood Browser desktop, then reopen it.</p>" +
                      cmdRow("bun run build:browser");
            };
        }
    });
    window.addEventListener("pagehide", publish);
    setInterval(publish, 1000);
    /*TRANSFERS*/
})();
