/** Test the native vault over the real session API without inheriting a user's sync file. */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { addProject, listSecrets, open, secretValue, vaultInfo } from "../src/db";
import { deriveVault, dialog, getForAgent, listForAgent, VaultRefusal } from "../src/vaultask";
import { NativeSession } from "./native-session";

const home = mkdtempSync(join(tmpdir(), "workbench-vault-test-"));
const path = join(home, "board.db");
const db = open(path);
addProject(db, { slug: "demo", name: "Demo", path: home });
const port = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
const url = `http://127.0.0.1:${port.port}`;
port.stop(true);
const env = {
	HOME: home, WB_DB: path, WB_APP_DB: path, WB_APP_URL: url,
	PATH: process.env.PATH, CODEX_HOME: home, CLAUDE_CONFIG_DIR: home, XDG_RUNTIME_DIR: home,
};
const child = Bun.spawn([Bun.argv[2]], {
	env: {
		...env, XAUTHORITY: process.env.XAUTHORITY, DISPLAY: process.env.DISPLAY, LANG: "C.UTF-8",
		GDK_BACKEND: "x11", G_DEBUG: "fatal-criticals",
	},
	stdin: "pipe", stdout: "pipe", stderr: "inherit",
});
// Simulate consent at the MCP password dialog boundary on the fixture database.
// No agent process is involved and no real password window opens.
async function exerciseRequests() {
	const who = { db, project: "demo" };
	const ask = dialog.ask;
	try {
		dialog.ask = async () => "fixture-password";
		const names = await listForAgent(who, "Test names");
		assert.equal(names.length, 2);
		assert(!("value" in names[0]));
		const { given } = await getForAgent(who, ["Flights"], "Test approved request", "text");
		assert.equal(given[0].value, "local-only-value");
		dialog.ask = async () => null;
		await assert.rejects(getForAgent(who, ["Flights_COPY"], "Test denial", "file"), VaultRefusal);
	} finally {
		dialog.ask = ask;
	}
}
const timeout = setTimeout(() => child.kill(), 30000);
const session = new NativeSession(msg => {
	if (msg.type !== "reply" || child.exitCode !== null || child.signalCode !== null) return;
	child.stdin.write(JSON.stringify(msg) + "\n");
	void child.stdin.flush();
}, env);
try {
	let pending = "";
	for await (const chunk of child.stdout.pipeThrough(new TextDecoderStream())) {
		const lines = (pending + chunk).split("\n");
		pending = lines.pop()!;
		for (const line of lines) {
			if (!line) continue;
			assert(!/(fixture-password|new-fixture-pass|local-only-value|Flights)/.test(line));
			const msg = JSON.parse(line);
			if (msg.path === "/api/vault/access") await exerciseRequests();
			if (msg.op !== "ready") await session.dispatch(msg);
		}
	}
	assert.equal(await child.exited, 0);
	const { key } = await deriveVault("new-fixture-pass", vaultInfo(db)!);
	const rows = listSecrets(db);
	assert.equal(rows.length, 1);
	async function decode(data: string) {
		const [iv, ct] = data.split(".");
		const bits = await crypto.subtle.decrypt({ name: "AES-GCM", iv: Buffer.from(iv, "base64") }, key, Buffer.from(ct, "base64"));
		return JSON.parse(new TextDecoder().decode(bits));
	}
	assert.equal((await decode(rows[0].meta)).name, "Flights_COPY");
	assert.equal((await decode(secretValue(db, rows[0].id)!)).value, "local-only-value");
	console.log("Vault GTK, native session, board and WebCrypto round trip passed.");
} finally {
	clearTimeout(timeout);
	session.close();
	db.close();
	if (child.exitCode === null) child.kill();
	await child.exited;
	rmSync(home, { recursive: true, force: true });
}
