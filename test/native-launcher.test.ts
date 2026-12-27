import { expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { syncFile } from "../src/sync";

if (process.platform === "linux") test("wb open honors the installed Linux native shortcut without opening a board", async () => {
	const dir = mkdtempSync(join(process.env.WB_TEST_DIR!, "launch-"));
	const db = join(dir, "test.db");
	const file = join(dir, "applications", "workbench-native.desktop");
	mkdirSync(join(dir, "applications"));
	writeFileSync(file, "[Desktop Entry]\nX-Workbench-Native=true\n");
	const launch = join(dir, "gtk-launch");
	writeFileSync(launch, '#!/bin/sh\necho "$1" >> "$HOME/launched"\n');
	chmodSync(launch, 0o700);
	for (const paired of [false, true]) {
		if (paired) writeFileSync(syncFile(db), JSON.stringify({ url: "http://127.0.0.1:1", token: "test" }));
		const proc = Bun.spawn([process.execPath, join(import.meta.dir, "../src/wb.ts"), "open"], {
			env: { HOME: dir, XDG_DATA_HOME: dir, WB_DB: db, PATH: dir }, stderr: "inherit",
		});
		expect(await proc.exited).toBe(0);
		expect(existsSync(db)).toBe(false);
	}
	expect(readFileSync(join(dir, "launched"), "utf8")).toBe("workbench-native\nworkbench-native\n");
});
