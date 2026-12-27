import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

// Resolve the same board path as the other desktop client.
export function nativeDatabase(env = process.env) {
	const home = env.HOME || homedir();
	const dev = join(home, "Projects/workbench/workbench.db");
	const data = env.XDG_DATA_HOME || join(home, ".local/share");
	return resolve(env.WB_APP_DB || env.WB_DB || (existsSync(dev) ? dev : join(data, "workbench/workbench.db")));
}

export function instanceId(db: string, url?: string) {
	return Bun.hash(JSON.stringify([db, url])).toString(16).padStart(16, "0");
}

export function localOrigin(address: string) {
	const url = new URL(address);
	if (url.protocol !== "http:" || !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)
		|| url.username || url.password || url.pathname !== "/" || url.search || url.hash)
		throw new Error("WB_APP_URL must point to a local Workbench server.");
	return url.origin;
}

export const packaged = import.meta.dir.startsWith("/$bunfs/");
export const binDir = packaged ? resolve(process.execPath, "..") : resolve(import.meta.dir, "../dist");
