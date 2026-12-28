// Installed before the board bridge. A sandboxed report cannot call desktop
// commands. A user click may offer a generated file or an external link to
// the parent, which checks the frame identity and the active report.
(() => {
    const parentOrigin = "http://127.0.0.1:24812";
    if (window === window.top || parent !== top || window.origin !== "null" ||
        location.origin !== parentOrigin || !/^\/r\/[1-9]\d*$/.test(location.pathname)) return;
    let activeUntil = 0;
    function gesture(event) {
        if (event.isTrusted) activeUntil = performance.now() + 1500;
    }
    document.addEventListener("click", gesture, true);
    document.addEventListener("keydown", gesture, true);

    function offer(value) {
        parent.postMessage({wbTransfer: 1, report: location.pathname, ...value}, parentOrigin);
    }
    async function download(url, name) {
        const blob = await (await fetch(url.href)).blob();
        if (blob.size > 6 * 1024 * 1024) throw new Error("Too large");
        const reader = new FileReader();
        reader.onload = () => offer({name, base64: reader.result.split(",")[1]});
        reader.readAsDataURL(blob);
    }
    function handle(href, name) {
        const url = new URL(href, location.href);
        const file = name != null && (url.protocol === "blob:" || url.protocol === "data:");
        const link = ["http:", "https:", "mailto:"].includes(url.protocol) && url.origin !== parentOrigin;
        if (!file && !link) return false;
        if (!activeUntil || performance.now() > activeUntil) return true;
        activeUntil = 0;
        if (file) download(url, name).catch(() => offer({error: true}));
        else offer({url: url.href});
        return true;
    }
    // A report may call click() on an anchor without appending it and revoke
    // its object URL immediately. Start reading it before returning.
    const click = HTMLAnchorElement.prototype.click;
    HTMLAnchorElement.prototype.click = function () {
        if (this.href && handle(this.href, this.getAttribute("download"))) return;
        return click.call(this);
    };
    document.addEventListener("click", event => {
        const a = event.target.closest?.("a[href]");
        if (a && handle(a.href, a.getAttribute("download"))) event.preventDefault();
    }, true);
    window.open = href => { if (href) handle(href, null); return null; };
})();
