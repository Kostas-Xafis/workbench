/**
 * Where you do an errand of yours (a check, a setup step, anything the Inbox's Do tab lists) and how long it takes, so
 * the Inbox can group a long list by what's at hand: your phone, a computer, or somebody else you have to reach.
 *
 * - A brief that says it wins: a line of its own, `**Where:** phone` (or computer, or someone else) and
 *   `**Takes:** 10 minutes`. The filing guide asks agents for both (brief.ts).
 * - Without one it's read from the words, title first: a person to reach ("proofread", "ask the accountant"), then a
 *   device in the hand ("on the phone", a tablet, a preview build), else a computer, which is where the rest is done.
 * - The time is only what the brief says ("about 5 minutes", "takes an hour"): never guessed. Waits ("within 10
 *   minutes", "every 5 minutes") aren't it.
 *
 * A guess that's wrong costs a look in the next group, so the words are few and plain rather than clever.
 */
export type Where = "phone" | "computer" | "people";
export type Errand = { where: Where; minutes: number | null };

const clean = (s: string) => String(s ?? "").replace(/\r\n?/g, "\n");
/** A labelled line's value: "**Where:** phone", "Where: phone". */
const labelled = (body: string, label: string) => body.match(new RegExp(`^\\s*(?:[-*]\\s+)?\\**${label}\\s*:?\\**\\s*:?\\s*(.+)$`, "im"))?.[1].replace(/\*/g, "").trim() ?? "";

// Somebody else has to do it, or answer: finding or asking them is the errand.
const PEOPLE = /\b(accountant|lawyer|notary|principal|proofread(?:er|ing)?|native (?:speaker|chanter)|reviewed by|recruit|invite your|get the printed|hand to someone|ask (?:the|your|a) \p{L}+)|λογιστ|δικηγόρ|διευθυντ/iu;
const PEOPLE_BODY = /\b(a job to hand to someone|finding (?:one|the people) is yours|waiting on: an? )/i;
// In the hand: a phone, a tablet, a build that only runs on one.
const PHONE = /\b(on (?:the|your|a) (?:phone|tablet|iphone|pixel|xiaomi|android)|phone|tablet|iphone|ipad|photograph|two devices|both devices|testflight|play license|from play|preview app|dev app)\b|κινητό/i;
const PHONE_BODY = /\b(needs your phone|on (?:the|your) (?:phone|tablet|iphone|pixel)|on both devices|open (?:the )?\p{L}+ (?:dev|preview)\b|preview app|dev app|testflight|installing the test build|photo of)\b/iu;
const OPENING = 500;
const COMPUTER = /\b(linux|ubuntu|windows|macos|appimage|desktop|terminal|console|on (?:your|a|the|this) (?:computer|pc))\b/i;

const NUMBERS: Record<string, number> = { a: 1, an: 1, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, ten: 10, fifteen: 15, twenty: 20, thirty: 30, "half an": 0.5 };
const AMOUNT = "(half an|an?|one|two|three|four|five|six|ten|fifteen|twenty|thirty|\\d+(?:[.,]\\d+)?)(?:\\s*(?:–|-|to)\\s*(\\d+))?\\s*(minutes?|mins?|hours?|h)\\b";
const SAID = new RegExp(`(within|after|every|wait|for|last|past)?\\s*\\b(?:takes?|about|around|~)\\s*(?:takes?|about|around|~)?\\s*${AMOUNT}`, "giu");

const toMinutes = (n: string, upTo: string | undefined, unit: string) => {
	const v = upTo ? Number(upTo) : (NUMBERS[n.toLowerCase()] ?? Number(n.replace(",", ".")));
	return Math.round(v * (/^h/i.test(unit) ? 60 : 1));
};
/** How long the brief says it takes, in minutes; null when it doesn't. A range counts as its longer end. */
export function minutesOf(body: string): number | null {
	const text = clean(body);
	const own = labelled(text, "Takes").match(new RegExp(AMOUNT, "iu"));
	if (own) return toMinutes(own[1], own[2], own[3]);
	for (const m of text.matchAll(SAID)) if (!m[1]) return toMinutes(m[2], m[3], m[4]);
	return null;
}

/** Where it's done: what the brief says, else what its title and words say. */
export function whereOf(title: string, body: string): Where {
	const text = clean(body);
	const said = labelled(text, "Where").toLowerCase();
	if (/^(phone|tablet|mobile|device)/.test(said)) return "phone";
	if (/^(computer|desk|laptop|pc|browser)/.test(said)) return "computer";
	if (/^(someone|somebody|people|person|away|out)/.test(said)) return "people";
	if (PEOPLE.test(title)) return "people";
	if (PHONE.test(title)) return "phone";
	if (COMPUTER.test(title)) return "computer";
	// Only the opening: further down a brief names every device something was tried on.
	const opening = text.slice(0, OPENING);
	if (PEOPLE_BODY.test(opening)) return "people";
	return PHONE_BODY.test(opening) && !/\bon (?:your|a|the) computer\b/i.test(opening) ? "phone" : "computer";
}

export const errandOf = (i: { title: string; body: string }): Errand => ({ where: whereOf(i.title, i.body), minutes: minutesOf(i.body) });
