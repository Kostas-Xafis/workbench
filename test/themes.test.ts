import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { withBridge } from "../src/reports";

const page = readFileSync(new URL("../ui/index.html", import.meta.url), "utf8");
const bootstrap = new Function("document", "localStorage", "matchMedia", page.match(/<script>([\s\S]*?)<\/script>/)![1]);
function initialLook(theme: string, palette: string, dark: boolean) {
	const dataset = {};
	const prefs = new Map([["wb.pref.look.theme", JSON.stringify(theme)], ["wb.pref.look.palette", JSON.stringify(palette)]]);
	bootstrap({ documentElement: { dataset, classList: { add() {} } } }, { getItem: (key: string) => prefs.get(key) }, () => ({ matches: dark }));
	return dataset;
}

test("before the first paint, a palette and the light/dark preference are independent", () => {
	for (const palette of ["tide", "dune", "iris"]) {
		expect(initialLook("system", palette, true)).toEqual({ palette, tone: "dark" });
		expect(initialLook("dark", palette, false)).toEqual({ palette, tone: "dark", theme: "dark" });
		expect(initialLook("light", palette, true)).toEqual({ palette, tone: "light", theme: "light" });
	}
	expect(initialLook("system", "classic", false)).toEqual({ tone: "light" });
	expect(initialLook("invalid", "invalid", true)).toEqual({ tone: "dark" });
});

test("reports receive their colors at load and on changes, and reject malformed overrides", () => {
	const html = withBridge("<head></head>", { id: 1, project: "demo", name: "x", title: "Test" }, 1);
	const bridge = new Function("window", "parent", "location", "document", "matchMedia", "addEventListener", html.match(/<script>([\s\S]*?)<\/script>/)![1]);
	const style = { textContent: "" };
	const root = { dataset: {} as Record<string, string>, toggleAttribute() {} };
	const doc = { documentElement: root, getElementById: () => style, styleSheets: [], querySelectorAll: () => [] };
	const parent = {};
	const colors = "f0f7f6.fcfffe.112e34.46666c.cbdedb.e0efed.006c69";
	let update: (colors?: string) => void;
	bridge({}, parent, { search: "?wbcolors=" + colors }, doc, () => ({ addEventListener() {} }), (name: string, fn: (event: unknown) => void) => {
		if (name === "message") update = (colors) => fn({ source: parent, data: { wb: 1, event: "theme", theme: "dark", colors } });
	});
	expect(style.textContent).toContain("--wb-bg:#f0f7f6");
	expect(style.textContent).toContain("--wb-accent:#006c69");
	update!(colors.replace("006c69", "5de0cb"));
	expect(root.dataset.wbTheme).toBe("dark");
	expect(style.textContent).toContain("--wb-accent:#5de0cb");
	update!();
	expect(style.textContent).toBe("");
	update!(colors.replace("006c69", "red;background:red"));
	expect(style.textContent).toBe("");
});
