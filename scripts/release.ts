#!/usr/bin/env bun
// Cut a release: bump every version field to <version>, commit, and tag v<version>.
//
//   bun run release 0.2.0            # bump, commit "Release 0.2.0", tag v0.2.0 (nothing pushed)
//   bun run release 0.2.0 --push     # … and push the branch and the tag (starts the release build)
//   bun run release 0.2.0 --dry-run  # show what would change, touch nothing
//
// package.json supplies the version for every binary and release manifest.
import { $ } from "bun";
import { join } from "node:path";

const root = join(import.meta.dir, "..");
const args = process.argv.slice(2);
const push = args.includes("--push");
const dry = args.includes("--dry-run");
const allowBranch = args.includes("--any-branch");
const version = args.find((a) => !a.startsWith("--"))?.replace(/^v/, "");

function fail(msg: string): never {
	console.error(`release: ${msg}`);
	process.exit(1);
}

if (!version) fail("usage: bun run release <version> [--push] [--dry-run] [--any-branch]   e.g. bun run release 0.2.0");
// SemVer: X.Y.Z with an optional pre-release (0.2.0-rc.1). A pre-release is published as a GitHub pre-release,
// which /releases/latest (and so the app's update check) skips.
if (!/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(version)) fail(`"${version}" isn't a version like 0.2.0 or 0.2.0-rc.1`);
const tag = `v${version}`;

$.cwd(root);
const status = (await $`git status --porcelain`.text()).trim();
if (status && !dry) fail(`the working tree has changes; commit or stash them first:\n${status}`);
const branch = (await $`git rev-parse --abbrev-ref HEAD`.text()).trim();
if (branch !== "master" && !allowBranch && !dry) fail(`on branch ${branch}, not master (pass --any-branch to tag here anyway)`);
if ((await $`git tag --list ${tag}`.text()).trim()) fail(`tag ${tag} already exists`);

const path = join(root, "package.json");
const before = await Bun.file(path).text();
const field = /^(\t"version": ")[^"]+(")/m;
if (!field.test(before)) fail("could not find the version in package.json");
console.log(`package.json: ${JSON.parse(before).version} → ${version}`);
if (!dry) await Bun.write(path, before.replace(field, `$1${version}$2`));

if (dry) {
	console.log(`would commit "Release ${version}" on ${branch} and tag ${tag}${push ? ", then push both" : ""}`);
	process.exit(0);
}

await $`git add package.json`;
await $`git commit -q -m ${`Release ${version}`}`;
await $`git tag -a ${tag} -m ${`Workbench ${version}`}`;
console.log(`committed "Release ${version}" on ${branch} and tagged ${tag}`);

if (push) {
	await $`git push --atomic origin ${branch} ${tag}`;
	console.log(`pushed ${branch} and ${tag}: the release runs at https://github.com/Kostas-Xafis/workbench/actions`);
	console.log("it publishes once the checks pass" + (version.includes("-") ? " (a pre-release leaves the cloud board as it is)" : ", then deploys the cloud board"));
	if (!version.includes("-")) await cloudSecrets();
} else {
	console.log(`nothing pushed. To publish: git push --atomic origin ${branch} ${tag}`);
}

/** The release deploys the cloud board with two repository secrets; say so now when they're missing, rather than leave
 * phones on the old version. Quiet when `gh` can't tell (not installed, not signed in, no access to secrets). */
async function cloudSecrets() {
	const r = await $`gh secret list --json name`.cwd(root).nothrow().quiet();
	if (r.exitCode !== 0) return;
	const names = new Set((JSON.parse(r.stdout.toString() || "[]") as { name: string }[]).map((x) => x.name));
	const missing = ["CLOUDFLARE_API_TOKEN", "CLOUDFLARE_ACCOUNT_ID"].filter((n) => !names.has(n));
	if (missing.length)
		console.log(
			`warning: the repository has no ${missing.join(" or ")} secret, so the release can't deploy the cloud board. Deploy it from here: cd worker && bun run deploy`,
		);
}
