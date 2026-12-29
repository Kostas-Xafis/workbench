import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { checkBrief } from "../src/brief";

// Run the browser's pure helpers against real brief shapes, without a DOM.
const reader = readFileSync(join(import.meta.dir, "../ui/reader.js"), "utf8");
const answers = readFileSync(join(import.meta.dir, "../ui/answer.js"), "utf8").split("// The ticks")[0];
const functions = ["rdFocus", "rdSpot"].map((name) => reader.match(new RegExp(`function ${name}\\([^]*?\\n}`))![0]);
const { rdFocus, rdSpot } = new Function(`const OPEN = ["todo", "doing", "waiting"]; ${answers}
${functions.join("\n")}
return { rdFocus, rdSpot };`)();
const review = { kind: "review", owner: "kostas", status: "todo" } as const;

test("bulk, swipe and Enter ignore protected questions even with a recommendation and overdue default", () => {
	const inbox = readFileSync(join(import.meta.dir, "../ui/inbox.js"), "utf8");
	const helpers = readFileSync(join(import.meta.dir, "../ui/answer.js"), "utf8").split("// Items this tab")[0];
	const choices = inbox.match(/function ibRecOf[^]*?function ibPrimary[^]*?\n}/)![0];
	const bulk = inbox.match(/const ibAcceptable = .*;/)![0];
	const { ibPrimary, ibAcceptable, askTicked, askDue } = new Function("ibTabItems", helpers + choices + bulk +
		'const OPEN = ["todo"], ib = {tab:"answer"}; return { ibPrimary, ibAcceptable, askTicked, askDue };')(() => items);
	const decision = { ...review, kind: "decision", options: '["Yes","No"]', recommended: '["Yes"]', default_answer: "Yes", decide_by: "2000-01-01" };
	const items = [decision, { ...decision, approval: "explicit", pick: "many" }, { ...decision, approval: "routine" }];
	for (const item of items.slice(0, 2)) {
		expect(ibPrimary(item)).toBeNull();
		expect([...askTicked(item)]).toEqual([]);
		expect(askDue(item)).toBeNull();
	}
	expect(ibPrimary(items[2]).answer).toBe("Yes");
	expect(ibAcceptable()).toEqual([items[2]]);
});

test("a review pulls the question out of the background and preserves the complete long brief", () => {
	const body = "Background.\n\n```\nQuestion: Skip this example.\n```\n**What I need from you.** Check the zoom.\n\n" + "Details. ".repeat(80).trim();
	expect(rdFocus({ ...review, body })).toMatchObject({ label: "What to review", text: "Check the zoom.", fold: true, rest: body });
	expect(rdFocus({ ...review, body, status: "done" })).toBeNull();
	expect(rdFocus({ ...review, body, owner: "agent" })).toBeNull();
});

test("short requests appear once, and setup instructions stay visible", () => {
	const body = "**What to judge** Is this readable?\n\nOpen Settings.";
	expect(rdFocus({ ...review, body })).toMatchObject({ text: "Is this readable?", fold: false, rest: "Open Settings." });
	expect(rdFocus({ ...review, body: "**What changed** New icons.\n" + body }).text).toBe("Is this readable?");
	expect(rdFocus({ ...review, body: "**Decide: Is it clear?**" }).text).toBe("Is it clear?");
	expect(rdFocus({ ...review, body: "First sentence.\nSecond." }).rest).toBe("Second.");
	expect(rdFocus({ ...review, kind: "setup", body: "1. Open Settings.\n".repeat(40) }).fold).toBe(false);
	expect(rdFocus({ ...review, kind: "decision", pick: "many", options: '["A","B"]', body }).label).toBe("Choose any that apply");
});

test("a marked note only links to an image still on this item, within its bounds", () => {
	const text = "[Image #42, 0% from left, 100% from top] Move this button.";
	const images = [{ id: 42 }];
	expect(rdSpot(text, images)).toEqual({ id: 42, x: 0, y: 100, text: "Move this button.", objection: false });
	expect(rdSpot("Objection: " + text, images).objection).toBe(true);
	expect(rdSpot(text, [{ id: 43 }])).toBeNull();
	expect(rdSpot(text.replace("100%", "101%"), images)).toBeNull();
});

test("a screen decision prompts the author for evidence only when missing", () => {
	const draft = { ...review, kind: "decision" as const, title: "Keep the button?", body: "I recommend keeping the button so readers can find this without opening Settings." };
	const context = { name: "Reader", attach: "attach an image" };
	expect(checkBrief(draft, { ...context, images: 0 }).warnings.join(" ")).toContain("attach an image");
	expect(checkBrief(draft, { ...context, images: 1 }).warnings).toEqual([]);
});
