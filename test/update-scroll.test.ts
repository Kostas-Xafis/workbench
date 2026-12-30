import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";

// Replacing a container's contents discards the children's scroll and focus.
// Exercise the same render path the app's progress events use, without a WebView.
class Region {
	private children = new Map<string, Region>();
	scrollTop = 0;
	html = "";
	set innerHTML(value: string) {
		this.html = value;
		this.children.clear();
		for (const match of value.matchAll(/class="([^"]+)"/g))
			for (const name of match[1].split(" ")) this.children.set("." + name, new Region());
	}
	find(name: string): Region {
		return this.children.get(name)!;
	}
}

test("update progress leaves the release notes mounted, and only a new release starts at the top", () => {
	const core = readFileSync(new URL("../ui/core.js", import.meta.url), "utf8");
	const updates = readFileSync(new URL("../ui/updates.js", import.meta.url), "utf8");
	const body = new Region(), actions = new Region();
	const $ = (name: string, parent?: Region) => parent ? parent.find(name) : name === "#upd-body" ? body : actions;
	const render = new Function("$", "upd", `
		const esc = String, md = String, fmtBytes = String, advanceBar = () => {};
		const updOffer = () => upd.app.available, updMismatch = () => null;
		${core.match(/function paint\([^]*?\n}/)![0]}
		${updates.match(/function updProgress\([^]*?\n}/)![0]}
		${updates.slice(updates.indexOf("function paintReleaseNotes"), updates.indexOf("function renderUpdNote"))}
		renderUpdDlg();
	`);
	const app = { busy: "download", total: 100, done: 10, available: { version: "2.0", notes: "Release details" } };
	const notes = () => body.find(".upd-release").find(".upd-notes");
	render($, { app });
	const first = notes();
	first.scrollTop = 452;
	app.done = 65;
	render($, { app });
	expect(body.find(".upd-status").html).toContain('aria-valuenow="65"');
	expect(notes()).toBe(first);
	app.busy = "install";
	render($, { app });
	expect(notes()).toBe(first);
	app.available.notes += " and corrections";
	render($, { app });
	expect(notes().scrollTop).toBe(452);
	app.available.version = "2.1";
	render($, { app });
	expect(notes().scrollTop).toBe(0);
});
