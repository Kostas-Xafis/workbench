import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { addItem, addProject, getItem } from "../src/db";
import { commandWith, continueRun, getRun, limits, madeFrom, moveRefusal, pollRuns, runChoices, runLine, setItemChoice, startRun } from "../src/dispatch";
import { updateSettings } from "../src/settings";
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

test("Codex JSON events link the thread, and Continue preserves the provider after switching defaults", async () => {
	const db = freshDb();
	const dir = mkdtempSync(join(process.env.WB_TEST_DIR!, "codex-"));
	const bin = join(dir, "bin");
	mkdirSync(bin);
	const session = crypto.randomUUID();
	writeFileSync(join(bin, "codex"), `#!/bin/sh
cat >/dev/null
echo '{"type":"thread.started","thread_id":"${session}"}'
echo '{"type":"item.completed","item":{"type":"agent_message","text":"Done"}}'
echo '{"type":"turn.completed"}'
`, { mode: 0o755 });
	addProject(db, { slug: "repo", name: "Repo", path: dir });
	const id = addItem(db, { project: "repo", owner: "agent", title: "Test" });
	const here = { where: "local", label: "here" } as const;
	const command = `PATH=${bin}:$PATH ${process.execPath} ${join(import.meta.dir, "../src/wb.ts")} codex --model gpt-6.3-astra --resume "$WB_RESUME"`;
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
	const first = await ended((await startRun(db, id, here)).id);
	expect(first).toMatchObject({ provider: "codex", session, desktop: "", status: "done" });
	expect(moveRefusal({ ...first, ended_at: null })).toContain("Codex");
	expect(runLine(first)).toContain("codex resume " + session);
	updateSettings(db, { "agents.kind": "claude", "agents.command": "false" });
	const second = await ended((await continueRun(db, first.id, "Continue", here)).id);
	expect(second).toMatchObject({ provider: "codex", session, desktop: "", status: "done" });
});
