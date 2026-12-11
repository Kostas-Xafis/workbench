/**
 * This computer's project folders while it syncs (folders.ts, sync.ts). The cloud board's projects name the board's
 * folders; this computer works out its own: the helper (helper.ts) every few minutes, `wb` and `wb mcp` from what the
 * helper last found (a file next to the database), or by asking the cloud board when that's old or missing.
 */
import { DB_PATH } from "./db";
import { originOf, placesFor, readFolderCache, useFolders, within, writeFolderCache, type Place } from "./folders";
import { cloudFetch, type SyncConfig } from "./sync";

/** A project as GET /api/projects gives it: `here` is the folder set by hand for this computer (a board from before has none). */
export type CloudProject = { slug: string; path?: string; remote?: string; here?: string };

/** The cloud board's projects, with this computer's folders set by hand. */
export async function cloudProjects(cfg: SyncConfig): Promise<CloudProject[]> {
	const res = await cloudFetch(cfg, "/api/projects");
	return (await res.json()) as CloudProject[];
}

/** This computer's folders for the cloud board's projects, found now, and kept for `wb` (writeFolderCache). */
export function findHere(list: CloudProject[], dbPath = DB_PATH): Place[] {
	const places = placesFor(list.map((p) => ({ slug: p.slug, path: p.path ?? "", remote: p.remote ?? "", here: p.here ?? "" })));
	writeFolderCache(dbPath, places);
	return places;
}

/** toLocal and toBoard go by them. */
export const useHere = (places: Place[]) => useFolders(places.filter((p) => p.exists).map((p) => ({ path: p.path, folder: p.folder })));

/** The remotes of the folders this computer has, for the cloud board to record (folders.ts noteFound). */
export function remotesOf(places: Place[]): Record<string, string> {
	const out: Record<string, string> = {};
	for (const p of places) {
		if (!p.exists) continue;
		const r = originOf(p.folder);
		if (r) out[p.slug] = r;
	}
	return out;
}

/**
 * For `wb` and `wb mcp` while this computer syncs: this computer's folders, from what the helper last found when it's
 * fresh and knows `dir` (the folder `wb` runs in), else from the cloud board now (a project added or a folder set
 * since). A cloud board that can't be reached leaves the board's folders as they are.
 */
export async function useSyncedFolders(cfg: SyncConfig, o: { dir?: string; fresh?: boolean; dbPath?: string } = {}): Promise<void> {
	const dbPath = o.dbPath ?? DB_PATH;
	let places = o.fresh ? null : readFolderCache(dbPath);
	if (places && o.dir && !places.some((p) => within(o.dir!, p.folder) || within(o.dir!, p.path))) places = null;
	if (!places)
		try {
			places = findHere(await cloudProjects(cfg), dbPath);
		} catch {
			places = [];
		}
	useHere(places);
}
