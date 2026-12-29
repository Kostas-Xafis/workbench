// What the page keeps in the browser for its next open (ui/kept.js): which addresses, and when it may be used.
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const ui = (name: string) => readFileSync(join(import.meta.dir, "../ui", name), "utf8");
const kept = ui("kept.js");
const between = (from: string, to: string) => {
	const a = kept.indexOf(from), b = kept.indexOf(to, a);
	if (a < 0 || b < 0) throw new Error(`ui/kept.js has no "${from}" … "${to}"`);
	return kept.slice(a, b);
};
const { KEEP, keptKey, keptRecord, keptWhole, keptFits, keptFor } = new Function(`
	const parseTime = (s) => new Date(s.replace(" ", "T") + "Z");
	${between("const KEEP_DAYS", "const KEEP_WAIT")}
	${between("const keptProjects", "const keep = {")}
	${between("/** The key an address is kept under", "/* ---------- The browser's database")}
	return { KEEP, keptKey, keptRecord, keptWhole, keptFits, keptFor };`)();

const DAY = 86400e3;
const record = (path: string, data: unknown, tag = '"t"') => keptRecord(keptKey(path), path, { tag, data });
const records = (...list: { key: string }[]) => new Map(list.map((r) => [r.key, r]));

describe("what's kept", () => {
	test("the part of an address that changes from open to open doesn't make another record", () => {
		expect(keptKey("/api/items?bodies=open&view=board")).toBe("/api/items?bodies=open&view=board");
		expect(keptKey("/api/items?bodies=open&view=board&project=isokratis")).toBe(keptKey("/api/items?bodies=open&view=board&project=workbench"));
		expect(keptKey("/api/agents?project=*&since=2026-12-21T00%3A00%3A00.000Z")).toBe("/api/agents?project=*&since=*");
		expect(keptKey("/api/agents?since=2026-12-21T00%3A00%3A00.000Z")).toBe("/api/agents?since=*");
	});

	test("only what the opening draws from: no secrets, no usage, nothing opened one by one", () => {
		for (const path of ["/api/vault", "/api/usage", "/api/analytics", "/api/usage?fresh=1", "/api/sources", "/api/jobs", "/api/items", "/api/items/12", "/api/devices",
			"/api/push", "/api/settings/privacy", "/api/data", "/api/search?q=x", "/api/trackers/3", "/api/reports/1/state", "/api/shares", "constructor"])
			expect(keptKey(path)).toBe("");
	});

	test("each line names an address the page still asks for, and a loader it still has", () => {
		const page = readdirSync(join(import.meta.dir, "../ui")).filter((n) => n.endsWith(".js") && n !== "kept.js").map(ui).join("\n");
		const missing: string[] = [];
		for (const [key, again] of Object.entries(KEEP)) {
			const path = key.split("?")[0];
			if (!new RegExp(`api\\(["\`]${path}["\`?$]`).test(page)) missing.push(key);
			for (const [, name] of String(again).matchAll(/(\w+)\(\)/g)) if (!page.includes(`function ${name}(`)) missing.push(name);
		}
		expect(missing).toEqual([]);
		expect(ui("inbox.js").includes("ib.agentsAt")).toBe(true);
	});

	test("a tracker's command stays out, and its list is asked for whole", () => {
		const r = record("/api/trackers", [{ id: 1, title: "Uploads", command: "curl -H 'Authorization: x'" }]);
		expect(JSON.stringify(r)).not.toContain("Authorization");
		expect(r.tag).toBe("");
		expect(keptWhole(r)).toBe(true);
	});
});

describe("when it's used", () => {
	const now = { who: "kostas|||", files: "/ui/core.js?v=1", at: 100 * DAY };
	test("only for the same person and scripts, and for two weeks", () => {
		expect(keptFits({ ...now, at: now.at - DAY }, now)).toBe(true);
		expect(keptFits({ ...now, at: now.at - 14 * DAY }, now)).toBe(false);
		expect(keptFits({ ...now, at: now.at + DAY }, now)).toBe(false);
		expect(keptFits({ ...now, who: "maria|1||" }, now)).toBe(false);
		expect(keptFits({ ...now, files: "/ui/core.js?v=2" }, now)).toBe(false);
		expect(keptFits(undefined, now)).toBe(false);
		expect(keptFits({ who: now.who, files: now.files }, now)).toBe(false);
	});

	test("a record that isn't whole is as good as none", () => {
		const good = record("/api/projects", [{ slug: "a" }, { slug: "b" }]);
		expect(keptWhole(good)).toBe(true);
		for (const bad of [null, 7, {}, { ...good, data: null }, { ...good, data: "text" }, { ...good, data: [{ slug: "a" }] }, { ...good, data: [{ slug: "a" }, null] }, { ...good, tag: undefined },
			{ ...good, path: "/api/links" }, { ...good, key: "/api/vault", path: "/api/vault" }, { ...good, key: "", path: "/api/vault" }])
			expect(keptWhole(bad)).toBe(false);
		const queue = record("/api/queue", { items: [{ id: 1 }], team: false });
		expect(keptWhole(queue)).toBe(true);
		for (const data of [{}, { items: 5, team: false }, { items: [], team: false }, { items: [{ id: 1 }] }]) expect(keptWhole({ ...queue, data })).toBe(false);
	});
});

describe("what's drawn for an address", () => {
	const all = record("/api/items?bodies=open&view=board", [{ id: 1, project: "a" }, { id: 2, project: "b c" }, { id: 3, project: "a" }]);

	test("its own record, the very same object", () => {
		expect(keptFor("/api/items?bodies=open&view=board", records(all))).toBe(all.data);
		expect(keptFor("/api/links", records(all))).toBeUndefined();
	});

	test("one project's items, from every project's when its own weren't kept or are older", () => {
		const other = { ...record("/api/items?bodies=open&view=board&project=a", [{ id: 1, project: "a" }]), seen: 5 };
		const every = (seen: number) => records({ ...all, seen }, other);
		expect(keptFor("/api/items?bodies=open&view=board&project=b%20c", every(4))).toEqual([{ id: 2, project: "b c" }]);
		expect(keptFor("/api/items?bodies=open&view=board&project=a", every(4))).toBe(other.data);
		expect(keptFor("/api/items?bodies=open&view=board&project=a", every(6))).toEqual([{ id: 1, project: "a" }, { id: 3, project: "a" }]);
		expect(keptFor("/api/items?bodies=open&view=board&project=a", records(other))).toBe(other.data);
		expect(keptFor("/api/items?bodies=open&view=board&project=a", records())).toBeUndefined();
	});

	test("the Agents place since a later visit: the same lanes, and only what finished since then", () => {
		const at = (since: string) => `/api/agents?project=*&since=${encodeURIComponent(since)}`;
		const data = { running: [{ item: { id: 1 } }], finished: [{ done_at: "2026-12-21 10:00:00" }, { done_at: "2026-12-20 10:00:00" }], counts: { running: 1, finished: 2 } };
		const r = records(record(at("2026-12-20T00:00:00.000Z"), data));
		const got = keptFor(at("2026-12-21T00:00:00.000Z"), r);
		expect(got.running).toBe(data.running);
		expect(got.finished).toHaveLength(1);
		expect(got.counts).toEqual({ running: 1, finished: 1 });
		expect(data.finished).toHaveLength(2);
	});

	test("the Inbox's count of what finished is for one visit: not shown for another", () => {
		const r = records(record("/api/agents?since=2026-12-20T00%3A00%3A00.000Z", { finished: [], counts: {} }));
		expect(keptFor("/api/agents?since=2026-12-21T00%3A00%3A00.000Z", r)).toBeUndefined();
	});
});
