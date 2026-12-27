import { expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openBoard } from "../scripts/native-open";

test("the native handoff only accepts exact board routes", async () => {
	for (const route of [
		"https://example.org", "//example.org", "javascript:void(0)", "--help", "#unknown", "#inbox\n",
		"#settings/other", "#project/../", "#agents?cmd=1", "#item/%2e%2e", "#vault';alert(1)", "#report/a",
	]) await expect(openBoard(route)).rejects.toThrow("Unknown Workbench view");
});

test("one argument selects an existing view on the same board", async () => {
	const dir = mkdtempSync(join(tmpdir(), "wb-native-open-"));
	const host = join(dir, "host with spaces");
	const db = join(dir, "demo.db");
	const out = join(dir, "received");
	const vars = ["WB_NATIVE_HOST", "WB_APP_URL", "WB_APP_DB", "WB_DB", "WB_PORT", "OUTPUT"];
	const before = new Map(vars.map((k) => [k, process.env[k]]));
	try {
		writeFileSync(host, `#!/bin/sh
printf "%s\\n" "$#" "$1" "$2" "$WB_APP_DB" "$WB_APP_URL" "$WB_NATIVE_INSTANCE" > "$OUTPUT"
`);
		chmodSync(host, 0o700);
		Object.assign(process.env, { WB_NATIVE_HOST: host, WB_DB: db, WB_PORT: "5188", OUTPUT: out });
		delete process.env.WB_APP_DB;
		delete process.env.WB_APP_URL;
		const received = async () => (await Bun.file(out).text()).split("\n");
		for (const route of [
			"#inbox", "#agents", "#project/my-app", "#project/my-app/goal/3", "#settings/notify", "#settings",
			"#item/wb-k3f9", "#jobs", "#report/34/v2", "#rulings/my-app", "#usage", "#vault", "#analytics",
			"#welcome", "#check/k3f9/2", "#catchup", "#goal/1",
		]) {
			await openBoard(route);
			expect((await received()).slice(0, 5)).toEqual(["2", "--native-route", route, db, "http://localhost:5188"]);
		}
		const first = (await received())[5];
		expect(first).toMatch(/^[a-f0-9]{16}$/);
		writeFileSync(db + ".sync.json", "{}");
		await openBoard("#jobs");
		expect((await received())[4]).toBe("");
		expect((await received())[5]).not.toBe(first);
		process.env.WB_APP_URL = "https://example.org";
		await expect(openBoard("#jobs")).rejects.toThrow("local Workbench");
		process.env.WB_NATIVE_HOST = "workbench-app";
		await expect(openBoard("#jobs")).rejects.toThrow("absolute");
		process.env.WB_NATIVE_HOST = join(dir, "missing");
		await expect(openBoard("#jobs")).rejects.toThrow("Build");
	} finally {
		for (const [k, value] of before) {
			if (value === undefined) delete process.env[k];
			else process.env[k] = value;
		}
		rmSync(dir, { recursive: true, force: true });
	}
});
