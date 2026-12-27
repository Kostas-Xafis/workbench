/** Open an existing board view on demand. Only the desktop host handles login and navigation. */
import { existsSync, readFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { instanceId, localOrigin, nativeDatabase } from "./native-config";
import { syncFile } from "../src/sync";

// The host also checks this allowlist on first launch and on single-instance forwarding.
const patterns = readFileSync(join(import.meta.dir, "../src-tauri/src/routes.txt"), "utf8").trim().split(/\r?\n/);
const allowed = new RegExp(`^#(?:${patterns.join("|")})$`);
const builtHost = join(import.meta.dir, "../src-tauri/target/release/workbench-app");

export async function openBoard(route: string): Promise<void> {
	if (typeof route !== "string" || !allowed.test(route)) throw new Error("Unknown Workbench view.");
	const host = process.env.WB_NATIVE_HOST ?? builtHost;
	if (!isAbsolute(host)) throw new Error("WB_NATIVE_HOST must be an absolute executable path.");
	if (!existsSync(host)) throw new Error("Build the Workbench desktop host before opening this view.");

	const db = nativeDatabase();
	const env: NodeJS.ProcessEnv = { ...process.env, WB_APP_DB: db };
	// An explicit URL disables the host's built-in cloud login. Leave it unset for synced boards.
	if (!env.WB_APP_URL && env.WB_PORT && !existsSync(syncFile(db))) env.WB_APP_URL = `http://localhost:${env.WB_PORT}`;
	if (env.WB_APP_URL) env.WB_APP_URL = localOrigin(env.WB_APP_URL);
	else delete env.WB_APP_URL;
	// Never send a sandbox board's requests to a running instance for a different DB or port.
	env.WB_NATIVE_INSTANCE = instanceId(db, env.WB_APP_URL);

	const child = Bun.spawn([host, "--native-route", route], {
		env, stdin: "ignore", stdout: "ignore", stderr: "ignore",
	});
	// A second launch exits after forwarding. A new host lives independently of the native window.
	const status = await Promise.race([child.exited, Bun.sleep(300)]);
	child.unref();
	if (typeof status === "number" && status !== 0) throw new Error(`The Workbench desktop host exited (${status}).`);
}
