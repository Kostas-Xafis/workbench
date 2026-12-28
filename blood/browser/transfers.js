// The GTK host approves each operation against a recent hardware event.
// File bytes only come from native chooser, paste and drop callbacks.
(() => {
    if (window !== window.top || !window.wbDesktopInvoke) return;
    const call = (action, args) => window.wbDesktopInvoke("transfer_" + action, args);
    function failed(error) {
        if (typeof toast === "function") toast(error.message || String(error));
    }
    window.wbTransferError = failed;
    window.addEventListener("message", event => {
        const msg = event.data;
        if (event.origin !== "null" || msg?.wbTransfer !== 1) return;
        const frame = document.getElementById("r-frame");
        if (!frame || event.source !== frame.contentWindow || document.activeElement !== frame ||
            typeof state === "undefined" || !state.report || !frame.dataset.src) return;
        const url = new URL(frame.dataset.src, location.href);
        if (url.origin !== location.origin || url.pathname !== "/r/" + state.report.id ||
            msg.report !== url.pathname) return;
        // Never forward arbitrary commands, export paths, clipboard contents or
        // host paths from a report. GTK also consumes one real input gesture.
        if (typeof msg.url === "string" && /^(https?:|mailto:)/.test(msg.url)) {
            call("open", {url: msg.url}).catch(failed);
        } else if (typeof msg.base64 === "string" && typeof msg.name === "string") {
            call("download", {name: msg.name, base64: msg.base64}).catch(failed);
        } else if (msg.error) {
            failed("Could not save this generated file. The limit is 6 MiB.");
        }
    });

    // Copy actions in the board use navigator.clipboard. Native paste is
    // initiated by GTK, so scripts never get access to the system clipboard.
    const write = text => call("copy", {text: String(text)});
    Object.defineProperty(navigator.clipboard, "writeText", {value: write});
    document.addEventListener("keydown", event => {
        if (!(event.ctrlKey || event.metaKey) || event.altKey || event.defaultPrevented) return;
        const key = event.key.toLowerCase();
        if (key !== "c" && key !== "x") return;
        const field = document.activeElement;
        if (field?.type === "password") return;
        const start = field?.selectionStart, end = field?.selectionEnd;
        const edit = start != null && end > start;
        const text = edit ? field.value.slice(start, end) : String(getSelection() || "");
        if (!text) return;
        event.preventDefault();
        write(text).then(() => {
            if (key !== "x" || !edit || field.readOnly || field.disabled || field.value.slice(start, end) !== text) return;
            field.setRangeText("", start, end, "end");
            field.dispatchEvent(new Event("input", {bubbles: true}));
        }).catch(failed);
    });

    async function readFiles(batch) {
        const transfer = new DataTransfer();
        for (const {id, name, size, type} of batch) {
            const chunks = [];
            let received = 0;
            do {
                const b64 = await call("chunk", {id});
                const bytes = Uint8Array.fromBase64 ? Uint8Array.fromBase64(b64) :
                    Uint8Array.from(atob(b64), c => c.charCodeAt(0));
                chunks.push(bytes);
                received += bytes.length;
            } while (received < size);
            transfer.items.add(new File(chunks, name, {type}));
        }
        return transfer;
    }
    async function choose(input) {
        if (input.disabled) return;
        const csv = (input.accept || "").includes("csv");
        const selected = await call("choose", {csv, multiple: input.multiple});
        if (!selected.length || !input.isConnected) return;
        input.files = (await readFiles(selected)).files;
        input.dispatchEvent(new Event("input", {bubbles: true}));
        input.dispatchEvent(new Event("change", {bubbles: true}));
    }
    window.wbDesktopFiles = async (batch, point) => {
        if (!batch.length) return;
        const field = point ? document.elementFromPoint(...point) : document.activeElement;
        const target = field?.closest(".rd") || (!point && [...document.querySelectorAll(".rd")].reverse()
            .find(reader => reader.getBoundingClientRect().width > 0));
        if (!target) return failed("Open an item to add a picture.");
        try {
            const data = await readFiles(batch);
            target.dispatchEvent(point
                ? new DragEvent("drop", {dataTransfer: data, bubbles: true, cancelable: true})
                : new ClipboardEvent("paste", {clipboardData: data, bubbles: true, cancelable: true}));
        } catch (error) { failed(error); }
    };

    async function download(a, url) {
        const name = a.download || "download";
        if (url.protocol === "blob:") {
            const blob = await (await fetch(url.href)).blob();
            if (blob.size > 6 * 1024 * 1024) throw new Error("This generated file is too large.");
            const base64 = await new Promise((ok, no) => {
                const reader = new FileReader();
                reader.onload = () => ok(reader.result.split(",")[1]);
                reader.onerror = () => no(reader.error);
                reader.readAsDataURL(blob);
            });
            return call("download", {name, base64});
        }
        if (url.origin !== location.origin) throw new Error("Only Workbench downloads are supported.");
        return call("download", {name, path: url.pathname});
    }
    function open(url) {
        const destination = url.origin === location.origin ? url.pathname + url.search + url.hash : url.href;
        call("open", {url: destination}).catch(failed);
    }
    function handle(a) {
        const url = new URL(a.href, location.href);
        if (a.hasAttribute("download")) download(a, url).catch(failed);
        else if (url.origin !== location.origin || a.target === "_blank") open(url);
        else return false;
        return true;
    }

    // Workbench also uses detached anchors for a generated .env file and
    // Claude session links. Those clicks never reach a document listener.
    const click = HTMLAnchorElement.prototype.click;
    HTMLAnchorElement.prototype.click = function () {
        if (!this.isConnected && this.href && handle(this)) return;
        return click.call(this);
    };
    window.open = url => { if (url) open(new URL(url, location.href)); return null; };
    document.addEventListener("click", event => {
        if (event.defaultPrevented) return;
        const input = event.target.closest?.('input[type="file"]');
        if (input) {
            event.preventDefault();
            choose(input).catch(failed);
            return;
        }
        const anchor = event.target.closest?.("a[href]");
        if (!anchor || anchor.matches("[data-view], [data-rd-enlarge]")) return;
        if (handle(anchor)) event.preventDefault();
    }, true);
})();
