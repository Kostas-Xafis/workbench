/**
 * The board's page is index.html (the markup) plus the style sheets and scripts in ui/, which it loads in order (see
 * docs/development.md, "The board's page"). Every file in ui/ is listed here: imported `with { type: "file" }` so `bun build
 * --compile` embeds it (the app's sidecar and the standalone server have no folder to read from), and named in UI,
 * the only files GET /ui/<name> sends. A new file needs its import and its UI entry, each in alphabetical order.
 */
import { hashOf } from "./fresh";
import pagePath from "../ui/index.html" with { type: "file" };
import agentsCss from "../ui/agents.css" with { type: "file" };
import agentsJs from "../ui/agents.js" with { type: "file" };
import analyticsCss from "../ui/analytics.css" with { type: "file" };
import analyticsJs from "../ui/analytics.js" with { type: "file" };
import answerJs from "../ui/answer.js" with { type: "file" };
import asksCss from "../ui/asks.css" with { type: "file" };
import asksJs from "../ui/asks.js" with { type: "file" };
import baseCss from "../ui/base.css" with { type: "file" };
import bootJs from "../ui/boot.js" with { type: "file" };
import catchupCss from "../ui/catchup.css" with { type: "file" };
import catchupJs from "../ui/catchup.js" with { type: "file" };
import copyJs from "../ui/copy.js" with { type: "file" };
import checkrunCss from "../ui/checkrun.css" with { type: "file" };
import checkrunJs from "../ui/checkrun.js" with { type: "file" };
import coreJs from "../ui/core.js" with { type: "file" };
import dialogsCss from "../ui/dialogs.css" with { type: "file" };
import autopilotCss from "../ui/autopilot.css" with { type: "file" };
import autopilotJs from "../ui/autopilot.js" with { type: "file" };
import dispatchCss from "../ui/dispatch.css" with { type: "file" };
import dispatchJs from "../ui/dispatch.js" with { type: "file" };
import goalsCss from "../ui/goals.css" with { type: "file" };
import goalsJs from "../ui/goals.js" with { type: "file" };
import hooksJs from "../ui/hooks.js" with { type: "file" };
import inboxCss from "../ui/inbox.css" with { type: "file" };
import inboxJs from "../ui/inbox.js" with { type: "file" };
import jobsCss from "../ui/jobs.css" with { type: "file" };
import jobsJs from "../ui/jobs.js" with { type: "file" };
import keptJs from "../ui/kept.js" with { type: "file" };
import kitCss from "../ui/kit.css" with { type: "file" };
import kitJs from "../ui/kit.js" with { type: "file" };
import linksCss from "../ui/links.css" with { type: "file" };
import linksJs from "../ui/links.js" with { type: "file" };
import navCss from "../ui/nav.css" with { type: "file" };
import navJs from "../ui/nav.js" with { type: "file" };
import notifyJs from "../ui/notify.js" with { type: "file" };
import orgsJs from "../ui/orgs.js" with { type: "file" };
import pagesCss from "../ui/pages.css" with { type: "file" };
import pagesJs from "../ui/pages.js" with { type: "file" };
import phoneCss from "../ui/phone.css" with { type: "file" };
import phonesCss from "../ui/phones.css" with { type: "file" };
import planCss from "../ui/plan.css" with { type: "file" };
import planJs from "../ui/plan.js" with { type: "file" };
import liveJs from "../ui/live.js" with { type: "file" };
import projectCss from "../ui/project.css" with { type: "file" };
import projectJs from "../ui/project.js" with { type: "file" };
import projectsJs from "../ui/projects.js" with { type: "file" };
import pushJs from "../ui/push.js" with { type: "file" };
import readerCss from "../ui/reader.css" with { type: "file" };
import readerJs from "../ui/reader.js" with { type: "file" };
import reportCss from "../ui/report.css" with { type: "file" };
import reportJs from "../ui/report.js" with { type: "file" };
import routerJs from "../ui/router.js" with { type: "file" };
import rulingsCss from "../ui/rulings.css" with { type: "file" };
import rulingsJs from "../ui/rulings.js" with { type: "file" };
import searchJs from "../ui/search.js" with { type: "file" };
import settingsDataJs from "../ui/settings-data.js" with { type: "file" };
import settingsLookJs from "../ui/settings-look.js" with { type: "file" };
import settingsNotifyJs from "../ui/settings-notify.js" with { type: "file" };
import settingsOrgsJs from "../ui/settings-orgs.js" with { type: "file" };
import settingsPhonesJs from "../ui/settings-phones.js" with { type: "file" };
import settingsPrivacyJs from "../ui/settings-privacy.js" with { type: "file" };
import settingsProjectsJs from "../ui/settings-projects.js" with { type: "file" };
import settingsYouJs from "../ui/settings-you.js" with { type: "file" };
import settingsCss from "../ui/settings.css" with { type: "file" };
import settingsJs from "../ui/settings.js" with { type: "file" };
import setupCss from "../ui/setup.css" with { type: "file" };
import setupJs from "../ui/setup.js" with { type: "file" };
import shareJs from "../ui/share.js" with { type: "file" };
import swJs from "../ui/sw.js" with { type: "file" };
import takeJs from "../ui/take.js" with { type: "file" };
import themesCss from "../ui/themes.css" with { type: "file" };
import timeJs from "../ui/time.js" with { type: "file" };
import topCss from "../ui/top.css" with { type: "file" };
import trackersCss from "../ui/trackers.css" with { type: "file" };
import trackersJs from "../ui/trackers.js" with { type: "file" };
import updatesCss from "../ui/updates.css" with { type: "file" };
import updatesJs from "../ui/updates.js" with { type: "file" };
import usageCss from "../ui/usage.css" with { type: "file" };
import usageJs from "../ui/usage.js" with { type: "file" };
import vaultCss from "../ui/vault.css" with { type: "file" };
import vaultJs from "../ui/vault.js" with { type: "file" };

/** ui/<name> → the file's path (a path inside the binary when compiled). */
export const UI: Record<string, string> = {
	"agents.css": agentsCss,
	"agents.js": agentsJs,
	"analytics.css": analyticsCss,
	"analytics.js": analyticsJs,
	"answer.js": answerJs,
	"asks.css": asksCss,
	"asks.js": asksJs,
	"base.css": baseCss,
	"boot.js": bootJs,
	"checkrun.css": checkrunCss,
	"checkrun.js": checkrunJs,
	"catchup.css": catchupCss,
	"catchup.js": catchupJs,
	"copy.js": copyJs,
	"core.js": coreJs,
	"dialogs.css": dialogsCss,
	"autopilot.css": autopilotCss,
	"autopilot.js": autopilotJs,
	"dispatch.css": dispatchCss,
	"dispatch.js": dispatchJs,
	"goals.css": goalsCss,
	"goals.js": goalsJs,
	"hooks.js": hooksJs,
	"inbox.css": inboxCss,
	"inbox.js": inboxJs,
	"jobs.css": jobsCss,
	"jobs.js": jobsJs,
	"kept.js": keptJs,
	"kit.css": kitCss,
	"kit.js": kitJs,
	"links.css": linksCss,
	"links.js": linksJs,
	"nav.css": navCss,
	"nav.js": navJs,
	"notify.js": notifyJs,
	"orgs.js": orgsJs,
	"pages.css": pagesCss,
	"pages.js": pagesJs,
	"phone.css": phoneCss,
	"phones.css": phonesCss,
	"plan.css": planCss,
	"plan.js": planJs,
	"live.js": liveJs,
	"project.css": projectCss,
	"project.js": projectJs,
	"projects.js": projectsJs,
	"push.js": pushJs,
	"reader.css": readerCss,
	"reader.js": readerJs,
	"report.css": reportCss,
	"report.js": reportJs,
	"router.js": routerJs,
	"rulings.css": rulingsCss,
	"rulings.js": rulingsJs,
	"search.js": searchJs,
	"settings-data.js": settingsDataJs,
	"settings-look.js": settingsLookJs,
	"settings-notify.js": settingsNotifyJs,
	"settings-orgs.js": settingsOrgsJs,
	"settings-phones.js": settingsPhonesJs,
	"settings-privacy.js": settingsPrivacyJs,
	"settings-projects.js": settingsProjectsJs,
	"settings-you.js": settingsYouJs,
	"settings.css": settingsCss,
	"settings.js": settingsJs,
	"setup.css": setupCss,
	"setup.js": setupJs,
	"share.js": shareJs,
	"sw.js": swJs,
	"take.js": takeJs,
	"themes.css": themesCss,
	"time.js": timeJs,
	"top.css": topCss,
	"trackers.css": trackersCss,
	"trackers.js": trackersJs,
	"updates.css": updatesCss,
	"updates.js": updatesJs,
	"usage.css": usageCss,
	"usage.js": usageJs,
	"vault.css": vaultCss,
	"vault.js": vaultJs,
};

const TYPES: Record<string, string> = { css: "text/css; charset=utf-8", js: "text/javascript; charset=utf-8" };

let versions: Promise<Record<string, string>> | null = null;
/**
 * Each file's version, a hash of its bytes, for the page's links (/ui/core.js?v=…, fresh.ts). Worked out once in
 * the compiled server, whose files never change; from the files as they are now otherwise, so an edit shows on the
 * next reload (a few ms for all of them).
 */
export function uiVersions(compiled: boolean): Promise<Record<string, string>> {
	if (compiled && versions) return versions;
	const now = Promise.all(Object.entries(UI).map(async ([name, path]) => [name, hashOf(await Bun.file(path).bytes())] as const)).then(Object.fromEntries);
	if (compiled) versions = now;
	return now;
}

/** GET /ui/<name>. no-cache like the page itself: the browser asks again on every load, so a new version shows at
 *  once. The page asks for each by its version (?v=), and the route keeps those for good (routes.ts). */
export function uiFile(name: string): Response {
	const path = Object.hasOwn(UI, name) ? UI[name] : undefined;
	if (!path) return new Response("not found", { status: 404 });
	return new Response(Bun.file(path), { headers: { "content-type": TYPES[name.split(".").pop()!], "cache-control": "no-cache" } });
}

/** Says in the server's log when index.html loads a ui/ file that isn't listed above (it would get a 404), or the other way round. */
export async function checkUi() {
	const html = await Bun.file(pagePath as unknown as string).text();
	const used = new Set([...html.matchAll(/(?:href|src)="\/ui\/([^"?#]+)/g)].map((m) => m[1]));
	for (const name of used) if (!Object.hasOwn(UI, name)) console.error(`page: index.html loads /ui/${name}, which isn't in ui.ts (it gets a 404)`);
	for (const name of Object.keys(UI)) if (!used.has(name)) console.error(`page: ui/${name} is in ui.ts but index.html doesn't load it`);
}
