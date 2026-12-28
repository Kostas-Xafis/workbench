import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { readUsageBatch, type Segment } from "../src/usage-helper";

const root = mkdtempSync(join(process.env.WB_TEST_DIR!, "usage-"));
const segments: Segment[] = [
	{ path: "a", offset: 0, size: 10, kind: "claude" },
	{ path: "b", offset: 8, size: 12, kind: "codex" },
];

function executable(body: string) {
	const path = join(mkdtempSync(join(root, "scanner-")), "test scanner");
	writeFileSync(path, "#!/bin/sh\ncat >/dev/null\n" + body + "\n", { mode: 0o700 });
	return path;
}

test("usage helper accepts only complete batches with ordered, bounded offsets", async () => {
	const lines: string[] = [];
	const done = await readUsageBatch(
		executable(`printf '%s\\n' '[0,"μία"]' '[0,8]' '[1,"two"]' '[1,4]'`),
		segments,
		(i, line) => lines.push(i + " " + line),
	);
	expect(lines).toEqual(["0 μία", "1 two"]);
	expect(done).toEqual([8, 4]);
	for (const bad of [
		"exit 1",
		"echo '[0,7]'",
		"echo '[1,2]'",
		"echo '[0,10]'; echo '[1,5]'",
		"echo '[0,10]'; echo '[1,4]'; echo 'trailing'",
		"echo '[0,10]'; echo '[1,4]'; exit 1",
	]) expect(await readUsageBatch(executable(bad), segments, () => {})).toBeNull();
	expect(await readUsageBatch("relative-path", segments, () => {})).toBeNull();
});

// Each reader gets a fresh module cache and only generated logs, even with a real helper configured.
const claude = join(root, "claude");
const codex = join(root, "codex");
const projects = join(claude, "projects");
mkdirSync(projects, { recursive: true });
mkdirSync(join(codex, "sessions"), { recursive: true });
const timestamp = "2026-01-02T03:04:05Z";
function chat(sessionId: string, branch: string, output: number) {
	return JSON.stringify({
		type: "assistant", cwd: root, sessionId, gitBranch: branch, timestamp,
		message: { id: sessionId, content: "x".repeat(300000), model: "claude-sonnet-4", usage: { input_tokens: 7, output_tokens: output } },
	});
}
const file = join(projects, "session.jsonl");
writeFileSync(file, chat("first", "πρώτο", 4) + "\n" + chat("first", "next", 5) + "\n" + chat("partial", "draft", 8));
const line = (type: string, payload: object) => JSON.stringify({ type, timestamp, payload }) + "\n";
writeFileSync(join(codex, "sessions", "sample.jsonl"),
	line("session_meta", { id: "second", cwd: root }) + line("turn_context", { model: "gpt-6-astra" }) +
	line("event_msg", { type: "token_count", info: { last_token_usage: { input_tokens: 10, output_tokens: 2 } } }));
writeFileSync(join(codex, "session_index.jsonl"), JSON.stringify({ id: "second", thread_name: "Another session" }) + "\n");

async function scan(helper = "") {
	const proc = Bun.spawn([process.execPath, "-e", `
		import {usageData} from "./src/usage";
		const d = await usageData([]);
		delete d.generated;
		console.log(JSON.stringify(d));
	`], {
		cwd: join(import.meta.dir, ".."),
		env: { ...process.env, CLAUDE_CONFIG_DIR: claude, CODEX_HOME: codex, WB_USAGE_HELPER: helper },
		stdout: "pipe", stderr: "pipe",
	});
	const [output, warnings, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
	expect(code).toBe(0);
	return { data: JSON.parse(output), warnings };
}

test("a failed native scan discards even already completed records before retrying locally", async () => {
	const baseline = await scan();
	expect(baseline.data.sessions).toHaveLength(2);
	expect(baseline.data.sessions[0].branch).toBe("next");
	const extra = JSON.stringify({ type: "assistant", timestamp, sessionId: "extra", message: { id: "fake", model: "f", usage: { output_tokens: 9 } } });
	const fake = executable(`printf '%s\\n' '${JSON.stringify([0, extra])}' '[0,1]'
echo 'private diagnostic' >&2
exit 1`);
	const result = await scan(fake);
	expect(result.data).toEqual(baseline.data);
	expect(result.warnings).toContain("Retrying");
	expect(result.warnings).not.toContain("private diagnostic");
});

test("usage preserves byte boundaries, partial records and truncation with a reused buffer", async () => {
	const dir = mkdtempSync(join(root, "chunks-"));
	mkdirSync(join(dir, "projects"));
	const log = join(dir, "projects", "test.jsonl");
	const block = 256 * 1024;
	const meta = (data: string) => JSON.stringify({ data, gitBranch: "δοκιμή", sessionId: "chat" });
	// The first multibyte character crosses the read boundary. The next record
	// spans several buffers, and the final one must wait for its newline.
	const pad = block - 1 - meta("").indexOf("δ");
	const title = JSON.stringify({ type: "custom-title", customTitle: "Ομάδα", sessionId: "chat" });
	writeFileSync(log, meta("x".repeat(pad)) + "\r\n" + chat("chat", "HEAD", 3) + "\n" +
		JSON.stringify({ data: "y".repeat(block * 4) }) + "\n" + title + "\n" + chat("pending", "late", 7));
	const proc = Bun.spawn([process.execPath, "-e", `
		import { appendFileSync, writeFileSync } from "node:fs";
		import { usageData, refreshUsage } from "./src/usage";
		const path = process.env.TEST_LOG;
		const read = async () => {
			await refreshUsage(true);
			const d = await usageData([]);
			console.log(JSON.stringify([d.sessions.map(s => [s.id, s.title, s.branch]), d.rows.map(r => r[11])]));
		};
		await read();
		appendFileSync(path, "\\n");
		await read();
		writeFileSync(path, "");
		await read();
	`], {
		cwd: join(import.meta.dir, ".."),
		env: { ...process.env, CLAUDE_CONFIG_DIR: dir, CODEX_HOME: dir, WB_USAGE_HELPER: "", TEST_LOG: log },
		stdout: "pipe",
	});
	const result = (await new Response(proc.stdout).text()).trim().split("\n").map((row) => JSON.parse(row));
	expect(await proc.exited).toBe(0);
	const first = ["chat", "Ομάδα", "δοκιμή"];
	expect(result).toEqual([[[first], [3]], [[first, ["pending", "", "late"]], [3, 7]], [[], []]]);
});

test.skipIf(!process.env.WB_USAGE_HELPER)("native scanner matches the built-in reader on mixed usage records", async () => {
	const result = await scan(process.env.WB_USAGE_HELPER);
	expect(result.warnings).toBe("");
	expect(result.data).toEqual((await scan()).data);
});
