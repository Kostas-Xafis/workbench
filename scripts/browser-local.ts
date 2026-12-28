/** Standalone board only. Paired desktop sessions run the native helper. */
import { existsSync } from "node:fs";
import { readSync, syncFile } from "../src/sync";

const [mode, arg] = Bun.argv.slice(2);
if (mode === "--demo") {
	await import("./browser-demo");
} else if (mode === "--server" && (arg === undefined || arg === "--lan")) {
	const db = process.env.WB_DB;
	if (!db) throw new Error("Missing Workbench database.");
	if (existsSync(syncFile(db))) throw new Error("The selected board changed.");
	const { serve, exitWhenBoardMoves } = await import("../src/server");
	if (readSync(db) || existsSync(syncFile(db))) throw new Error("The selected board changed.");
	exitWhenBoardMoves(null);
	serve({ lan: arg === "--lan" });
	process.stdin.resume();
	process.stdin.on("end", () => process.exit(0));
} else {
	throw new Error("Select --demo or --server [--lan].");
}
