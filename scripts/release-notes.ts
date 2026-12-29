#!/usr/bin/env bun
// Release notes for a tag, from the commits since the tag before it (all commits for the first release).
//
//   bun scripts/release-notes.ts v0.2.0 > notes.md
//
// Merges and the version bumps (`Release 0.2.0`) are left out, and so are the board's item references at the end of a subject ("[wb-xxxx]"; "(wb-xxxx)" in older ones):
// they mean nothing outside the board.
import { $ } from "bun";
import { join } from "node:path";

const tag = process.argv[2];
if (!tag) {
	console.error("usage: bun scripts/release-notes.ts <tag>");
	process.exit(1);
}
$.cwd(join(import.meta.dir, ".."));

const repo = process.env.GITHUB_REPOSITORY || "Kostas-Xafis/workbench";
const prev = (await $`git describe --tags --abbrev=0 --match ${"v*"} ${`${tag}^`}`.nothrow().quiet().text()).trim();
const range = prev ? `${prev}..${tag}` : tag;
const subjects = (await $`git log --no-merges --format=%s ${range}`.text())
	.split("\n")
	.map((s) => s.replace(/(\s*[([](wb-[a-z0-9]{4}(,\s*)?)+[)\]])+\s*$/i, "").trim())
	.filter((s) => s && !/^Release \d+\.\d+\.\d+\S*$/.test(s) && !/^Merge (branch|pull request|remote-tracking branch) /.test(s));

const version = tag.replace(/^v/, "");
// Use the same release summary on GitHub and in the desktop updater.
const summary = Bun.file(join(import.meta.dir, "../docs/releases", tag + ".md"));
const changes = /^v\d+\.\d+\.\d+$/.test(tag) && await summary.exists()
	? (await summary.text()).trim()
	: subjects.map((s) => `- ${s}`).join("\n");
const lines = [
	prev ? `## Changes since ${prev}` : "## Changes (first release)",
	"",
	changes,
	"",
	"## Downloads",
	"",
	`- Install \`Workbench_${version}_amd64.deb\` on Debian or Ubuntu with \`sudo apt install ./Workbench_${version}_amd64.deb\`.`,
	`- To run \`Workbench_${version}_amd64.AppImage\` on Linux x86-64, make it executable and open it.`,
	`- Use \`workbench-server_${version}_linux_x86_64\` to run the board without the desktop app.`,
	"- Run `sha256sum -c SHA256SUMS --ignore-missing` in your download folder to verify the files. The desktop updater uses `latest.json` and the `.sig` files.",
];
if (prev) lines.push("", `Full diff: https://github.com/${repo}/compare/${prev}...${tag}`);
console.log(lines.join("\n"));
