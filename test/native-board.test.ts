import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { nativeSnapshot } from "../scripts/native-board";
import { addItem, addProject, open } from "../src/db";
import { syncFile } from "../src/sync";

const newPath = () => join(mkdtempSync(join(process.env.WB_TEST_DIR!, "native-")), "test.db");

test("the native viewer opens an existing database read-only and sends only visible fields", async () => {
	const path = newPath();
	const db = open(path);
	try {
		addProject(db, { slug: "demo", name: "Demo", path: "." });
		addItem(db, { project: "demo", title: "Complete", status: "done" });
		const id = addItem(db, { project: "demo", title: "Open", body: "Description", branch: "secret-branch", priority: 1 });
		const { items } = await nativeSnapshot(path);
		expect(items).toEqual([{
			id, ref: expect.any(String), project: "demo", title: "Open", body: "Description", kind: "task",
			owner: "agent", status: "todo", priority: 1,
		}]);
	} finally {
		db.close();
	}
	const missing = newPath();
	await expect(nativeSnapshot(missing)).rejects.toThrow();
	expect(existsSync(missing)).toBe(false);
});

test("a cloud viewer uses the paired API and never falls back to local data", async () => {
	const path = newPath();
	const server = Bun.serve({
		hostname: "127.0.0.1", port: 0,
		fetch(req) {
			if (req.headers.get("authorization") !== "Bearer test-only") return new Response(null, { status: 403 });
			if (!req.url.endsWith("/api/items?status=doing,todo,waiting")) return new Response(null, { status: 404 });
			return Response.json([{ id: 2, ref: "abcd", project: "demo", status: "doing", kind: "task",
				title: "Εργασία", owner: "agent", body: "A", priority: 2, session: "hidden" }]);
		},
	});
	try {
		writeFileSync(syncFile(path), JSON.stringify({ url: server.url.origin, token: "test-only" }));
		const { items } = await nativeSnapshot(path);
		expect(items[0].title).toBe("Εργασία");
		expect(items[0]).not.toHaveProperty("session");
		writeFileSync(syncFile(path), JSON.stringify({ url: server.url.origin, token: "invalid" }));
		await expect(nativeSnapshot(path)).rejects.toThrow("403");
		writeFileSync(syncFile(path), "{");
		await expect(nativeSnapshot(path)).rejects.toThrow("cloud connection");
		expect(existsSync(path)).toBe(false);
	} finally {
		server.stop(true);
	}
});
