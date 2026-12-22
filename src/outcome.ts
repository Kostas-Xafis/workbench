/**
 * What finished work did, in plain words, for the lists that show it: the Agents place (agents.ts), the Done tab and
 * the Today brief (today.ts).
 *
 * - `finishingNote`: which of an item's notes says it. `wb done <ref> "…"` and finish_item write the status and the
 *   note in one go, so it's the note at the item's done time, not the newest one: what you write afterwards isn't what
 *   the agent did.
 * - `outcome`: that note as a sentence. Agents open it with where the work is ("fix-menus (a1b2c3d), pushed: menus
 *   close on Escape"); a list that shows the branch beside it wants the part after that.
 * - `picsOf`: the items' pictures, to show beside it.
 */
import type { Db } from "./db";

/* ---------- Which note ---------- */

export type NoteLike = { at: string; author: string; text: string };

const FIELDS = "project|title|body|kind|owner|status|area|priority|sources|branch|session|answer|goal|for";
const CHANGE = new RegExp(`^(${FIELDS}): [^\\n]*→[^\\n]*$`);
/** A line the board writes when an item changes ("status: todo → doing · owner: …", "body edited") or is filed: not news. */
export const isChange = (text: string) => text === "created" || CHANGE.test(text) || /^body edited( · [^\n]*)?$/.test(text);
/** "image added: …" and the like, one line each (images.ts). */
const isPicture = (text: string) => /^image (added|caption|removed): [^\n]*$/.test(text);
/** What Mark finished on the Agents place writes for you (ui/agents.js agFinish): it says where the work is, not what. */
const isMarked = (text: string) => /^Marked (finished|done) on the board: /.test(text);

const DONE = /(?:^|· )status: \w+ → done\b/;
/** The note and the done time are written together, but each reads the clock itself. */
const TOGETHER = 2000;
const msOf = (t: string) => Date.parse(/^\d{4}-\d\d-\d\d \d/.test(t) ? `${t.replace(" ", "T")}Z` : t);

/**
 * The note that says what was done, whole, or "" when there is none. `notes` oldest first, as the board keeps them.
 * It's the one written with the item's finish, whoever wrote it: right after the line that says it's done, else within
 * TOGETHER of the done time. Without one, the agent's last note before it finished; failing that, the first thing said
 * after, else the last thing said.
 */
export function finishingNote(notes: NoteLike[], doneAt: string | null): string {
	const said = notes.filter((n) => n.text.trim() && n.author !== "workbench" && !isChange(n.text) && !isPicture(n.text) && !isMarked(n.text));
	const agents = said.filter((n) => n.author === "agent");
	const rest = agents.length ? agents : said;
	if (!doneAt) return rest.at(-1)?.text ?? "";
	const at = msOf(doneAt);
	const together = (n: NoteLike) => Math.abs(msOf(n.at) - at) <= TOGETHER;
	const line = notes.findLastIndex((n) => DONE.test(n.text) && together(n));
	const near = said.filter(together);
	const hit =
		(line >= 0 ? near.find((n) => notes.indexOf(n) > line) : undefined) ??
		near.at(-1) ??
		agents.findLast((n) => msOf(n.at) < at) ??
		rest.find((n) => msOf(n.at) >= at) ??
		rest.at(-1);
	return hit?.text ?? "";
}

/* ---------- In plain words ---------- */

/** The longest an outcome gets: about two lines of a list. */
const LONGEST = 280;
/** A first line under this says little alone: the next one goes on. */
const SHORT = 60;
/** After a word of the prefix: nothing that makes it part of a longer word ("in-app", "main's", "master.css", "to/from"). */
const END = "(?![\\p{L}\\p{N}_/'’-]|\\.[\\p{L}\\p{N}])";
const word = (source: string, flags = "") => new RegExp(`(?:${source})${END}`, `yu${flags}`);
/** Where the work is: any of these makes what opens a note a technical prefix. (A commit has a digit, so "defaced" isn't one.) */
const PLACES = [
	word("(?=[0-9a-f]*\\d)[0-9a-f]{7,40}"),
	word("(?:PRs?|pull requests?)\\s*#?\\d+|#\\d+", "i"),
	word("main|master"),
	// A branch with a folder (codex/pr-queue). One with a file's ending is a file.
	word("(?![\\w./-]*\\.[a-z]{1,4}(?![\\w/-]))[a-z][\\w.-]*(?:/[\\w.-]*\\w)+"),
	word("[Bb]ranch(?:es)? [a-z0-9]+(?:[-_.][a-z0-9]+)+"),
];
/** A branch name with no folder, only as the note's first word and closed at once ("wide-phone-list: …"). */
const LABEL = /[a-z0-9]+(?:-[a-z0-9]+){2,}(?=:\s|\s\()/y;
/** What's said around a place. Only words that describe a merge or a release, so a sentence is never mistaken for them. */
const AROUND = [
	word("(?:on|in|into|from|of|at) [a-z0-9]+(?:-[a-z0-9]+)+"),
	word(
		"on top of|as part of|on|at|in|into|to|of|from|by|as|via|for|with|the|and|or|not|no|yet|is|it's|now|still|branch(?:es)?|commits?|merge[ds]?|merging|pushed|landed|released|deployed|live|since|fixed|done|finished|rebased|squashed|cherry-picked|uploaded|unmerged|unpushed|local|locally|integration|review|ready|production|preview|origin|PR|pull request|tag|version|release|CI|green",
		"i",
	),
	word("v?\\d+\\.\\d+(?:\\.\\d+)*(?:-[\\w.]+)?"),
	word("\\d{4}-\\d\\d-\\d\\d|\\d{1,2} (?:Jan|Feb|Mar|Apr|May|June?|July?|Aug|Sept?|Oct|Nov|Dec)[a-z]*(?: \\d{4})?", "i"),
	word("\\d+ (?:commits?|of \\d+)"),
];
/** Ends one part of the prefix: the sentence may start after it. A full stop only before a space or the end. */
const BREAK = /[:;,](?=\s|$)|[.](?=\s|$)|[·•—–]|--?(?=\s)|\n/y;
const SPACE = /[^\S\n]+|[+&@→](?=\s)/y;
/** In brackets: "(PR 285, merge of 02e8aea)". One that names an item stays: it may be one the reader can't see. */
const BRACKETS = /\((?:[^()\n]|\([^()\n]*\))*\)/y;

const step = (re: RegExp, text: string, at: number) => {
	re.lastIndex = at;
	return re.test(text) ? re.lastIndex : 0;
};

/** Where the sentence starts: after the last part that says only where the work is, 0 when it doesn't open that way. */
function prefixEnd(text: string, branch: string): number {
	const own = branch ? word(branch.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")) : null;
	const places = own ? [own, ...PLACES] : PLACES;
	const first = (list: RegExp[], at: number) => {
		for (const re of list) {
			const end = step(re, text, at);
			if (end) return end;
		}
		return 0;
	};
	let at = 0;
	let cut = 0;
	let placed = false;
	while (at < text.length) {
		let end = step(SPACE, text, at);
		if (end) {
			at = end;
			continue;
		}
		if ((end = step(BREAK, text, at))) {
			at = end;
			if (placed) cut = end;
			continue;
		}
		if ((end = first(places, at) || (at === 0 ? step(LABEL, text, 0) : 0))) {
			placed = true;
			at = end;
			continue;
		}
		if (placed && (end = step(BRACKETS, text, at)) && !/\bwb-/i.test(text.slice(at, end))) {
			at = end;
			continue;
		}
		if ((end = first(AROUND, at))) {
			at = end;
			continue;
		}
		break;
	}
	return at >= text.length ? text.length : cut;
}

/** Bold and code marks, which would show as they are in a list. */
const MARKS = /\*\*|__|`/g;
/** A heading's # or a list's dash or number, at the start of a line. */
const BULLET = /^\s*(?:#+|[-*]|\d+\.)\s+/;
/** A line that only announces the next ones. */
const TITLE = /^(what changed|what's new|changes|summary)[:.]?$/i;

/** The first line that says something, with the next ones while it's too short to say much ("Three causes:" and its list). */
function opening(text: string) {
	const lines = text
		.split("\n")
		.map((l) => ({ text: l.replace(BULLET, "").trim(), bullet: BULLET.test(l) }))
		.filter((l) => l.text);
	if (lines.length > 1 && TITLE.test(lines[0].text)) lines.shift();
	let said = lines.shift()?.text ?? "";
	while (said.length < SHORT && lines.length) {
		const next = lines.shift()!;
		// The same sentence going on (a note wrapped by hand), the next one, or an entry of a list.
		const small = /^\p{Ll}/u.test(next.text);
		const join = !/[\p{L}\p{N})"»”]$/u.test(said) ? " " : small ? (next.bullet ? "; " : " ") : ". ";
		said += join + next.text;
	}
	return said;
}

/** A name or a command keeps its small letter: iPhone, sendEmail, app.ts, wb. */
function capital(text: string) {
	const w = text.match(/^\p{Ll}[^\s,;:!?)]*/u)?.[0];
	if (!w || /\p{Lu}|[_/()\d]|\.\p{L}/u.test(w) || /^(wb|bun|git|gh|npm|main|master|https?)(?!\p{L})/u.test(w)) return text;
	return text[0].toUpperCase() + text.slice(1);
}

/** At most `max` characters: whole sentences when they fill a good part of it, else whole words and "…". */
function short(text: string, max: number) {
	if (text.length <= max) return text;
	const head = text.slice(0, max);
	const ends = [...text.slice(0, max + 2).matchAll(/[.!?…][)"»”’]*(?=\s+[\p{Lu}\d"'«“(])/gu)].map((m) => m.index + m[0].length).filter((n) => n <= max);
	const end = ends.at(-1) ?? 0;
	if (end >= max * 0.4) return head.slice(0, end);
	const space = head.slice(0, max - 1).search(/\s+\S*$/);
	return `${head.slice(0, space > max / 2 ? space : max - 1).replace(/[\s,;:·•—–-]+$/, "")}…`;
}

/**
 * What a finishing note says was done: its opening without the branch, commits and pull requests it opens with,
 * at most LONGEST characters. A note that says nothing else is given back as it is. Never "" for a note with text.
 */
export function outcome(note: string, branch: string): string {
	const text = note.replace(/\r/g, "").replace(MARKS, "").replace(BULLET, "").trim();
	const said = opening(text.slice(prefixEnd(text, branch.trim())).replace(/^(?:[\s,;:·•—–]|-(?=\s))+/, ""));
	return short(said ? capital(said) : opening(text) || note.trim(), LONGEST);
}

/* ---------- Pictures ---------- */

export type Pic = { id: number; caption: string; width: number; height: number };

/** The pictures of these items, by item, oldest first, without their bytes. An item with none isn't in it. */
export function picsOf(db: Db, ids: number[]): Map<number, Pic[]> {
	const out = new Map<number, Pic[]>();
	for (let n = 0; n < ids.length; n += 500) {
		const chunk = ids.slice(n, n + 500);
		const rows = db.query(`SELECT id, item_id, caption, width, height FROM images WHERE item_id IN (${chunk.map(() => "?").join(", ")}) ORDER BY id`).all(...chunk) as (Pic & { item_id: number })[];
		for (const { item_id, ...pic } of rows) (out.get(item_id) ?? out.set(item_id, []).get(item_id)!).push(pic);
	}
	return out;
}
