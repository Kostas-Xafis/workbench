import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";

// Load the same registrations as the page, with no board requests or browser DOM.
const scripts = ["hooks", "settings", "settings-orgs", "settings-privacy"]
	.map((name) => readFileSync(new URL(`../ui/${name}.js`, import.meta.url), "utf8"))
	.join("\n");
const page = new Function("OWNER", "MEMBER", "CLOUD", `
	const state = {}, app = null, isOpen = () => "", esc = String;
	const $ = () => ({ addEventListener() {} });
	${scripts}
	const nav = {}, picker = {}, document = { activeElement: null };
	nav.contains = () => false;
	const paint = (node, html) => { node.html = html; };
	settingsNav({ querySelector: s => s === ".set-tabs" ? nav : picker }, "look");
	return { nav: nav.html, picker: picker.html, selected: picker.value, pvReach, TAB_ALIAS };
`);

test("desktop and phone offer the same Settings sections for each role", () => {
	for (const [owner, member, cloud, expected] of [
		[true, false, false, ["projects", "orgs", "people", "agents", "data", "look", "notify", "about"]],
		[false, false, false, ["look", "notify"]],
		[false, true, true, ["people", "look", "notify"]],
	] as const) {
		const { nav, picker, selected, TAB_ALIAS } = page(owner, member, cloud);
		expect(Array.from(String(nav).matchAll(/href="#settings\/(\w+)"/g), m => m[1])).toEqual([...expected]);
		expect(Array.from(String(picker).matchAll(/option value="(\w+)"/g), m => m[1])).toEqual([...expected]);
		expect(nav).toContain('href="#settings/look" aria-current="page"');
		expect(selected).toBe("look");
		expect(TAB_ALIAS.appearance).toBe("look");
	}
});

test("a cloud board describes member access even when the server reports LAN support", () => {
	const cloud = page(true, false, true).pvReach({ lan: true });
	expect(cloud).toContain("Members and guests");
	expect(cloud).not.toContain("wb serve --lan");
	expect(page(true, false, false).pvReach({ lan: true })).toContain("Paired phones");
});
