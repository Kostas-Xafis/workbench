import { expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { reportCall } from "../scripts/native-reports";
import { NativeSession } from "../scripts/native-session";
import { open, addProject, addItem, publishReport } from "../src/db";

function fixture() {
	const requests: { path: string; method: string; body: unknown }[] = [];
	const opened: number[] = [];
	const call = (method: string, args: unknown[], report = 12) =>
		reportCall({ id: 12, project: "demo" }, { method, args, report }, async (path, method = "GET", body) => {
			requests.push({ path, method, body });
			if (path === "/api/links") return Response.json([{ project: "demo" }, { project: "" }, { project: "other" }]);
			if (path.startsWith("/api/items/")) return Response.json({ id: 22 });
			return Response.json([]);
		}, id => opened.push(id));
	return { call, requests, opened };
}

test("reports use fixed board routes, default to the report project and open items by reference", async () => {
	const { call, requests, opened } = fixture();
	await call("items", [{ status: "open", q: "a&b" }]);
	expect(requests[0].path).toBe("/api/items?project=demo&status=todo%2Cdoing%2Cwaiting&q=a%26b");
	expect(await call("links", [])).toEqual([{ project: "demo" }, { project: "" }]);
	expect(await call("links", ["*"])).toHaveLength(3);
	await call("open", ["wb-abcd"]);
	expect(opened).toEqual([22]);
	await call("trackers", ["*"]);
	expect(requests.at(-1)?.path).toBe("/api/trackers");
	await call("reports", []);
	expect(requests.at(-1)?.path).toBe("/api/reports?project=demo");
});

test("only the shown report may call its data source or update its state", async () => {
	const { call, requests } = fixture();
	await expect(call("fetch", ["metrics", "daily"], 13)).rejects.toThrow();
	await expect(call("stateClear", [], 13)).rejects.toThrow();
	await expect(call("stateSet", ["null"])).rejects.toThrow();
	await expect(call("stateSet", [JSON.stringify({ data: "x".repeat(262144) })])).rejects.toThrow();
	await expect(call("item", ["../secrets"])).rejects.toThrow();
	await expect(call("sharing", ["start"])).rejects.toThrow();
	await expect(call("constructor", [])).rejects.toThrow();
	expect(requests).toEqual([]);
	await call("fetch", ["metrics", "/daily", { query: { day: 1 } }]);
	await call("stateSet", ['{"a":1}']);
	await call("stateGet", []);
	await call("stateClear", []);
	expect(requests).toMatchObject([
		{ method: "POST", path: "/api/reports/12/fetch", body: { name: "metrics", path: "/daily", opts: { query: { day: 1 } } } },
		{ method: "PUT", path: "/api/reports/12/state", body: { a: 1 } },
		{ method: "GET", path: "/api/reports/12/state" },
		{ method: "DELETE", path: "/api/reports/12/state" },
	]);
});

// Explicit opt-in under Xvfb. No WebKit process during the normal server suite.
if (process.env.WB_TEST_NATIVE_REPORT_READER === "1") test("a sandboxed report reads real items, saves state and opens its selection", async () => {
	const home = mkdtempSync(join(process.env.WB_TEST_DIR!, "reports-"));
	const path = join(home, "live.db");
	const db = open(path);
	addProject(db, { slug: "demo", name: "Demo", path: home });
	const item = addItem(db, { project: "demo", title: "Test" });
	publishReport(db, { project: "demo", name: "view", html: "<h1>Older report</h1>" });
	const { id } = publishReport(db, { project: "demo", name: "view", html: `<!doctype html><h1>Demo</h1><script>
		(async () => {
			if (window.webkit?.messageHandlers?.reader) return;
			try { void parent.document; return; } catch {}
			const [item] = await wb.items({status: "open"});
			await wb.state.set({item: item.id, version: wb.report.version});
			const state = await wb.state.get();
			if (state.version === 2) await wb.open(state.item);
		})();
	</script>` });
	db.close();
	const port = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
	const url = `http://127.0.0.1:${port.port}`;
	port.stop(true);
	const out: Record<string, unknown>[] = [];
	const session = new NativeSession(msg => out.push(msg), {
		WB_APP_DB: path, WB_APP_URL: url, HOME: home, CODEX_HOME: home,
		CLAUDE_CONFIG_DIR: home, XDG_RUNTIME_DIR: home, PATH: process.env.PATH,
	});
	try {
		await session.start();
		await session.dispatch({ op: "report", tag: "reports:open", id });
		for (let n = 0; n < 180 && !out.some(m => m.tag === "reports:item" || m.ok === false); n++) await Bun.sleep(50);
		expect(out.at(-1)).toMatchObject({ type: "reply", tag: "reports:item", ok: true, data: { id: item } });
	} finally { session.close(); }
}, 18000);
