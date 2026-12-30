import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { addItem, addProject, getItem } from "../src/db";
import { commandWith, continueRun, getRun, limits, madeFrom, moveRefusal, pollRuns, runChoices, runLine, setItemChoice, startRun } from "../src/dispatch";
import { updateSettings } from "../src/settings";
import { heldForRetry } from "../src/claims";
import { freshDb } from "./helpers";

test("Codex defaults to Astra, isolates Claude flags and allows only the curated models", () => {
	const db = freshDb();
	const id = addItem(db, { project: "demo", owner: "agent", title: "Test" });
	const item = () => getItem(db, id)!;
	const { command, continueCommand, kind } = limits(db);
	expect(kind).toBe("codex");
	setItemChoice(db, id, { model: "opus", mode: "plan" });
	expect(runChoices(db, item())).toEqual({ model: "gpt-6.3-astra" });
	expect(commandWith(command, runChoices(db, item()))).toBe("wb codex --model gpt-6.3-astra -w");
	updateSettings(db, { "agents.codex-model": "gpt-6.2-sol", "agents.codex-effort": "high" });
	expect(runChoices(db, item())).toEqual({ model: "gpt-6.2-sol", effort: "high" });
	expect(() => updateSettings(db, { "agents.codex-model": "opus" })).toThrow();
	expect(() => runChoices(db, item(), { model: "opus" })).toThrow();
	setItemChoice(db, id, { model: "gpt-6-luna" });
	const choices = runChoices(db, item());
	const resume = commandWith(continueCommand, choices);
	expect(resume).toBe('wb codex --model gpt-6-luna --effort high --resume "$WB_RESUME"');
	expect(madeFrom(command, resume, choices)).toBe(true);
	updateSettings(db, { "agents.kind": "claude" });
	expect(runChoices(db, item())).toEqual({ mode: "plan" });
});

function codexBoard() {
	const db = freshDb();
	const dir = mkdtempSync(join(process.env.WB_TEST_DIR!, "codex-"));
	const bin = join(dir, "bin");
	mkdirSync(bin);
	const session = crypto.randomUUID();
	const legacy = crypto.randomUUID();
	writeFileSync(join(bin, "codex"), `#!${process.execPath}
import { createInterface } from "node:readline";
import { appendFileSync } from "node:fs";
if (process.argv[2] !== "app-server") process.exit(1);
const threadId = "${session}";
const send = msg => console.log(JSON.stringify(msg));
for await (const line of createInterface({input:process.stdin})) {
	const {id,method,params} = JSON.parse(line);
	appendFileSync("requests",line+"\\n");
	if (!id) continue;
	let result = {};
	switch(method) {
	case "project/list": result = {data:[{id:"project",roots:[{path:process.cwd()}]}]}; break;
	case "thread/start": case "thread/resume": result = {thread:{id:threadId,name:"Review · Test"}}; break;
	case "thread/read": result = {thread:{id:params.threadId,source:params.threadId === "${legacy}" ? "exec" : "vscode"},readState:{revision:"one",firstUnread:null}}; break;
	case "thread/fork": result = {thread:{id:threadId,source:"vscode",forkedFromId:params.threadId}}; break;
	case "turn/start":
		const text = process.env.WB_RESUME ? "Done" : "Please check the result.";
		if (!process.env.WB_RESUME) send({method:"item/completed",params:{threadId,item:{
			type:"mcpToolCall",server:"wb",tool:"add_item",arguments:{kind:"review"},status:"completed"
		}}});
		send({method:"item/completed",params:{threadId,item:{type:"agentMessage",text}}});
		send({method:"turn/completed",params:{threadId,turn:{status:"completed"}}});
		break;
	}
	send({id,result});
}
`, { mode: 0o755 });
	addProject(db, { slug: "repo", name: "Repo", path: dir });
	const id = addItem(db, { project: "repo", owner: "agent", title: "Test [wb-abcd]" });
	const here = { where: "local", label: "here" } as const;
	writeFileSync(join(bin, "wb"), `#!/bin/sh
exec "${process.execPath}" "${join(import.meta.dir, "../src/wb.ts")}" "$@"
`, { mode: 0o755 });
	const command = `PATH=${bin}:$PATH wb codex`;
	updateSettings(db, { "agents.on": true, "agents.codex-command": command });
	async function ended(run: number) {
		for (let n = 0; n < 100; n++) {
			pollRuns(db);
			const r = getRun(db, run)!;
			if (r.ended_at) return r;
			await Bun.sleep(30);
		}
		throw new Error("Run did not finish");
	}
	return { db, dir, id, here, session, legacy, ended };
}

test("Codex JSON events link the thread, and Continue preserves the provider after switching defaults", async () => {
	const { db, dir, id, here, session, ended } = codexBoard();
	const first = await ended((await startRun(db, id, here)).id);
	expect(first).toMatchObject({ provider: "codex", session, desktop: "", status: "done" });
	expect(moveRefusal({ ...first, ended_at: null })).toContain("Codex");
	expect(runLine(first)).toContain("codex resume " + session);
	updateSettings(db, { "agents.kind": "claude", "agents.command": "false" });
	expect(heldForRetry(db, id)).toBeTrue();
	const second = await ended((await continueRun(db, first.id, "Show me before and after pictures.", here)).id);
	expect(second.incomplete).toBe(0);
	expect(getItem(db, id)!.status).toBe("todo");
	expect(getItem(db, id)!.notes.at(-1)).toMatchObject({ author: "agent", text: "Done" });
	expect(heldForRetry(db, id)).toBeTrue();
	expect(second).toMatchObject({ provider: "codex", session, desktop: "", status: "done" });
	const messages = (await Bun.file(join(dir, "requests")).text()).trim().split("\n").map(line => JSON.parse(line));
	const params = (method: string) => messages.filter(m => m.method === method).map(m => m.params);
	expect(params("thread/start")).toMatchObject([{ projectId: "project", ephemeral: false, approvalPolicy: "never", sandbox: "workspace-write" }]);
	expect(params("thread/resume")).toMatchObject([{ threadId: session }]);
	expect(params("turn/start")).toHaveLength(2);
	const followUp = params("turn/start")[1].input[0].text;
	expect(followUp).toContain("leave the task's status and project files alone");
	expect(followUp).toContain("attach_image");
	expect(followUp).not.toContain("finish_item or wait");
	expect(followUp).not.toContain("Review needed");
	expect(params("thread/name/set").map(p => p.name)).toEqual(["Test", "Review · Test", "Test"]);
	expect(params("thread/readState/update")).toEqual([{ threadId: session, operation: { type: "unread" }, expectedRevision: "one" }]);
});

test("Continue brings a hidden exec history into its Codex project and reuses the visible thread", async () => {
	const { db, dir, id, here, session, legacy, ended } = codexBoard();
	const original = db.query(`INSERT INTO runs (item_id,project,provider,cwd,session,status,ended_at)
		VALUES (?,'repo','codex',?,?,'done',datetime('now')) RETURNING id`).get(id, dir, legacy) as { id: number };
	const first = await ended((await continueRun(db, original.id, "Show the changes", here)).id);
	expect(first).toMatchObject({ status: "done", session, continues: original.id });
	expect(getRun(db, original.id)!.session).toBe(legacy);
	const next = await ended((await continueRun(db, first.id, "Explain the result", here)).id);
	expect(next).toMatchObject({ status: "done", session, continues: first.id });
	const messages = (await Bun.file(join(dir, "requests")).text()).trim().split("\n").map(line => JSON.parse(line));
	const params = (method: string) => messages.filter(m => m.method === method).map(m => m.params);
	expect(params("thread/start")).toHaveLength(0);
	expect(params("thread/fork")).toMatchObject([{ threadId: legacy, cwd: dir, excludeTurns: true }]);
	expect(params("thread/metadata/update")).toEqual([{ threadId: session, projectId: "project" }]);
	expect(params("thread/name/set")[0]).toEqual({ threadId: session, name: "Test" });
	expect(params("thread/resume")).toMatchObject([{ threadId: session }]);
	expect(params("turn/start").map(p => p.threadId)).toEqual([session, session]);
});

test("Codex access is applied on start and resume, while explanations remain read only", async () => {
	const { db, dir, id, here, ended } = codexBoard();
	updateSettings(db, { "agents.codex-mode": "read-only", "agents.codex-effort": "persistent" });
	const first = await ended((await startRun(db, id, here)).id);
	expect(first.uses).toContain("Read only");
	setItemChoice(db, id, { mode: "danger-full-access", model: "gpt-6-luna" });
	const item = getItem(db, id)!;
	expect(runChoices(db, item)).toEqual({ model: "gpt-6-luna", mode: "danger-full-access" });
	expect(() => runChoices(db, item, { effort: "ultra" })).toThrow("supported effort");
	expect(runChoices(db, item, { model: "gpt-6.2-sol", effort: "ultra" }).effort).toBe("ultra");
	expect(runChoices(db, item, {}, "claude").mode).toBeUndefined();
	const next = await ended((await continueRun(db, first.id, "Please finish the task.", here)).id);
	expect(next.uses).toContain("Full access");
	const explanation = await ended((await startRun(db, id, here, { explain: true })).id);
	expect(explanation.uses).toContain("Read only");
	const messages = (await Bun.file(join(dir, "requests")).text()).trim().split("\n").map(line => JSON.parse(line));
	expect(messages.filter(m => ["thread/start", "thread/resume"].includes(m.method)).map(m => m.params.sandbox))
		.toEqual(["read-only", "danger-full-access", "read-only"]);
	const base = "wb codex -w";
	for (const mode of ["read-only", "workspace-write", "danger-full-access"]) {
		const cmd = commandWith(base, { mode });
		expect(madeFrom(base, cmd, { mode })).toBe(mode !== "danger-full-access");
	}
});
