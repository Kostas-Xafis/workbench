/**
 * Print a single read-only view of open work for the native desktop prototype.
 * The desktop only gets the fields it draws, over a pipe. Authentication stays here.
 */
import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { DB_PATH, listItems, type Item, type Status } from "../src/db";
import { cleanUrl, cloudFetch, readSync, syncFile } from "../src/sync";

const OPEN: Status[] = ["doing", "todo", "waiting"];
async function readItems(path: string): Promise<Item[]> {
	const cfg = readSync(path);
	if (cfg) {
		const res = await cloudFetch({ ...cfg, url: cleanUrl(cfg.url) }, "/api/items?status=" + OPEN.join(","), {
			signal: AbortSignal.timeout(15000), redirect: "error",
		});
		return await res.json() as Item[];
	}
	if (existsSync(syncFile(path))) throw new Error("Cannot read the cloud connection. Check the board's sync status.");
	// Do not run open() here. A viewer must never create a database, migrate it or run pending work.
	const db = new Database(path, { readonly: true, strict: true });
	try {
		return listItems(db, { status: OPEN });
	} finally {
		db.close();
	}
}

export async function nativeSnapshot(path = DB_PATH) {
	const rows = await readItems(path);
	const items = rows.filter((item) => OPEN.includes(item.status)).map(({ id, ref, project, title, body, kind, status, owner, priority }) => ({
		id, ref, project, title, body: body ?? "", kind, status, owner: owner === "agent" ? "agent" : "person", priority,
	}));
	return { items };
}

if (import.meta.main) {
	try {
		const snapshot = Buffer.from(JSON.stringify(await nativeSnapshot()));
		if (snapshot.length > 32 * 1024 * 1024) throw new Error("Open items exceed the native viewer's 32 MiB limit.");
		await Bun.write(Bun.stdout, snapshot);
	} catch (error) {
		console.error("Could not load open work.", (error as Error).message);
		process.exitCode = 1;
	}
}
