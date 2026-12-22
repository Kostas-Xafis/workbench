/** Product analytics: a daily reading can come from several places. A visits import, for instance,
 * leaves account counts alone. Never store individual customer records or return source responses. */
import { getProject, type Db } from "./db";
import { addSource, projectFetch, trafficSettings } from "./sources";

const metrics = ["visits", "signups", "users", "paying", "trials", "revenue"] as const;
type Reading = { date: string; currency?: string } & Partial<Record<typeof metrics[number], number>>;
const dateAt = (offset: number) => new Date(Date.now() + offset * 864e5).toISOString().slice(0, 10);

export function recordAnalytics(db: Db, project: string, rows: unknown) {
	if (typeof project !== "string" || !getProject(db, project)) throw new Error("Choose a project.");
	if (!Array.isArray(rows) || !rows.length || rows.length > 3660) throw new Error("Supply between 1 and 3,660 daily readings.");
	const today = dateAt(0);
	const seen = new Set<string>();
	const old = db.query("SELECT * FROM analytics_days WHERE project = ? AND date = ?");
	const put = db.query(`INSERT INTO analytics_days (project, date, visits, signups, users, paying, trials, revenue, currency)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(project, date) DO UPDATE SET
		visits=excluded.visits, signups=excluded.signups, users=excluded.users, paying=excluded.paying,
		trials=excluded.trials, revenue=excluded.revenue, currency=excluded.currency`);
	db.transaction(() => {
		for (const [i, r] of rows.entries()) {
			const d = r?.date;
			if (typeof d !== "string" || !/^\d{4}-\d\d-\d\d$/.test(d) || !Number.isFinite(Date.parse(d)) ||
				new Date(d).toISOString().slice(0, 10) !== d || d > today)
				throw new Error(`Row ${i + 1} needs a real date through today (YYYY-MM-DD, UTC).`);
			if (seen.has(d)) throw new Error(`Two rows for ${d}. Combine them first.`);
			seen.add(d);
			if (Object.keys(r).some(k => !["date", "currency", ...metrics].includes(k)) || !metrics.some(k => r[k] != null))
				throw new Error(`${d} needs known metrics with at least one value.`);
			const prev = old.get(project, d) as Reading | null;
			const next: Reading = { ...prev, date: d };
			for (const k of metrics) {
				if (r[k] == null) continue;
				if (!Number.isFinite(r[k]) || r[k] < 0 || r[k] > Number.MAX_SAFE_INTEGER || (k !== "revenue" && !Number.isInteger(r[k])))
					throw new Error(`Invalid ${k} on ${d}.`);
				next[k] = r[k];
			}
			if (next.users != null && (next.paying ?? 0) + (next.trials ?? 0) > next.users)
				throw new Error(`Paying users and trials exceed total users on ${d}.`);
			if (r.revenue != null) {
				if (typeof r.currency !== "string" || !/^[A-Z]{3}$/.test(r.currency))
					throw new Error(`Revenue needs a currency such as EUR on ${d}.`);
				next.currency = r.currency;
			}
			if (prev && metrics.every(k => prev[k] === next[k]) && prev.currency === next.currency) continue;
			put.run(project, d, ...metrics.map(k => next[k] ?? null), next.currency ?? null);
		}
	})();
}

// A named aggregate feed, or the Users report's existing admin API. Only the server sees its user list.
function feeds(db: Db) {
	return db.query(`SELECT DISTINCT s.project, s.name FROM sources s JOIN projects p ON p.slug = s.project
		WHERE p.archived_at IS NULL AND (s.name IN ('analytics', 'cloudflare-visits') OR (s.name = 'admin' AND s.base_url LIKE '%/api/admin'
		AND EXISTS (SELECT 1 FROM reports WHERE project = s.project AND name = 'users')) )
		ORDER BY s.project, s.name`).all() as { project: string; name: string }[];
}

export function analyticsData(db: Db) {
	const today = dateAt(0);
	const rows = db.query("SELECT * FROM analytics_days WHERE date BETWEEN ? AND ? ORDER BY date").all(dateAt(-179), today);
	return { today, rows, feeds: feeds(db) };
}

/** Backfill signups among surviving accounts. A plan is known only at the time we read it.
 * A capped response would undercount paying users, so leave the last good reading intact. */
export function accountReadings(result: unknown): Reading[] {
	const { users, total } = (result ?? {}) as { users: { plan: string; createdAt: string }[]; total: number };
	if (!Array.isArray(users) || users.length !== total) throw new Error("Incomplete Users report.");
	const days = Array.from({ length: 180 }, (_, i) => ({ date: dateAt(i - 179), signups: 0 }));
	const byDay = new Map(days.map(d => [d.date, d]));
	let paying = 0, trials = 0;
	for (const user of users) {
		if (!["paid", "granted", "trial", "trialEnded", "free"].includes(user?.plan) || typeof user.createdAt !== "string")
			throw new Error("Unexpected Users report format.");
		const ms = Date.parse(user.createdAt.replace(/^(\d{4}-\d\d-\d\d) (\d\d:\d\d:\d\d)$/, "$1T$2Z"));
		if (!Number.isFinite(ms)) throw new Error("Invalid signup date in Users report.");
		const day = byDay.get(new Date(ms).toISOString().slice(0, 10));
		if (day) day.signups++;
		if (user.plan === "paid") paying++;
		if (user.plan === "trial") trials++;
	}
	Object.assign(days.at(-1)!, { users: total, paying, trials });
	return days;
}

export async function refreshAnalytics(db: Db) {
	const errors: { project: string; message: string }[] = [];
	for (const { project, name } of feeds(db)) {
		try {
			if (name === "cloudflare-visits") {
				const rows = await trafficReadings(trafficSettings(db, project));
				if (rows.length) recordAnalytics(db, project, rows);
				continue;
			}
			const accounts = name === "admin";
			const res = await projectFetch(db, project, name, accounts ? "/users" : "");
			if (!res.ok) throw new Error(res.status ? `HTTP ${res.status}` : "Source unreachable");
			recordAnalytics(db, project, accounts ? accountReadings(res.json) : res.json);
		} catch (e) {
			errors.push({ project, message: `${name} · ${(e as Error).message}` });
		}
	}
	return errors;
}

const graphql = "https://api.cloudflare.com/client/v4/graphql";
type TrafficSettings = { account: string; host: string; authorization: string };
async function trafficReadings({ account, host, authorization }: TrafficSettings): Promise<Reading[]> {
	if (!/^[a-f0-9]{32}$/i.test(account) || !/^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/i.test(host) || !authorization?.startsWith("Bearer "))
		throw new Error("Check the Cloudflare account ID, hostname and token.");
	const query = `{ viewer { accounts(filter: {accountTag: "${account}"}) {
		rumPageloadEventsAdaptiveGroups(limit: 30, filter: {date_geq: "${dateAt(-29)}", date_leq: "${dateAt(0)}", requestHost: "${host}"}) {
			dimensions { date } sum { visits }
		}
	} } }`;
	const response = await fetch(graphql, {
		method: "POST", headers: { authorization, "content-type": "application/json" },
		body: JSON.stringify({ query }), redirect: "error", signal: AbortSignal.timeout(20000),
	}).catch(() => { throw new Error("Couldn’t reach Cloudflare."); });
	if (!response.ok) throw new Error(`Cloudflare returned HTTP ${response.status}.`);
	type Day = { dimensions: { date: string }; sum: { visits: number } };
	const result = await response.json() as { errors?: unknown[]; data?: { viewer?: { accounts?: { rumPageloadEventsAdaptiveGroups: Day[] }[] } } };
	const groups = result.data?.viewer?.accounts?.[0]?.rumPageloadEventsAdaptiveGroups;
	if (result.errors?.length || !Array.isArray(groups)) throw new Error("Check the account and Account Analytics read permission.");
	// An absent day may mean the beacon wasn't installed. Only an explicit zero counts as a zero.
	return groups.map(g => ({ date: g.dimensions.date, visits: g.sum.visits }));
}

export async function connectTraffic(db: Db, project: string, input: { account: string; host: string; token: string }) {
	if (typeof project !== "string" || !getProject(db, project)) throw new Error("Choose a project.");
	if (!input || typeof input.token !== "string" || !input.token.trim()) throw new Error("Enter a Cloudflare token.");
	const account = String(input.account).trim(), host = String(input.host).toLowerCase().trim();
	const authorization = "Bearer " + input.token.trim();
	const rows = await trafficReadings({ account, host, authorization });
	db.transaction(() => {
		addSource(db, { project, name: "cloudflare-visits", base_url: graphql, write: false,
			headers: { Authorization: authorization, "X-WB-Account": account, "X-WB-Host": host } });
		if (rows.length) recordAnalytics(db, project, rows);
	})();
}
