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
    window.isTauri = true;
    window.__TAURI__ = {core: {invoke}, event: {listen}};
    // Let the page end presence when the GTK window is put away. Losing
    // focus alone should enable notifications without ending presence.
    let focused = false, visible = true;
    document.hasFocus = () => focused;
    Object.defineProperties(document, {
        hidden: {get: () => !visible},
        visibilityState: {get: () => visible ? "visible" : "hidden"}
    });
    window.wbVisible = on => {
        if (on === visible) return;
        visible = on;
        document.dispatchEvent(new Event("visibilitychange", {bubbles: true}));
    };
    window.wbFocus = (on) => {
        if (on === focused) return;
        focused = on;
        window.dispatchEvent(new Event(on ? "focus" : "blur"));
    };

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
        let revision = 0;
        keptForget = async options => {
            revision++;
            await Promise.all([forget(options), invoke("snapshot_write").catch(() => {})]);
        };
        keptSave = async () => {
            const current = ++revision;
            await save();
            if (keep.off || keep.opening || !keep.wrote.size) return;
            try {
                const request = (await keptStore("readonly")).getAll();
                request.onsuccess = () => {
                    if (current !== revision || keep.off) return;
                    const data = JSON.stringify(request.result);
                    invoke("snapshot_write", data.length <= 8 * 1024 * 1024 ? {data} : {}).catch(() => {});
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
