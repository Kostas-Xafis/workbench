import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { RepoState } from "../src/git";

function fixture(count: number) {
	const dir = mkdtempSync(join(process.env.WB_TEST_DIR!, "branch-counts-"));
	const repo = join(dir, "repo");
	mkdirSync(repo);
	const run = (args: string[], input = "") => {
		const proc = Bun.spawnSync(["git", "-c", "user.name=test", "-c", "user.email=t@example.org", "-c", "commit.gpgsign=false", ...args], {
			cwd: repo, stdin: Buffer.from(input),
		});
		if (proc.exitCode) throw new Error(proc.stderr.toString());
	};
	run(["init", "-q", "-b", "trunk"]);
	run(["commit", "-qm", "base", "--allow-empty"]);
	run(["checkout", "-qb", "work"]);
	run(["commit", "-qm", "one", "--allow-empty"]);
	run(["commit", "-qm", "two", "--allow-empty"]);
	run(["checkout", "-q", "trunk"]);
	run(["commit", "-qm", "other side", "--allow-empty"]);
	const refs = ["create refs/remotes/origin/trunk trunk"];
	for (let n = 0; n < count; n++) {
		refs.push(`create refs/heads/task/${n} work`, `create refs/remotes/origin/task/${n} work~1`);
	}
	run(["update-ref", "--stdin"], refs.join("\n") + "\n");
	run(["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/trunk"]);
	run(["branch", "-D", "work"]);

	// Observe Git invocations without changing PATH for the test runner or any other test.
	writeFileSync(join(dir, "git"), `#!/bin/sh
echo "$1 $2" >> "$CALLS"
if [ "$1" = for-each-ref ] && [ "$LEGACY" = 1 ]; then exit 128; fi
exec "$REAL_GIT" "$@"
`, { mode: 0o700 });
	return (legacy: boolean) => {
		const log = join(dir, "calls");
		const proc = Bun.spawnSync([process.execPath, "-e", `
			import { repoState } from "../src/git";
			console.log(JSON.stringify(await repoState({ slug: "demo", path: process.env.REPO })));
		`], {
			cwd: import.meta.dir,
			env: {
				...process.env, PATH: dir + ":" + process.env.PATH, REPO: repo, REAL_GIT: Bun.which("git")!,
				CALLS: log, LEGACY: legacy ? "1" : "0",
			},
		});
		if (proc.exitCode) throw new Error(proc.stderr.toString());
		const state = JSON.parse(proc.stdout.toString()) as RepoState;
		const calls = readFileSync(log, "utf8").split("\n");
		return { state, calls, repo };
	};
}

test("one bulk count covers the first 60 local and origin branches independently", () => {
	const { state, calls, repo } = fixture(61)(false);
	expect(state.ok).toBe(true);
	expect(state.base).toBe("trunk");
	expect(state.unmerged).toHaveLength(61);
	expect(state.remoteUnmerged).toHaveLength(61);
	expect(state.unmerged.slice(0, 60).every((b) => b.ahead === 2)).toBe(true);
	expect(state.remoteUnmerged!.slice(0, 60).every((b) => b.ahead === 1)).toBe(true);
	expect(state.unmerged[60].ahead).toBeUndefined();
	expect(state.remoteUnmerged![60].ahead).toBeUndefined();
	expect(calls.filter((s) => s.startsWith("for-each-ref "))).toHaveLength(1);
	const modern = Bun.spawnSync(["git", "for-each-ref", "--format=%(ahead-behind:trunk)"], { cwd: repo }).exitCode === 0;
	expect(calls.filter((s) => s === "rev-list --count")).toHaveLength(modern ? 0 : 120);
});

test("older Git still counts branches when the bulk format is unavailable", () => {
	const { state, calls } = fixture(3)(true);
	expect(state.ok).toBe(true);
	expect(state.unmerged.map((b) => b.ahead)).toEqual([2, 2, 2]);
	expect(state.remoteUnmerged?.map((b) => b.ahead)).toEqual([1, 1, 1]);
	expect(calls.filter((s) => s === "rev-list --count")).toHaveLength(6);
});
