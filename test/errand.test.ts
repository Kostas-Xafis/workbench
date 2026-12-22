// Where an errand is done and how long it takes (errand.ts): what the brief says, else what its words say.
import { describe, expect, test } from "bun:test";
import { addItem } from "../src/db";
import { errandOf, minutesOf, whereOf } from "../src/errand";
import { buildQueue } from "../src/queue";
import { freshDb } from "./helpers";

describe("where", () => {
	test("the brief's own line wins over every word in it", () => {
		expect(whereOf("Try it on the phone", "**Where:** computer\n\nOpen it on your phone.")).toBe("computer");
		expect(whereOf("Create the monitor", "Where: phone")).toBe("phone");
		expect(whereOf("Create the monitor", "- **Where**: someone else, the accountant")).toBe("people");
		expect(whereOf("Create the monitor", "**Where:** the moon")).toBe("computer");
	});
	test("else the title, then the opening of the brief", () => {
		expect(whereOf("Check Romanian on the phone", "")).toBe("phone");
		expect(whereOf("Test purchases with Play license testers", "")).toBe("phone");
		expect(whereOf("Install it on Windows", "Send the link from your phone.")).toBe("computer");
		expect(whereOf("Have the Bulgarian texts proofread", "")).toBe("people");
		expect(whereOf("Ask the accountant about invoices", "On your phone or not.")).toBe("people");
		expect(whereOf("Try the new reader", "This needs your phone, with the preview app.")).toBe("phone");
		expect(whereOf("Create an uptime monitor", "Open the site and press Create.")).toBe("computer");
	});
	test("a device named far down the brief doesn't move it", () => {
		expect(whereOf("Rotate the key", `${"Open the console and press Rotate. ".repeat(20)}It was tried on the phone.`)).toBe("computer");
	});
});

describe("how long", () => {
	test("only what the brief says", () => {
		expect(minutesOf("**Takes:** 10 minutes")).toBe(10);
		expect(minutesOf("Takes: 1.5 hours")).toBe(90);
		expect(minutesOf("**Takes:** 5–10 min")).toBe(10);
		expect(minutesOf("It takes about 20 minutes.")).toBe(20);
		expect(minutesOf("It takes about half an hour.")).toBe(30);
		expect(minutesOf("Press Create.")).toBeNull();
	});
	test("a wait isn't the time it takes", () => {
		expect(minutesOf("The mail arrives within about 10 minutes.")).toBeNull();
		expect(minutesOf("It looks every ~5 minutes.")).toBeNull();
	});
});

test("the queue carries both for what's done somewhere, and neither for what's answered in the Inbox", () => {
	const db = freshDb();
	const file = (kind: string, title: string) => addItem(db, { project: "demo", kind, title, owner: "kostas", body: "**Where:** phone\n**Takes:** 5 minutes\n\n1. Open it" } as any, "agent");
	for (const [kind, title] of [["check", "Try sync"], ["setup", "Create the key"], ["decision", "Which colour"], ["review", "The new icon"], ["notice", "Menus moved"]]) file(kind, title);
	const by = Object.fromEntries(buildQueue(db).items.map((i) => [i.kind, [i.where, i.minutes]]));
	expect(by).toEqual({ check: ["phone", 5], setup: ["phone", 5], decision: [null, null], review: [null, null], notice: [null, null] });
	expect(errandOf({ title: "", body: "" })).toEqual({ where: "computer", minutes: null });
});
