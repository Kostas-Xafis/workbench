"""Run bridge event tests against the JavaScript and engine in this package."""
import json
import os
from pathlib import Path
import subprocess
import unittest

HERE = Path(os.environ.get("WB_BROWSER_DIST",
                          Path(__file__).resolve().parents[2] / "dist/workbench-blood-linux-x64"))
ENGINE = HERE / "blood-browser"


class BridgeTests(unittest.TestCase):
    def test_sheet_layout_and_usage_chart(self):
        html = """<style>.rd {position:relative; margin:0 0 0 auto; height:100dvh} .us {max-width:1240px}</style>
            <body><div class="us"><div class="us-chart"><svg width="300" height="150" viewBox="0 0 300 150">
            <g class="us-trend"></g><rect data-us="hit" fill="transparent" width="300" height="150"/></svg></div></div>
            <dialog class="rd rd-sheet"></dialog></body>"""
        script = """
        (() => {
            let motion = true;
            function motionAllowed() { return motion; }
            function traceTrend() {}
            function playMotion(el, frames, duration, delay) {
                return el.animate(frames, {duration, delay});
            }
            SCRIPT
            document.dispatchEvent(new Event("DOMContentLoaded"));
            const sheet = document.querySelector("dialog");
            sheet.showModal();
            const layout = [getComputedStyle(sheet).position, sheet.getBoundingClientRect().top,
                getComputedStyle(document.querySelector(".us")).maxWidth];
            sheet.close();
            const svg = document.querySelector("svg"), hit = svg.querySelector("rect");
            const hover = [document.elementFromPoint(123, 80) === hit, getComputedStyle(hit).fillOpacity];
            const plot = svg.querySelector("g");
            motion = false;
            traceTrend(plot, 460);
            const still = !plot.hasAttribute("clip-path");
            motion = true;
            traceTrend(plot, 260, 55);
            const clip = svg.querySelector("clipPath");
            const [reveal] = svg.getAnimations({subtree:true});
            const timing = reveal.effect.getTiming();
            return [layout, hover, still, plot.getAttribute("clip-path") === "url(#"+clip.id+")",
                reveal.effect.target === clip.firstElementChild, timing.duration, timing.delay];
        })()
        """.replace("SCRIPT", (HERE / "bridge.js").read_text())
        output = subprocess.check_output([ENGINE, "eval", "http://127.0.0.1:24812/", "--html", html,
                                          "--script", script], timeout=10)
        self.assertEqual(json.loads(output), [["fixed", 0, "none"], [True, "0"], True, True, True, 260, 55])

    def test_select_picker_changes_the_original_control(self):
        html = """<body><select aria-label="App">
            <option>All apps</option>
            <optgroup label="Installed">
                <option disabled>Unavailable</option><option value="codex">Codex</option>
            </optgroup>
        </select></body>"""
        script = """
        (() => {
            SCRIPT
            window.dispatchEvent(new Event("load"));
            const select = document.querySelector("select");
            const events = [];
            for (const name of ["input", "change"])
                document.body.addEventListener(name, e => events.push([name, e.target === select, select.value]));
            select.click();
            const popup = document.querySelector(".wb-select-picker:popover-open");
            const buttons = [...popup.querySelectorAll("button")];
            const initial = [popup.getAttribute("aria-label"), buttons[1].disabled, document.activeElement === buttons[0]];
            buttons[2].click();
            select.dispatchEvent(new KeyboardEvent("keydown", {key:"Enter", bubbles:true}));
            document.activeElement.dispatchEvent(new KeyboardEvent("keydown", {key:"ArrowUp", bubbles:true}));
            const skippedDisabled = document.activeElement.textContent;
            document.activeElement.dispatchEvent(new KeyboardEvent("keydown", {key:"Escape", bubbles:true}));
            return [initial, events, skippedDisabled, select.value,
                document.activeElement === select, !document.querySelector(".wb-select-picker")];
        })()
        """.replace("SCRIPT", (HERE / "bridge.js").read_text())
        output = subprocess.check_output([ENGINE, "eval", "http://127.0.0.1:24812/", "--html", html,
                                          "--script", script], timeout=10)
        self.assertEqual(json.loads(output), [["App", True, True],
            [["input", True, "codex"], ["change", True, "codex"]], "All apps", "codex", True, True])

    def test_navigation_reuses_controls_but_refreshes_changed_content(self):
        script = """
        (() => {
            function paint(el, html) {
                if (el._html === html) return;
                el.innerHTML = el._html = html;
            }
            SCRIPT
            window.dispatchEvent(new Event("load"));
            const nav = document.getElementById("nav-projects");
            const head = document.getElementById("here");
            const group = '<button aria-expanded="true">Team</button>';
            const rows = (name, active) => group + '<div>' + ["One", name].map((label, i) =>
                '<a href="#' + i + '"' + (i === active ? ' aria-current="page"' : '') +
                '><span>' + label + '</span></a>').join("") + '</div>';
            paint(nav, rows("Two", 0));
            const first = nav.querySelector("a"), icon = first.firstChild;
            paint(nav, rows("Two", 1));
            const selected = nav.querySelector('[aria-current="page"]');
            const result = [first === nav.querySelector("a"), icon === first.firstChild,
                            !first.hasAttribute("aria-current"), selected.textContent];
            paint(nav, rows("Two", -1));
            result.push(!nav.querySelector("[aria-current]"));
            paint(nav, rows("Changed", 1));
            result.push(nav.querySelector("[aria-current]").textContent);
            paint(head, '<b>Inbox</b>');
            const heading = head.firstChild;
            paint(head, '<span>Logo</span><b>One</b>');
            paint(head, '<b>Inbox</b>');
            result.push(heading === head.firstChild);
            paint(head, '<b>New name</b>');
            result.push(head.textContent);
            return result;
        })()
        """.replace("SCRIPT", (HERE / "bridge.js").read_text())
        output = subprocess.check_output([ENGINE, "eval", "http://127.0.0.1:24812/",
                                          "--html", '<body><nav id="nav-projects"></nav><div id="here"></div>',
                                          "--script", script], timeout=10)
        self.assertEqual(json.loads(output), [True, True, True, "Two", True, "Changed", True, "New name"])

    def test_desktop_visibility(self):
        script = """
        (() => {
            SCRIPT
            const events = [];
            document.addEventListener("visibilitychange", () => events.push(document.visibilityState));
            wbFocus(true);
            const active = document.hasFocus();
            wbFocus(false);
            wbVisible(false);
            wbVisible(false);
            const hidden = document.hidden;
            wbVisible(true);
            return [active, document.hasFocus(), hidden, document.hidden, events];
        })()
        """.replace("SCRIPT", (HERE / "bridge.js").read_text())
        output = subprocess.check_output([ENGINE, "eval", "http://127.0.0.1:24812/", "--html", "<body>",
                                          "--script", script], timeout=10)
        self.assertEqual(json.loads(output), [True, False, True, False, ["hidden", "visible"]])

    def test_snapshot_skips_unchanged_records(self):
        script = """
        (async () => {
            const keep = {wrote: new Map([["inbox","v1"]])};
            const calls = [];
            let keptSave = async () => {}, keptForget = async () => {};
            const keptStore = async () => ({getAll() {
                calls.push("read");
                return {result: [], set onsuccess(fn) { fn(); }};
            }});
            window.wbNative = message => {
                const {id, command, args} = JSON.parse(message);
                if (command === "snapshot_write") calls.push(args.data || "clear");
                window.wbReply(id, true);
            };
            SCRIPT
            window.dispatchEvent(new Event("load"));
            await keptSave();
            await keptSave();
            keep.wrote.set("inbox","v2");
            await keptSave();
            await keptForget();
            await keptSave();
            return calls;
        })()
        """.replace("SCRIPT", (HERE / "bridge.js").read_text().replace("/*PROFILE*/false", "true"))
        output = subprocess.check_output([ENGINE, "eval", "http://127.0.0.1:24812/", "--html", "<body>",
                                          "--script", script], timeout=10)
        self.assertEqual(json.loads(output), ["read", "[]", "read", "[]", "clear", "read", "[]"])

    def test_report_boundary(self):
        script = """
        (() => {
            const calls = [];
            window.wbDesktopInvoke = async (...args) => { calls.push(args); };
            window.state = {report:{id:123}};
            let message;
            window.addEventListener = (name, fn) => { if (name === "message") message = fn; };
            SCRIPT
            const frame = document.getElementById("r-frame");
            frame.focus();
            const post = (body, origin = "null", source = frame.contentWindow) =>
                message({source, origin, data:{wbTransfer:1, report:"/r/123", ...body}});
            post({url:"https://example.org/"});
            post({name:"x.csv", base64:"YQ==", path:"/api/data/export"});
            post({url:"claude://resume?session=evil"});
            post({url:"https://example.org/2", report:"/r/124"});
            post({url:"https://example.org/3"}, location.origin);
            post({url:"https://example.org/4"}, "null", window);
            return calls;
        })()
        """.replace("SCRIPT", (HERE / "transfers.js").read_text())
        html = '<body><iframe id="r-frame" data-src="/r/123" title="Report" tabindex="0"></iframe>'
        output = subprocess.check_output([ENGINE, "eval", "http://127.0.0.1:24812/", "--html", html,
                                          "--script", script], timeout=10)
        self.assertEqual(json.loads(output), [
            ["transfer_open", {"url": "https://example.org/"}],
            ["transfer_download", {"name": "x.csv", "base64": "YQ=="}],
        ])

    def test_browser_events(self):
        script = """
        (async () => {
            const events = {};
            window.wbDesktopInvoke = async (name, args) => {
                events[name] = args;
                if (name === "transfer_choose") return [{id:"x", name:"file.csv", type:"text/csv", size:3}];
                if (name === "transfer_chunk") return "YWJj";
            };
            SCRIPT
            const input = document.querySelector("input");
            input.onchange = async () => { events.csv = await input.files[0].text(); };
            input.click();
            await navigator.clipboard.writeText("Ελληνικά");
            document.querySelector("a").click();
            const file = document.createElement("a");
            file.href = URL.createObjectURL(new Blob(["abc"]));
            file.download = "test.env";
            file.click();
            const target = document.querySelector(".rd");
            target.addEventListener("paste", e => events.paste = e.clipboardData.files[0].name);
            target.addEventListener("drop", e => events.drop = e.dataTransfer.files[0].name);
            const batch = [{id:"img", name:"pic.png", size:3, type:"image/png"}];
            await window.wbDesktopFiles(batch, null);
            await window.wbDesktopFiles(batch, [5, 6]);
            await new Promise(resolve => setTimeout(resolve, 50));
            return events;
        })()
        """.replace("SCRIPT", (HERE / "transfers.js").read_text())
        html = ('<body style="margin:0"><form class="rd"><input type=file accept=".csv">'
                '<a href="https://example.org/" target="_blank">Example</a></form>')
        output = subprocess.check_output([ENGINE, "eval", "http://127.0.0.1:24812/", "--html", html,
                                          "--script", script], timeout=10)
        events = json.loads(output)
        self.assertTrue(events["transfer_choose"]["csv"])
        self.assertEqual(events["csv"], "abc")
        self.assertEqual(events["transfer_copy"]["text"], "Ελληνικά")
        self.assertEqual(events["transfer_open"]["url"], "https://example.org/")
        self.assertEqual(events["transfer_download"], {"name": "test.env", "base64": "YWJj"})
        self.assertEqual(events["paste"], "pic.png")
        self.assertEqual(events["drop"], "pic.png")


if __name__ == "__main__":
    unittest.main()
