import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";

// Load the same registrations as the page, with no board requests or browser DOM.
const scripts = ["hooks", "settings", "settings-orgs", "settings-privacy"]
	.map((name) => readFileSync(new URL(`../ui/${name}.js`, import.meta.url), "utf8"))
	.join("\n");
const page = new Function("OWNER", "MEMBER", "CLOUD", "phone", `
	const state = {}, app = null, isOpen = () => "", esc = String;
	const $ = () => ({ addEventListener() {} }), matchMedia = $, narrow = () => phone;
	${scripts}
	const groups = settingsGroups();
	return { directory: settingsDirectory(groups), groups, settingsSidebar, settingsTarget, pvReach };
`);

const links = (html: string) => Array.from(html.matchAll(/href="#settings\/([^"]+)"/g), m => m[1]);

test("Settings gives each page a direct link and highlights it in the sidebar", () => {
	const { directory, groups, settingsSidebar, settingsTarget } = page(true, false, false);
	const paths = links(directory);
	expect(new Set(paths).size).toBe(29);
	expect(directory).toContain("Model, effort and access");
	expect(paths).toContain("agents/model");
	expect(paths).not.toContain("agents/permissions");
	expect(paths).toContain("agents/limits");
	expect(paths).toContain("privacy/vault");
	expect(directory).not.toContain("<select");
	for (const group of groups.values()) {
		for (const item of group.links) {
			const path = item.href.slice("#settings/".length);
			expect(paths).toContain(path);
			expect(settingsTarget(path)).toEqual({ tab: item.tab.key, page: item.page });
			const sidebar = settingsSidebar(groups, group, item);
			expect(sidebar).toContain(`href="${item.href}" aria-current="page"`);
			const categories = sidebar.split("</h3>")[1]!;
			expect(links(categories)).toEqual([...groups.values()].map(g => g.links[0].href.slice("#settings/".length)));
			expect(categories).toContain(`href="${group.links[0].href}" aria-current="true"`);
			expect(categories.match(/aria-current/g)).toHaveLength(1);
		}
	}
});

test("phone categories expose the same destinations except keyboard shortcuts", () => {
	const { directory } = page(true, false, false, true);
	expect(links(directory)).toEqual(links(page(true, false, false).directory).filter(path => path !== "look/keys"));
	expect(directory).toContain('aria-controls="set-list-agents"');
	expect(directory).toContain('id="set-list-agents" hidden');
});

test("the directory and direct links respect board and device access", () => {
	for (const cloud of [true, false]) {
		const { directory, settingsTarget } = page(false, cloud, cloud, true);
		expect(links(directory)).toEqual([...(cloud ? ["people"] : []), "look/display", "look/startup", "notify/delivery", "notify/activity", "notify/quiet"]);
		expect(directory).not.toContain("aria-expanded");
		expect(settingsTarget("agents/limits")).toEqual({ tab: "", page: "" });
	}
	const owner = page(true, false, true);
	for (const path of ["about/health", "about/setup", "privacy/join", "privacy/sharing"]) expect(links(owner.directory)).not.toContain(path);
	expect(owner.settingsTarget("about/health")).toEqual({ tab: "about", page: "updates" });
});

test("older Settings bookmarks still reach their destinations", () => {
	const { settingsTarget } = page(true, false, false);
	for (const [path, tab, id] of [
		["start", "about", "setup"], ["health", "about", "health"], ["updates", "about", "updates"],
		["you", "you", ""], ["appearance", "look", "display"], ["devices", "people", ""],
		["organizations", "orgs", ""], ["privacy", "privacy", "vault"], ["agents", "agents", "start"],
		["agents/permissions", "agents", "model"], ["data/missing", "data", "backups"], ["missing", "", ""], ["", "", ""],
	]) expect(settingsTarget(path)).toEqual({ tab, page: id });
});

test("a cloud board describes member access even when the server reports LAN support", () => {
	const cloud = page(true, false, true).pvReach({ lan: true });
	expect(cloud).toContain("Members and guests");
	expect(cloud).not.toContain("wb serve --lan");
	expect(page(true, false, false).pvReach({ lan: true })).toContain("Paired phones");
});
