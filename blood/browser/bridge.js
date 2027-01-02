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
    window.addEventListener("load", () => {
        const style = document.createElement("style");
        style.textContent = `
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
