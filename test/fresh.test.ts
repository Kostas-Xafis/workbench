// Delta answers (src/fresh.ts withEtag, deltaOf), put back together by the page's own code (ui/core.js patched).
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DELTA, withEtag } from "../src/fresh";

const core = readFileSync(join(import.meta.dir, "../ui/core.js"), "utf8");
const src = core.match(/\nfunction patched\(old, d\) \{[\s\S]*?\n\}\n/)?.[0];
if (!src) throw new Error("ui/core.js has no function patched(old, d)");
const patched = new Function(`${src}; return patched;`)() as (old: unknown, d: unknown) => unknown;

/** A page that polls one address, as api() does: its last answer and ETag, and what each answer cost. */
function page(path = "/api/items", headers: Record<string, string> = {}) {
	let last: { tag: string; data: unknown } | null = null;
	return {
		async get(data: unknown) {
			const req = new Request(`http://board${path}`, { headers: { ...headers, ...(last ? { "if-none-match": last.tag } : {}), [DELTA]: last?.tag ?? "0" } });
			const res = await withEtag(req, Response.json(data));
			if (res.status === 304) return { kind: "same" as const, data: last!.data, bytes: 0 };
			const text = await res.text();
			const delta = res.headers.get(DELTA) === "1";
			const got = delta ? patched(last!.data, JSON.parse(text)) : JSON.parse(text);
			last = { tag: res.headers.get("etag")!, data: got };
			return { kind: delta ? ("delta" as const) : ("whole" as const), data: got, bytes: text.length, body: delta ? JSON.parse(text) : null, res };
		},
	};
}

const items = (n: number) => Array.from({ length: n }, (_, i) => ({ id: i + 1, ref: `r${i + 1}`, title: `Item number ${i + 1} with some words`, alive: false, notes: ["a", "b"] }));

describe("delta answers", () => {
	test("one changed element goes alone, and the page puts the same answer back together", async () => {
		const p = page();
		const a = items(200);
		const first = await p.get(a);
		expect(first.kind).toBe("whole");
		const b = a.map((x) => (x.id === 7 ? { ...x, alive: true } : x));
		const r = await p.get(b);
		expect(r.kind).toBe("delta");
		expect(r.body).toEqual({ set: [[7, b[6]]], del: [] });
		expect(r.data).toEqual(b);
		expect(r.res!.headers.get("cache-control")).toBe("no-store");
		// The unchanged elements are the very objects the page had.
		expect((r.data as unknown[])[0]).toBe((first.data as unknown[])[0]);
		expect((r.data as unknown[])[6]).not.toBe((first.data as unknown[])[6]);
		expect((await p.get(b)).kind).toBe("same");
	});

	test("added, removed and moved elements come with the order", async () => {
		const p = page();
		const a = items(100);
		await p.get(a);
		const b = [{ id: 999, ref: "new", title: "A new one", alive: true, notes: [] }, ...a.filter((x) => x.id !== 3 && x.id !== 50).reverse()];
		const r = await p.get(b);
		expect(r.kind).toBe("delta");
		expect(r.body.del).toEqual([3, 50]);
		expect(r.body.order).toHaveLength(b.length);
		expect(r.data).toEqual(b);
		// Removed only: no order, the old one without them.
		const c = b.filter((x) => x.id !== 10);
		const s = await p.get(c);
		expect(s.body).toEqual({ set: [], del: [10] });
		expect(s.data).toEqual(c);
	});

	test("an object answer goes by its keys", async () => {
		const p = page("/api/code");
		const a = Object.fromEntries(items(100).map((x) => [x.ref, { commits: [x.title], prs: [] }]));
		await p.get(a);
		const b = { ...a, r5: { commits: ["changed"], prs: [] }, zz: { commits: [], prs: [] } };
		delete (b as Record<string, unknown>).r9;
		const r = await p.get(b);
		expect(r.kind).toBe("delta");
		expect(r.data).toEqual(b);
		expect(Object.keys(r.data as object)).toEqual(Object.keys(b));
	});

	test("the whole answer when most of it changed, it's small, or it can't be keyed", async () => {
		const p = page();
		const a = items(100);
		await p.get(a);
		expect((await p.get(a.map((x) => ({ ...x, alive: true })))).kind).toBe("whole");
		const small = page("/api/settings");
		await small.get({ a: 1 });
		expect((await small.get({ a: 2 })).kind).toBe("whole");
		const dupes = page("/api/x");
		const d = [...items(100), { id: 1, ref: "again", title: "", alive: false, notes: [] }];
		await dupes.get(d);
		expect((await dupes.get(d.map((x, i) => (i === 3 ? { ...x, title: "x" } : x)))).kind).toBe("whole");
	});

	test("a compressed Usage report can be updated from its weak tag only on the same device and URL", async () => {
		const path = "/api/usage?fresh=1";
		const headers = { authorization: "Bearer one" };
		const report = { generated: 1, sessions: items(100), rows: [] };
		const first = await page(path, headers).get(report);
		const weak = "W/" + first.res!.headers.get("etag");
		const next = { ...report, generated: 2 };
		const read = (url: string, authorization: string) => withEtag(new Request("http://board" + url, {
			headers: { authorization, [DELTA]: weak, "if-none-match": weak },
		}), Response.json(next));
		expect((await read(path, "Bearer two")).headers.has(DELTA)).toBe(false);
		expect((await read("/api/usage", headers.authorization)).headers.has(DELTA)).toBe(false);
		const response = await read(path, headers.authorization);
		expect(response.headers.get(DELTA)).toBe("1");
		const delta = await response.json();
		expect(delta).toEqual({ set: [["generated", 2]], del: [] });
		expect(patched(first.data, delta)).toEqual(next);
	});

	test("another device can't build on this one's answer", async () => {
		const mine = page("/api/items", { authorization: "Bearer one" });
		const a = items(100);
		const first = await mine.get(a);
		const tag = first.res!.headers.get("etag")!;
		const req = new Request("http://board/api/items", { headers: { authorization: "Bearer two", [DELTA]: tag } });
		const res = await withEtag(req, Response.json(a.map((x) => (x.id === 2 ? { ...x, alive: true } : x))));
		expect(res.headers.get(DELTA)).toBeNull();
	});

	test("without the header, and for anything but a GET, nothing changes", async () => {
		const a = items(100);
		const res = await withEtag(new Request("http://board/api/items"), Response.json(a));
		expect(res.headers.get(DELTA)).toBeNull();
		expect(await res.json()).toEqual(a);
		const post = new Request("http://board/api/items", { method: "POST", headers: { [DELTA]: "0" }, body: "{}" });
		const out = await withEtag(post, Response.json(a));
		expect(out.headers.get("etag")).toBeNull();
	});
});
