/**
 * Organizations: the GitHub model, your own projects and the organizations you work for on one board. An organization
 * is a name and a place in the board's order; a project is in one (`projects.org`, its slug) or in none, which the
 * board calls Personal ('' in the data). The owner sees every organization; a member (people.ts) sees only the ones
 * they're given (people_orgs), and never Personal. Removing one puts its projects back in Personal and takes it from
 * every member.
 *
 * Before organizations, a board had one name (the setting `org`). The first open of the database after the update
 * makes it an organization of its own, with no projects in it, and clears the setting (migrateOrgSetting).
 */
import type { Db } from "./db";

export type Org = { slug: string; name: string; sort: number };
export type OrgInfo = Org & { projects: string[] };

/** What `wb org move <project> personal` takes for no organization; no organization may be called that. */
export const PERSONAL = "personal";
export const ORG_NAME_MAX = 60;

export function createOrgTables(db: Db) {
	db.run(`CREATE TABLE IF NOT EXISTS orgs (
		slug TEXT PRIMARY KEY,
		name TEXT NOT NULL,
		sort INTEGER NOT NULL DEFAULT 0
	)`);
	migrateOrgSetting(db);
}

/**
 * The old board-wide name (the `org` setting, read raw: settings.ts may not know the key one day) becomes an
 * organization when the board has none yet, with no projects moved into it. Either way the setting is cleared: an
 * older app that writes it again on a board that has organizations gets it cleared at the next open.
 */
function migrateOrgSetting(db: Db) {
	const row = db.query("SELECT value FROM settings WHERE key = 'org'").get() as { value: string } | null;
	if (!row) return;
	let name = "";
	try {
		name = String(JSON.parse(row.value) ?? "").trim();
	} catch {}
	db.transaction(() => {
		if (name && !listOrgs(db).length) {
			try {
				addOrg(db, name);
			} catch {}
		}
		db.run("DELETE FROM settings WHERE key = 'org'");
	})();
}

export const orgSlug = (name: string) =>
	name
		.normalize("NFKD")
		.replace(/[̀-ͯ]/g, "")
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 40)
		.replace(/-+$/, "");

function cleanName(name: unknown) {
	const s = String(name ?? "").trim().replace(/\s+/g, " ");
	if (!s) throw new Error("the organization needs a name");
	if (s.length > ORG_NAME_MAX) throw new Error(`an organization's name is at most ${ORG_NAME_MAX} characters`);
	return s;
}

/** In the board's order. */
export function listOrgs(db: Db): Org[] {
	return db.query("SELECT slug, name, sort FROM orgs ORDER BY sort, name COLLATE NOCASE").all() as Org[];
}

/** Each organization with its projects' slugs, in the board's project order (archived ones too). */
export function orgsWithProjects(db: Db): OrgInfo[] {
	const rows = db.query("SELECT slug, org FROM projects WHERE org != '' ORDER BY sort, name COLLATE NOCASE").all() as { slug: string; org: string }[];
	return listOrgs(db).map((o) => ({ ...o, projects: rows.filter((r) => r.org === o.slug).map((r) => r.slug) }));
}

export function getOrg(db: Db, slug: string): Org | undefined {
	return (db.query("SELECT slug, name, sort FROM orgs WHERE slug = ?").get(slug) as Org | null) ?? undefined;
}

/** An organization named on the command line: its slug, or its name in any case. */
export function findOrg(db: Db, ref: string): Org | undefined {
	const s = String(ref ?? "").trim();
	return getOrg(db, s.toLowerCase()) ?? listOrgs(db).find((o) => o.name.toLowerCase() === s.toLowerCase());
}

/** A new organization at the end of the order. Its slug comes from its name and never changes. */
export function addOrg(db: Db, name: unknown): Org {
	const n = cleanName(name);
	const slug = orgSlug(n);
	if (!slug) throw new Error("the organization's name needs a letter or a digit");
	if (slug === PERSONAL) throw new Error("Personal is where projects in no organization are: pick another name");
	const same = getOrg(db, slug);
	if (same) throw new Error(`there is already an organization "${same.name}"`);
	db.query("INSERT INTO orgs (slug, name, sort) VALUES (?, ?, (SELECT COALESCE(MAX(sort), 0) + 1 FROM orgs))").run(slug, n);
	return getOrg(db, slug)!;
}

function known(db: Db, slug: string): Org {
	const o = getOrg(db, slug);
	if (!o) throw new Error(`no organization "${slug}"`);
	return o;
}

/** A new name; the slug stays, as projects point at it. */
export function renameOrg(db: Db, slug: string, name: unknown): Org {
	known(db, slug);
	const n = cleanName(name);
	const clash = listOrgs(db).find((o) => o.slug !== slug && o.name.toLowerCase() === n.toLowerCase());
	if (clash) throw new Error(`there is already an organization "${clash.name}"`);
	db.query("UPDATE orgs SET name = ? WHERE slug = ?").run(n, slug);
	return getOrg(db, slug)!;
}

/** The order, as a list of slugs; any left out keep their place after these. */
export function setOrgOrder(db: Db, slugs: string[]) {
	const all = listOrgs(db).map((o) => o.slug);
	const order = [...new Set(slugs.map(String))].filter((s) => all.includes(s));
	const set = db.query("UPDATE orgs SET sort = ? WHERE slug = ?");
	db.transaction(() => [...order, ...all.filter((s) => !order.includes(s))].forEach((s, i) => set.run(i + 1, s)))();
}

/** Removes it; its projects go back to Personal, never anywhere else. Returns how many moved. */
export function removeOrg(db: Db, slug: string): number {
	known(db, slug);
	let moved = 0;
	db.transaction(() => {
		moved = db.query("UPDATE projects SET org = '' WHERE org = ?").run(slug).changes;
		// Out of every member's organizations (people.ts): its projects are Personal now, which members never see.
		db.query("DELETE FROM people_orgs WHERE org = ?").run(slug);
		db.query("DELETE FROM orgs WHERE slug = ?").run(slug);
	})();
	return moved;
}

/** The value `projects.org` takes: '' (or "personal") for Personal, else an organization that exists. */
export function checkOrg(db: Db, org: unknown): string {
	const s = String(org ?? "").trim().toLowerCase();
	if (!s || s === PERSONAL) return "";
	if (!getOrg(db, s)) throw new Error(`no organization "${String(org)}" (wb org lists them)`);
	return s;
}

/**
 * What `/api/pair` names to a device being added: the organization, when the board is one organization's alone
 * (exactly one, and no active project outside it); otherwise '' and the page says "Workbench".
 */
export function pairOrgName(db: Db): string {
	const orgs = listOrgs(db);
	if (orgs.length !== 1) return "";
	const personal = (db.query("SELECT COUNT(*) AS n FROM projects WHERE archived_at IS NULL AND org != ?").get(orgs[0].slug) as { n: number }).n;
	return personal ? "" : orgs[0].name;
}

/** `wb org`: each organization with its projects, then Personal. */
export function orgsText(db: Db): string {
	const projects = db.query("SELECT slug, name, org, archived_at FROM projects ORDER BY sort, name COLLATE NOCASE").all() as {
		slug: string;
		name: string;
		org: string;
		archived_at: string | null;
	}[];
	const orgs = listOrgs(db);
	const slugs = new Set(orgs.map((o) => o.slug));
	const row = (p: (typeof projects)[number]) => `  ${p.slug.padEnd(14)} ${p.name}${p.archived_at ? "  (archived)" : ""}`;
	const block = (title: string, list: typeof projects) => [title, ...(list.length ? list.map(row) : ["  (no projects)"])].join("\n");
	const out = orgs.map((o) => {
		const list = projects.filter((p) => p.org === o.slug);
		return block(`${o.name} (${o.slug}) · ${list.length} project${list.length === 1 ? "" : "s"}`, list);
	});
	const personal = projects.filter((p) => !slugs.has(p.org));
	if (!orgs.length) out.push("no organizations: wb org add \"Acme Press\" makes one");
	out.push(block(`Personal · ${personal.length} project${personal.length === 1 ? "" : "s"}`, personal));
	return out.join("\n\n");
}
