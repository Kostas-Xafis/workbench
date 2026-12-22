import { expect, test } from "bun:test";
import { accountReadings, analyticsData, connectTraffic, recordAnalytics, refreshAnalytics } from "../src/analytics";
import { addProject, publishReport, removeProject, updateProject } from "../src/db";
import { addSource, sourceFetch } from "../src/sources";
import { freshDb } from "./helpers";

const date = new Date().toISOString().slice(0, 10);
const yesterday = new Date(Date.now() - 864e5).toISOString().slice(0, 10);

test("per-project, per-day replacement leaves unrelated readings and real zeroes intact", () => {
	const db = freshDb();
	addProject(db, { slug: "two", name: "Two", path: "" });
	recordAnalytics(db, "demo", [{ date, visits: 6, users: 10, paying: 0, revenue: 10.99, currency: "EUR" }]);
	recordAnalytics(db, "two", [{ date, visits: 14 }]);
	for (let i = 0; i < 2; i++) recordAnalytics(db, "demo", [{ date, visits: 3, users: null }]);
	const data = analyticsData(db);
	expect(data.rows).toHaveLength(2);
	expect(data.rows).toContainEqual({ project: "demo", date, visits: 3, users: 10, paying: 0, trials: null, signups: null, revenue: 10.99, currency: "EUR" });
	expect(() => removeProject(db, "demo")).toThrow("analytics");
});

test("bad batches roll back, including conflicts with saved values", () => {
	const db = freshDb();
	recordAnalytics(db, "demo", [{ date, users: 8, paying: 3 }]);
	for (const bad of [{ date, trials: 6 }, { date, users: 1 }, { date, paying: -1 }, { date, visits: 1.5 },
		{ date, revenue: 123 }, { date, revenue: 0, currency: "x" }, { date, signups: "0" },
		{ date, email: "private" }, { date: "2025-02-29", users: 1 }, { date: "2999-01-01", users: 1 }, { date: yesterday, visits: 1 }]) {
		expect(() => recordAnalytics(db, "demo", [{ date: yesterday, visits: 8 }, bad])).toThrow();
		expect(analyticsData(db).rows).toHaveLength(1);
	}
	expect(() => recordAnalytics(db, "missing", [{ date, visits: 1 }])).toThrow();
});

test("the Users report gives signups in UTC, today's accounts and no personal data or invented historical plans", () => {
	const users = ["paid", "trial", "granted", "trialEnded", "free"].map((plan, i) => ({
		plan, createdAt: i === 0 ? yesterday + " 23:59:59" : date + "T00:00:00Z", email: "private",
	}));
	const rows = accountReadings({ total: users.length, users });
	expect(rows.at(-2)).toEqual({ date: yesterday, signups: 1 });
	expect(rows.at(-1)).toEqual({ date, users: 5, paying: 1, trials: 1, signups: 4 });
	expect(JSON.stringify(rows)).not.toContain("private");
	expect(() => accountReadings({ total: 5001, users })).toThrow("Incomplete");
	expect(() => accountReadings({ total: 1, users: [{ plan: "unknown" }] })).toThrow();
});

test("named feeds use only the right project's source and keep the last good data on failure", async () => {
	const db = freshDb();
	let failed = false;
	const hits: string[] = [];
	const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(req) {
		const path = new URL(req.url).pathname;
		hits.push(req.method + " " + path);
		if (failed) return new Response("private response", { status: 500 });
		if (path === "/api/admin/users") return Response.json({ total: 1, users: [{ plan: "paid", createdAt: date }] });
		return Response.json([{ date, visits: 3 }]);
	} });
	try {
		const base = `http://127.0.0.1:${server.port}`;
		addSource(db, { project: "demo", name: "admin", base_url: base + "/api/admin", write: true, headers: {} });
		expect(analyticsData(db).feeds).toEqual([]);
		publishReport(db, { project: "demo", name: "users", html: "<h1>Users</h1>" });
		addSource(db, { project: "demo", name: "analytics", base_url: base + "/daily", write: false, headers: {} });
		expect(await refreshAnalytics(db)).toEqual([]);
		expect(hits).toEqual(["GET /api/admin/users", "GET /daily"]);
		expect(analyticsData(db).rows.at(-1)).toMatchObject({ users: 1, visits: 3, paying: 1 });
		failed = true;
		expect(await refreshAnalytics(db)).toEqual([{ project: "demo", message: "admin · HTTP 500" }, { project: "demo", message: "analytics · HTTP 500" }]);
		expect(analyticsData(db).rows.at(-1)).toMatchObject({ users: 1, visits: 3 });
		updateProject(db, "demo", { archived: true });
		expect(analyticsData(db).feeds).toEqual([]);
	} finally { server.stop(true); }
});

test("Cloudflare reads the chosen host, seals the credential and refuses unrelated report calls", async () => {
	const db = freshDb();
	const original = globalThis.fetch;
	const requests: Request[] = [];
	const input = { account: "b".repeat(32), host: "app.example.com", token: "secret-value" };
	try {
		globalThis.fetch = (async (url, init) => {
			requests.push(new Request(url, init));
			return Response.json({ data: { viewer: { accounts: [{ rumPageloadEventsAdaptiveGroups: [
				{ dimensions: { date }, sum: { visits: 0 } },
			] }] } } });
		}) as typeof fetch;
		await expect(connectTraffic(db, "demo", { ...input, host: 'invalid"host' })).rejects.toThrow();
		expect(requests).toHaveLength(0);
		await connectTraffic(db, "demo", input);
		expect(await refreshAnalytics(db)).toEqual([]);
		expect(requests).toHaveLength(2);
		for (const req of requests) {
			expect(req.url).toBe("https://api.cloudflare.com/client/v4/graphql");
			expect(req.headers.get("authorization")).toBe("Bearer secret-value");
			expect((await req.json()).query).toContain('requestHost: "app.example.com"');
		}
		expect(analyticsData(db).rows.at(-1)).toMatchObject({ visits: 0, users: null });
		expect(JSON.stringify(analyticsData(db))).not.toContain(input.token);
		expect(JSON.stringify(db.query("SELECT * FROM sources").all())).not.toContain(input.token);
		const report = publishReport(db, { project: "demo", name: "other", html: "other" });
		expect((await sourceFetch(db, report.id, "cloudflare-visits", "")).ok).toBe(false);
		expect(requests).toHaveLength(2);
	} finally { globalThis.fetch = original; }
});

// Exercise the same browser functions as the dashboard, without loading the DOM (as in kept.test.ts).
test("dashboard compares like-for-like projects, sums flows and keeps only the last snapshot per project", async () => {
	const js = await Bun.file(new URL("../ui/analytics.js", import.meta.url)).text();
	const { summarize, total, csvRows } = new Function(
		js.slice(js.indexOf("const labels ="), js.indexOf("const int =")) +
		js.slice(js.indexOf("function summarize("), js.indexOf("function render(")) +
		js.slice(js.indexOf("function csvRows("), js.indexOf("const dialog =")) +
		"return {summarize,total,csvRows};",
	)();
	const rows = csvRows("date,users,paying,visits,revenue,currency\n2026-01-01,10,2,12,100,USD\n2026-01-02,15,3,8,7.50,EUR");
	const days = ["2026-01-01", "2026-01-02"];
	const now = summarize(rows, days, "EUR");
	expect(now.users.value).toBe(15);
	expect(now.paying.value).toBe(3);
	expect(now.visits).toMatchObject({ value: 20, full: true });
	expect(now.revenue).toMatchObject({ value: 7.5, full: false });
	expect(now.trials.value).toBeNull();
	const before = summarize(rows.slice(0, 1), days, "EUR");
	expect(total([{ now, before }], "visits").previous).toBeNull();
	expect(total([{ now, before: now }], "visits").previous).toBe(20);
	expect(total([{ now, before: now }, { now: before, before: now }], "paying")).toMatchObject({ value: 5, previous: null, count: 2 });
	expect(() => csvRows("date,visits\n2026-01-01,ten")).toThrow();
});
