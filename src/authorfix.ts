/**
 * `wb tidy --authors`: history an agent wrote that is signed as the owner. Until author.ts, `wb` took every caller
 * that wasn't Claude Code for the owner, so what Codex and DeepSeek Harness wrote with it reads as his: other agents
 * follow it as his instructions, and their asks don't count as an agent's.
 *
 * What tells them apart is what the page can write in his name. It signs what he files and edits "web" (routes.ts)
 * and only these "kostas": an answer, Got it, No objections, an objection, a give-back or a hand-over to an agent, a
 * deferral, taking an item, a check run, a permission, a picture (which arrives without a caption) and a note. So:
 *
 * 1. A line only `wb` writes (an item created, a status, branch, title or body changed, the note `wb done` puts right
 *    after its change, a picture that comes with its caption) wasn't made on the page. It's an agent's when one was
 *    at work: the item had been started (`→ doing`, which is what agents do), or another was within NEAR_MIN.
 *    With no such start it may be his, typed in a terminal: it's left and listed.
 * 2. A plain note could be either's. It's an agent's only when it's a report (REPORT_CHARS or longer) and names a
 *    commit within NEAR_MIN of an agent's `wb` line, or a branch or a pull request within BUSY_MIN of one, or came
 *    within SERIES_S of another such note on another item, which nobody types. Any other is left and listed.
 *
 * Being near an agent's line is never enough by itself: he answers on his phone while agents work, seconds apart.
 * Nothing in his words changes, only the signature, and answers are never touched.
 */
import type { Db } from "./db";
import { AGENT_TASK_TITLE } from "./integrate";
import { OWNER_ID } from "./people";

const NEAR_MIN = 30;
const BUSY_MIN = 2;
const SERIES_S = 2;
const REPORT_CHARS = 80;

export type SignedLine = { id: number; ref: string; at: string; text: string };
export type AuthorPlan = {
	/** An agent wrote them: `--yes` signs them "agent". */
	relabel: SignedLine[];
	/** They may be either's, and stay as they are: a note, or a `wb` line with no agent at work near it. */
	unsure: SignedLine[];
	/** How many are his for certain, or what the page writes in his name. */
	his: number;
};

type Row = SignedLine & { item: number; author: string; ms: number };

const CHANGE = /^(?:(?:status|branch|title|session|kind|priority|area|goal|owner|project|sources|for|options|pick|recommended|default|deadline): |body edited)/;
const ANSWERED = /(?:^| · )answer: /;
const STARTED = /(?:^| · )status: \w+ → doing\b/;
const ENDED = /(?:^| · )status: \w+ → (?:done|dropped|waiting)\b/;
/** What the page writes with a change of its own, in the same second: the change is then his too. */
const HIS_ACT =
	/^(?:Got it|No objections|Handed to an agent to work on|An agent works on it: the idea is a task now)$|^(?:Objection|Answer taken back|Given back to the agent): |^All \d+ steps? passed on |^Step \d+ failed: /;
/** Other lines the page writes in his name. `wb` can write some of them too, so they are never an agent's for certain. */
const PAGE_LINE =
	/^(?:Deferred until |Back in the queue$|OK for agents: |Check run: |image (?:caption|removed): |No longer waits on |(?:Allowed|Said no to) .*\brun #\d+)| took it(?: over from .+)?$| let it go$| let go of it for /;
/** What the board adds under a message he sent a run's agent from the page (live.ts, dispatch.ts). */
const HIS_MESSAGE = /^(?:Sent to the agent while it runs|Queued for the agent|Agent continued) /;
const COMMIT = /\b(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{7,40}\b/;
const PULL = /\bPR #?\d+/;

/** Which of the owner's history lines an agent wrote. Reads only. */
export function authorPlan(db: Db): AuthorPlan {
	const rows = (
		db
			.query(
				`SELECT n.id, n.item_id AS item, i.ref, n.at, n.author, n.text FROM notes n JOIN items i ON i.id = n.item_id
				WHERE n.item_id IN (SELECT item_id FROM notes WHERE author = $owner) ORDER BY n.id`,
			)
			.all({ owner: OWNER_ID }) as Omit<Row, "ms">[]
	).map((r) => ({ ...r, ms: Date.parse(`${r.at.replace(" ", "T")}Z`) }));
	const items = new Map(
		(
			db.query("SELECT id, project, title, substr(body, 1, 80) AS body FROM items WHERE id IN (SELECT item_id FROM notes WHERE author = $owner)").all({ owner: OWNER_ID }) as {
				id: number;
				project: string;
				title: string;
				body: string;
			}[]
		).map((i) => [i.id, i]),
	);
	const byItem = new Map<number, Row[]>();
	for (const r of rows) byItem.has(r.item) ? byItem.get(r.item)!.push(r) : byItem.set(r.item, [r]);

	// Which lines only `wb` could have written, and which are notes in someone's words.
	const byWb = new Set<Row>();
	const notes: Row[] = [];
	let his = 0;
	for (const lines of byItem.values())
		lines.forEach((r, n) => {
			if (r.author !== OWNER_ID) return;
			// The lines one action writes are next to each other, in the same second or the next.
			const together = (x: Row) => x.author === OWNER_ID && Math.abs(x.ms - r.ms) <= 1000;
			const before = lines.slice(Math.max(0, n - 3), n).filter(together);
			const after = lines.slice(n + 1, n + 4).filter(together);
			const item = items.get(r.item)!;
			let wb = false;
			if (r.text === "created")
				// The page files two things in his name: a check run's bugs, and Settings' task to update the rules.
				wb = item.title !== AGENT_TASK_TITLE && !item.body.startsWith("Found by running the check wb-");
			else if (CHANGE.test(r.text)) wb = !ANSWERED.test(r.text) && ![...before, ...after].some((x) => HIS_ACT.test(x.text));
			else if (r.text.startsWith("image added: ")) {
				const caption = r.text.slice("image added: ".length);
				// On an item he just made on the page, its pictures go up with their captions.
				const composed = lines.some((x) => x.author === "web" && x.text === "created" && r.ms >= x.ms && r.ms - x.ms <= 120e3);
				wb = caption !== "no caption" && !/^Step \d+: /.test(caption) && !composed;
			} else if (HIS_ACT.test(r.text) || PAGE_LINE.test(r.text)) wb = false;
			// A check run with a failure leaves the check waiting on the bugs it filed.
			else if (r.text.startsWith("Waits on ") && before.some((x) => HIS_ACT.test(x.text))) wb = false;
			else if (before.some((x) => byWb.has(x) && ENDED.test(x.text))) wb = true;
			else if (!lines.slice(n + 1, n + 3).some((x) => x.author === "workbench" && HIS_MESSAGE.test(x.text) && x.ms - r.ms <= 5000)) return void notes.push(r);
			if (wb) byWb.add(r);
			else his++;
		});

	// An agent at work: it has the item in hand (started, by whoever signed it), or it started one near then.
	const starts = [...byWb].filter((r) => STARTED.test(r.text));
	const inHand = (r: Row) => byItem.get(r.item)!.some((x) => x.id <= r.id && STARTED.test(x.text) && (x.author === "agent" || byWb.has(x)));
	const agents = [...byWb].filter((r) => inHand(r) || starts.some((s) => Math.abs(s.ms - r.ms) <= NEAR_MIN * 60e3));
	const relabel = new Set(agents);

	const branches = new Map<string, string[]>();
	for (const b of db.query("SELECT DISTINCT project, branch FROM items WHERE branch NOT IN ('', 'main', 'master')").all() as { project: string; branch: string }[])
		// A short plain word ("dev") may be only a word.
		if (/[-/]/.test(b.branch) && b.branch.length >= 6) branches.set(b.project, [...(branches.get(b.project) ?? []), b.branch]);
	const working = (r: Row, minutes: number) => agents.some((a) => Math.abs(a.ms - r.ms) <= minutes * 60e3);
	const reports = notes.filter((r) => r.text.length >= REPORT_CHARS);
	for (const r of reports) {
		const names = PULL.test(r.text) || (branches.get(items.get(r.item)!.project) ?? []).some((b) => r.text.includes(b));
		if (
			(COMMIT.test(r.text) && working(r, NEAR_MIN)) ||
			(names && working(r, BUSY_MIN)) ||
			reports.some((x) => x.item !== r.item && Math.abs(x.ms - r.ms) <= SERIES_S * 1000)
		)
			relabel.add(r);
	}

	const told = new Set([...byWb, ...notes]);
	const of = (yes: boolean): SignedLine[] => rows.filter((r) => told.has(r) && relabel.has(r) === yes).map(({ id, ref, at, text }) => ({ id, ref, at, text }));
	return { relabel: of(true), unsure: of(false), his };
}

/** Signs the plan's lines "agent", with the pictures those lines put on. The items' own dates stay. Returns how many. */
export function relabelAuthors(db: Db, plan: AuthorPlan): number {
	return db
		.transaction(() => {
			let n = 0;
			const note = db.query("UPDATE notes SET author = 'agent' WHERE id = ? AND author = ?");
			const image = db.query(
				`UPDATE images SET author = 'agent' WHERE author = $owner AND EXISTS (SELECT 1 FROM notes n WHERE n.id = $note AND n.item_id = images.item_id
				AND n.text = 'image added: ' || images.caption AND abs(julianday(n.at) - julianday(images.at)) * 86400 < 2)`,
			);
			for (const l of plan.relabel) {
				n += note.run(l.id, OWNER_ID).changes;
				if (l.text.startsWith("image added: ")) image.run({ owner: OWNER_ID, note: l.id });
			}
			return n;
		})
		.immediate();
}

/** `wb tidy --authors`, as printed: what would change (or did, with `yes`), and what it can't tell. */
export function authorsText(plan: AuthorPlan, name: string, changed?: number): string {
	const lines = (l: SignedLine[]) => l.map((x) => `  ${x.at.slice(0, 16)}  wb-${x.ref}  ${x.text.replace(/\s+/g, " ").slice(0, 110)}`);
	const count = (n: number) => `${n} line${n === 1 ? "" : "s"}`;
	const out: string[] = [];
	if (!plan.relabel.length) out.push(`No history signed as ${name} that an agent clearly wrote.`);
	else out.push(changed === undefined ? `Signed as ${name}, written by an agent with wb (${count(plan.relabel.length)}):` : `Now signed "agent" (${count(changed)}):`, ...lines(plan.relabel));
	if (plan.unsure.length) out.push("", `Left as they are: ${count(plan.unsure.length)} that ${name} may have written. Read them:`, ...lines(plan.unsure));
	out.push("", `${plan.his} more ${plan.his === 1 ? "is" : "are"} ${name}'s own, or what the page writes in that name (answers, Got it, deferrals, pictures).`);
	if (changed === undefined && plan.relabel.length) out.push(`Nothing is changed. wb tidy --authors --yes signs the ${count(plan.relabel.length)} at the top "agent"; there is no way back but a backup or an export.`);
	return out.join("\n");
}
