/**
 * The board's HTTP API and pages: every route, for both places a board runs. The board on this computer
 * (server.ts, under Bun) and the cloud board (worker/, a Cloudflare Worker with the database in a Durable Object)
 * serve this same table, so they can't drift apart. What differs between them is the BoardHost: how a request
 * from "this computer" is recognised (localRead, boardOnly), the phone gate, the page's files, and the ping.
 * Routes that need the computer itself (git, agents, backups, Usage, sharing through a tunnel, folders) are listed
 * in worker/src/board.ts, which answers them itself in the cloud; here they run as they always have.
 */
import { claim, guardWrite, checkVersion } from "./claims";
import { letGo, takeFor } from "./take";
import {
	addLink,
	addNote,
	addSecret,
	backup,
	clearIcon,
	listBackups,
	pruneBackups,
	getItem,
	listItems,
	resolveItem,
	linkIcon,
	listLinks,
	listReports,
	listSecrets,
	rekeyVault,
	removeSecret,
	secretValue,
	setupVault,
	updateSecret,
	vaultAuthOk,
	vaultAccessLog,
	vaultInfo,
	getReport,
	addProject,
	getProject,
	projects,
	projectsWithCounts,
	projectUsage,
	removeProject,
	setProjectOrder,
	updateProject,
	removeLink,
	reportHtml,
	reportState,
	setReportOrder,
	setReportState,
	REPORT_STATE_MAX,
	search,
	storeIcon,
	updateItem,
	updateLink,
	compactDb,
	type Db,
	type ItemFilter,
	type Project,
} from "./db";
import type { Server } from "bun";
import {
	addDevice,
	CODE_MINUTES,
	deviceName,
	listDevices,
	Pairing,
	phoneGate,
	removeAllDevices,
	removeDevice,
	type PairFor,
} from "./devices";
import { addPerson, authorOf, checkPersonName, findPerson, getPerson, moveDevice, OWNER_ID, ownerOnly, peopleWithDevices, personNamed, removePerson, renamePerson, setAgentLimits, setGuest, setOrgsOf, orgsOf, visibleProjects, type Asker } from "./people";
import { guardRoutes, MemberView } from "./access";
import { qrSvg } from "./qr";
import { catchUp, caughtUp, todayData } from "./today";
import { nextUp } from "./plan";
import { buildQueue, deferItem, giveBack } from "./queue";
import { reopenAsk, resolveAsk } from "./asks";
import { fileItem } from "./filing";
import { setOrder } from "./order";
import { autopilotStates, runAutopilot, setAutopilot } from "./autopilot";
import { codeAsked, codeLinksOf, codePick, repoStateOf } from "./git";
import { candidateFolders, checkFolder, folderState, health } from "./health";
import { computerFolders, forgetFolders, setHere, setProjectFolder } from "./folders";
import { addGoal, goalsWithStats, itemGoals, moveGoal, updateGoal, type GoalPatch } from "./goals";
import { getSetting, getSettings, settingDefs, updateSettings } from "./settings";
import { addRuling, draftRuling, getRuling, listRulings, updateRuling } from "./rulings";
import { cancelInvite, INVITE_DAYS, listInvites, makeInvite, openInvite, takeInvite } from "./invites";
import { addOrg, checkOrg, listOrgs, orgsWithProjects, pairOrgName, removeOrg, renameOrg, setOrgOrder } from "./orgs";
import { checkNow, updateInfo } from "./updates";
import {
	BACKUP_DIR,
	backupFile,
	backupsKeep,
	dbStats,
	snapshotOf,
	restoreSteps,
	shellWord,
	tidy,
	tidyCount,
	tidyKeep,
	type TidyKeep,
} from "./db";
import { startup } from "./health";
import { SETTINGS } from "./settings";
import { findIcon } from "./icons";
import { forgetLogo, projectLogo } from "./logo";
import { REPORT_CSP, withBridge } from "./reports";
import { checkShare, extendShare, listShares, shareLimits, startShare, stopAllShares, stopShare } from "./share";
import { currentKeyring, KEY_PATH, listSources, sourceFetch } from "./sources";
import { existsSync } from "node:fs";
import { etagRoutes, IMMUTABLE, versionedPage } from "./fresh";
import { addStepPhoto, finishRun, removeStepPhoto, runState, saveStep, startOver } from "./checkruns";
import { addImage, imageData, prepareImage, removeImage, setImageCaption } from "./images";
import { exportStream } from "./export";
import { mcpHttp } from "./mcp";
import { agentsView, landItem } from "./agents";
import { itemDiff } from "./landing";
import { checkChoices, continueRun, limits, memberWrote, okForAgents, getRun, listRuns, moveRun, openInDesktop, runEvents, runPrompt, runsInfo, setItemChoice, startRun, stopRun, testCommand, type From } from "./dispatch";
import { answerPermission, askPermission, pendingPermissions, runPermissions, tellRun, waitPermission } from "./live";
import { endJob, getJob, jobsView, startJob, thisComputer, updateJob } from "./jobs";
import { githubRuns } from "./ghruns";

/** Bypass permissions lets an agent do anything: chosen only where the board's own settings are changed. */
const BYPASS_LOCAL = "Choose Full access or Bypass permissions on the computer running the board.";
import { analyticsData, connectTraffic, recordAnalytics, refreshAnalytics } from "./analytics";
import { refreshUsage, usageData } from "./usage";
import { agentFiles, agentTask, integratePrompt, integrateSummary } from "./integrate";
import { setupStatus } from "./setup";
import { PRESETS } from "./presets";
import {
	addTracker,
	getTracker,
	listTrackers,
	recordReading,
	refreshTracker,
	removeTracker,
	trackerHistory,
	updateTracker,
} from "./trackers";

const SETTINGS_LOCAL = "settings open only on this computer (localhost)";
const COMMAND_LOCAL = "a tracker's command can be set only from the board on this computer (localhost), or with wb tracker";

/**
 * Every write to the API is JSON. A browser sends a write from another site without asking first only as a form or
 * a no-cors text/plain fetch; with application/json it asks first (a CORS preflight), which the board never grants.
 * So no web page, and no sandboxed report page, can change the board, whatever it can reach. The board's own page
 * always sends JSON; the CLI and agents don't use this API.
 */
function jsonOnly<R extends Request>(handler: (req: R, srv: Server<unknown>) => Response | Promise<Response>) {
	return (req: R, srv: Server<unknown>): Response | Promise<Response> =>
		(req.headers.get("content-type") ?? "").toLowerCase().startsWith("application/json")
			? handler(req, srv)
			: Response.json({ error: "the board takes writes as JSON only (content-type: application/json)" }, { status: 415 });
}

/** The routes that answer a phone (or, in the cloud, anyone) that isn't paired: the pairing page and what it needs. */
export const PAIR_OPEN = ["/pair", "/api/pair", "/manifest.webmanifest", "/icons/:file", "/favicon.svg"];

/** Types each handler by its route's path (req.params), as Bun.serve would. */
const defineRoutes = <R extends string>(routes: Bun.Serve.Routes<unknown, R>) => routes;

type Check = (req: Request, srv: Server<unknown>) => boolean;
export type BoardFile = "page" | "icon" | "pair" | AppIcon;

/** Where the old Usage page's address (/usage?project=…&range=…) is on the board's page: #usage/<project>?<the rest>. */
export function usageHash(url: string): string {
	const u = new URL(url);
	const q = new URLSearchParams();
	for (const k of ["app", "range", "metric", "split", "table"]) {
		const v = u.searchParams.get(k);
		if (v) q.set(k, v);
	}
	const project = u.searchParams.get("project");
	return `${u.origin}/#usage${project ? `/${encodeURIComponent(project)}` : ""}${q.size ? `?${q}` : ""}`;
}
/** The app's icons, at /icons/<name>: the home screen's (any shape, and maskable for Android's), and the badge
 *  Android shows a notification by in the status bar (white on transparent). */
export const APP_ICONS = ["icon-192.png", "icon-256.png", "icon-512.png", "maskable-192.png", "maskable-512.png", "badge-96.png"] as const;
export type AppIcon = (typeof APP_ICONS)[number];

/** Where the board runs, as the routes need to know it. server.ts makes the one for this computer, worker/ the cloud's. */
export type BoardHost = {
	db: Db;
	/** The cloud board (worker/): every request comes over the network, through its own gate. */
	cloud: boolean;
	port: number;
	/** Answering the network (`wb serve --lan`); always true in the cloud. */
	lan: boolean;
	/** The compiled server (the app's sidecar, the standalone server), for Settings → About. */
	compiled: boolean;
	/** A request from this computer itself. Never in the cloud. */
	loopback: Check;
	/** Reads that are the owner's business: settings, health, backups, the vault's info. */
	localRead: Check;
	/** Writes that only the board's own page (or the owner's tools) may make: settings, projects, data sources. */
	boardOnly: Check;
	gate: Gate;
	pairing: Pairing;
	/** The addresses a phone can open the board at, for the pairing QR code. */
	pairUrls: () => string[];
	/** The Set-Cookie value that hands a device its token. */
	cookie: (token: string) => string;
	sleep: (ms: number) => Promise<unknown>;
	file: (name: BoardFile) => BodyInit | null;
	uiFile: (name: string) => Response | Promise<Response>;
	/** Each ui/ file's version (a hash of it), for the page's links to them (fresh.ts). */
	uiVersions: () => Promise<Record<string, string>>;
	/** What GET /api/ping answers: enough for the desktop app to tell a board from anything else. */
	ping: () => Record<string, unknown>;
	/**
	 * Live updates (pulse.ts): turns GET /api/live into the page's WebSocket, for the device asking (null: this
	 * computer itself). Answers the upgrade, or undefined when the host took the request over (Bun). None: no live
	 * updates here, and pages keep their 10-second look.
	 */
	live?: (req: Request, srv: Server<unknown>, device: string | null) => Response | undefined;
};

type Gate = ReturnType<typeof phoneGate>;

export function boardRoutes(h: BoardHost) {
	const { db, loopback, localRead, boardOnly, gate, pairing } = h;
	const json = (data: unknown, status = 200) => Response.json(data, { status });
	const fail = (e: unknown) => json({ error: (e as Error).message }, 400);
	// The vault answers only this computer (not `--lan`, where the token would cross the network in the clear),
	// and only with the auth token derived from the password.
	const vaultGate = async (req: Request, srv: Server<unknown>, { auth = true } = {}) => {
		if (!localRead(req, srv)) return json({ error: "the vault opens only on this computer (localhost)" }, 403);
		if (auth && !vaultAuthOk(db, req.headers.get("x-vault-auth") ?? "")) {
			await h.sleep(500);
			return json({ error: "wrong password" }, 401);
		}
		return null;
	};
	// Commits and pull requests per project; gh is slow and rate-limited, so each project is asked at most every 90 s
	// (git.ts codeLinksOf, shared with the Agents place; a changed folder is a read of its own).
	const projectCode = (p: Project) => codeLinksOf(p, 90e3);
	// A new or changed tracker is read right away rather than at the next tick.
	const readSoon = (id: number) => {
		const t = getTracker(db, id);
		if (t && t.kind !== "manual") refreshTracker(db, id).catch(() => {});
	};
	const itemId = (s: string) => {
		const id = resolveItem(db, s);
		if (id === undefined) throw new Error(`no item ${s}`);
		return id;
	};
	// Who is running a check: the paired phone's name, or a name from the browser ("Chrome on Android").
	const deviceOf = (req: Request, srv: Server<unknown>) => {
		const w = who(req, srv);
		const name = w.device?.name ?? gate.device(req, srv)?.name ?? deviceName(req.headers.get("user-agent") ?? "");
		return w.owner ? name : `${w.person.name}'s ${name}`;
	};
	// What Settings shows while a code is open: the code, until when, and the address with it for the QR code.
	const pairingInfo = () => {
		const open = pairing.current();
		if (!open) return null;
		const urls = h.pairUrls().map((u) => `${u}/pair?code=${open.code}`);
		// Whose device it adds: someone on the board, someone new (named when it's used), or the owner.
		const f = pairing.openFor();
		const whose = f?.name || (f?.person ? (getPerson(db, f.person)?.name ?? "") : "") || (getPerson(db, OWNER_ID)?.name ?? "");
		// And what they'll see: the organizations given to them, or (someone new) named on the code.
		const orgSlugs = f?.name ? (f.orgs ?? []) : f?.person && f.person !== OWNER_ID ? orgsOf(db, f.person) : [];
		const orgs = orgSlugs.map((o) => listOrgs(db).find((x) => x.slug === o)?.name ?? o);
		return { ...open, minutes: CODE_MINUTES, urls, qr: urls[0] ? qrSvg(urls[0]) : "", for: whose, person: f?.person ?? "", orgs, org_slugs: orgSlugs, owner: !f?.name && (!f?.person || f.person === OWNER_ID) };
	};
	// The device that asks, when it is one: null for this computer's own page, which needs none.
	const asker = (req: Request, srv: Server<unknown>) => (loopback(req, srv) ? null : gate.device(req, srv));
	// Who asks (people.ts), as the gate resolves it once per request (devices.ts, phoneGate's `who`). Every route
	// that records an author (`by`), guards on the person (refuseMember) or tells agents who started them (runFrom)
	// reads it from there.
	const who = (req: Request, srv: Server<unknown>): Asker => gate.who(req, srv);
	// The author a write from this request is recorded under: "kostas" (or "web") for the owner, as always; a
	// member's name for a member's device.
	const by = (req: Request, srv: Server<unknown>, mine = "kostas") => authorOf(who(req, srv), mine);
	const refuseMember = (req: Request, srv: Server<unknown>, what?: string) => {
		const no = ownerOnly(db, who(req, srv), what);
		return no ? json({ error: no }, 403) : null;
	};
	// Settings → People: everyone with their devices. `me`: the asking device's id ('' for this computer),
	// which Settings marks and never offers to remove; `you`: whose it is, and whether they may change who's on the board.
	const devicesInfo = (req: Request, srv: Server<unknown>) => {
		const w = who(req, srv);
		const devices = listDevices(db);
		return { lan: h.lan, cloud: h.cloud, devices, people: peopleWithDevices(db, devices), pairing: pairingInfo(), invites: invitesInfo(), me: w.device?.id ?? "", you: { person: w.person.id, owner: w.owner } };
	};
	// Each invite (invites.ts) with its link, open or expired: Settings shows it on its person, with Copy link.
	const invitesInfo = () => {
		const base = h.pairUrls()[0] ?? "";
		return listInvites(db).map((i) => {
			const url = base ? `${base}/pair?code=${i.code}` : "";
			return { ...i, days: INVITE_DAYS, open: i.expires > Date.now(), url, qr: url ? qrSvg(url) : "" };
		});
	};
	// Agents the board starts (dispatch.ts). Who asks matters: the board's own page on this computer, or a paired
	// phone, which Settings → Agents has to allow. Anything else starts nothing. A member's runs say so.
	const runFrom = (req: Request, srv: Server<unknown>): From | null => {
		const w = who(req, srv);
		// A member's device never counts as the board's own page, nor as a phone that may start agents: agents run on
		// the owner's computer, as the owner (access.ts).
		if (!w.owner) return null;
		const member = w.owner ? {} : { by: w.person.name, person: w.person.id };
		const d = w.device;
		if (boardOnly(req, srv)) return { where: "local", label: !member.by ? "this computer" : d ? `${w.person.name}'s ${d.name}` : w.person.name, ...member };
		if (!d) return null;
		return { where: "phone", label: member.by ? `${w.person.name}'s phone (${d.name})` : `phone (${d.name})`, ...member };
	};

	// Where a job runs when its reporter doesn't say (jobs.ts): the device whose token made the call on the cloud
	// board, this computer on a board on a computer.
	// A member changes or ends only the jobs they filed (filed with their name: POST /api/jobs).
	const notTheirJob = (req: Request, srv: Server<unknown>) => {
		const w = who(req, srv);
		if (w.owner) return null;
		const job = getJob(db, Number((req as Request & { params: { id: string } }).params.id));
		return job && job.by === w.person.name ? null : json({ error: ownerOnly(db, w, "change a job someone else filed") }, 403);
	};
	const jobDevice = (req: Request, srv: Server<unknown>) => (h.cloud ? (gate.device(req, srv)?.name ?? "") : thisComputer());
	// Whose folders a request is about (folders.ts): the asking device on the cloud board, this computer ('') here.
	const folderDevice = (req: Request, srv: Server<unknown>) => (h.cloud ? (gate.device(req, srv)?.id ?? "") : "");

	// Every GET answers with an ETag, and 304 when the page already has it (fresh.ts).
	// Every route guarded by its rule (access.ts): a member's device gets only what its person may see.
	return etagRoutes(guardRoutes(db, gate.who, defineRoutes({
		// no-cache: the browser asks again each time (cheap, it gets 304), so an updated board shows at once. Its files
		// go by their versions, so the browser keeps them and asks for none of them again until one changes.
		// A paired phone gets its cookie again, so it lasts as long as the phone keeps opening the board.
		"/": async (req, srv) => {
			let page = versionedPage(await new Response(h.file("page")).text(), await h.uiVersions());
			// A member's device: the page knows, to offer only what it may do (ui/core.js MEMBER); and whose it is, so
			// "needs you" means what waits on them (ui/core.js ME, people.ts waitsOnPerson).
			const asker = who(req, srv);
			if (!asker.owner) page = page.replace(/<html\b/, `<html data-member="1"${asker.guest ? ' data-guest="1"' : ""}`);
			page = page.replace(/<html\b([^>]*)>/, (_, attrs) => `<html${attrs} data-person="${asker.person.id.replace(/[^a-z0-9]/g, "")}">`);
			const res = new Response(page, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-cache" } });
			const token = gate.token(req);
			if (token && !loopback(req, srv) && gate.device(req, srv)) res.headers.append("set-cookie", h.cookie(token));
			return res;
		},
		// The page's style sheets and scripts (ui.ts). Asked for by version (?v=, from the page), one is kept for good.
		"/ui/:file": async (req) => {
			const res = await h.uiFile(req.params.file);
			if (!res.ok || !new URL(req.url).searchParams.has("v")) return res;
			const kept = new Response(res.body, res);
			kept.headers.set("cache-control", IMMUTABLE);
			return kept;
		},
		// What the desktop app asks to tell a running board from anything else on the port: cheap, no auth, no database.
		"/api/ping": () => Response.json(h.ping(), { headers: { "cache-control": "no-store" } }),
		// Usage from Claude Code and Codex transcripts on this computer (usage.ts). It shows which folders you work in,
		// so like the vault it answers only this computer. It is a place of the board's page (#usage, ui/usage.js); the
		// address of the page it used to be sends you there, with the project and choices it named.
		"/usage": (req, srv) => (localRead(req, srv) ? Response.redirect(usageHash(req.url), 302) : json({ error: "usage opens only on this computer (localhost)" }, 403)),
		"/api/usage": async (req, srv) => {
			if (!localRead(req, srv)) return json({ error: "usage opens only on this computer (localhost)" }, 403);
			try {
				if (new URL(req.url).searchParams.has("fresh")) await refreshUsage(true);
				return json(await usageData(projects(db)));
			} catch (e) {
				return json({ error: (e as Error).message }, 500);
			}
		},
		"/api/analytics": {
			GET: (req, srv) => localRead(req, srv) ? json(analyticsData(db)) : json({ error: "Analytics opens only on the owner's board." }, 403),
			POST: jsonOnly(async (req, srv) => {
				if (!boardOnly(req, srv)) return json({ error: "Only the owner can update analytics." }, 403);
				try {
					const { project, rows, cloudflare } = await req.json();
					if (cloudflare) await connectTraffic(db, project, cloudflare);
					else recordAnalytics(db, project, rows);
					return json(analyticsData(db));
				} catch (e) { return fail(e); }
			}),
		},
		"/api/analytics/refresh": {
			POST: jsonOnly(async (req, srv) => {
				if (!boardOnly(req, srv)) return json({ error: "Only the owner can update analytics." }, 403);
				const errors = await refreshAnalytics(db);
				return json({ ...analyticsData(db), errors });
			}),
		},
		"/favicon.svg": () =>
			new Response(h.file("icon"), { headers: { "content-type": "image/svg+xml", "cache-control": "max-age=3600" } }),

		// Phones: pairing, the paired devices, and what makes the board an app on a home screen (devices.ts).
		// The pairing page, its call, the manifest and the app icons answer without a token (PAIR_OPEN): they say
		// nothing about the board.
		"/pair": (req, srv) => {
			// Already paired: on to the board (or where the phone was going).
			if (!loopback(req, srv) && gate.device(req, srv)) {
				const next = new URL(req.url).searchParams.get("next") ?? "";
				return new Response(null, { status: 302, headers: { location: /^\/(?![/\\])/.test(next) ? next : "/", "cache-control": "no-store" } });
			}
			return new Response(h.file("pair"), {
				headers: {
					"content-type": "text/html; charset=utf-8",
					"cache-control": "no-store",
					"content-security-policy": "default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; frame-ancestors 'none'",
				},
			});
		},
		"/api/pair": {
			// Whether this phone is paired (the page's own fetch sends the cookie even when a link from another site
			// opened the page without it), and a name to offer for it.
			GET: (req, srv) => {
				const d = gate.device(req, srv);
				// The organization's name too: a new device sees what it's joining.
				// And who an invite's link is for, so the page greets them (?code= of an open invite only).
				const code = new URL(req.url).searchParams.get("code") ?? "";
				const invited = code ? openInvite(db, code) : null;
				return json({ paired: !!d, local: loopback(req, srv), name: d?.name ?? deviceName(req.headers.get("user-agent") ?? ""), org: pairOrgName(db), invited: invited ? (getPerson(db, invited)?.name ?? "") : "" });
			},
			// A code from Settings, typed or scanned: the phone gets its token as a cookie the page can't read.
			POST: jsonOnly(async (req, srv) => {
				const ip = srv.requestIP(req)?.address ?? "";
				try {
					const { code, name } = await req.json().catch(() => ({}));
					// A pairing code, or an invite's (invites.ts), which is used up here.
					const forWho = pairing.take(String(code ?? ""), ip, Date.now(), (c) => takeInvite(db, c));
					// The person the code was made for (a new one is added now), else the owner.
					const person = forWho.name ? personNamed(db, forWho.name) : forWho.person ? getPerson(db, forWho.person) : getPerson(db, OWNER_ID);
					if (!person) throw new Error("The person this code was made for is no longer on the board. Ask for a new code.");
					// Someone new sees the organizations the code was made with (one removed since is left out).
					if (forWho.name && forWho.orgs?.length && person.role !== "owner")
						setOrgsOf(db, person.id, forWho.orgs.filter((o) => db.query("SELECT 1 FROM orgs WHERE slug = ?").get(o)));
					const { device, token } = addDevice(db, { name: String(name ?? ""), ip, ua: req.headers.get("user-agent") ?? "", person: person.id });
					console.log(`phone paired: ${device.name} (${device.id}) from ${ip}`);
					return Response.json(
						{ device: { id: device.id, name: device.name } },
						{ status: 201, headers: { "set-cookie": h.cookie(token), "cache-control": "no-store" } },
					);
				} catch (e) {
					// Slows down guessing, on top of the limits in Pairing.redeem.
					await h.sleep(400);
					return json({ error: (e as Error).message }, (e as { status?: number }).status ?? 400);
				}
			}),
		},
		"/manifest.webmanifest": () =>
			Response.json(
				{
					id: "/",
					name: "Workbench",
					short_name: "Workbench",
					description: "Your board of open work across projects",
					start_url: "/",
					scope: "/",
					display: "standalone",
					// The splash screen's colour while the installed app opens, one for light and dark alike (Chrome no
					// longer reads a dark one, and without any it uses a light grey): the dark board's, so opening it in
					// dark mode doesn't flash light first.
					background_color: "#151514",
					// No theme_color: Chrome on Android paints the installed app's navigation bar (the strip behind the
					// home handle) with it, one colour fixed at install, so a light one showed under the dark board.
					// Without it the phone colours that bar itself, light or dark with the system; the page's own
					// theme-color tags (index.html) still colour the status bar for each.
					categories: ["productivity"],
					// Chrome on Android wants 192 and 512, and a maskable one to fill its own icon shape.
					icons: [
						{ src: "/icons/icon-192.png", sizes: "192x192", type: "image/png", purpose: "any" },
						{ src: "/icons/icon-256.png", sizes: "256x256", type: "image/png", purpose: "any" },
						{ src: "/icons/icon-512.png", sizes: "512x512", type: "image/png", purpose: "any" },
						{ src: "/icons/maskable-192.png", sizes: "192x192", type: "image/png", purpose: "maskable" },
						{ src: "/icons/maskable-512.png", sizes: "512x512", type: "image/png", purpose: "maskable" },
					],
					// A long press on the app's icon.
					shortcuts: [
						{ name: "Inbox", url: "/#inbox", icons: [{ src: "/icons/icon-192.png", sizes: "192x192", type: "image/png" }] },
						{ name: "Agents", url: "/#agents", icons: [{ src: "/icons/icon-192.png", sizes: "192x192", type: "image/png" }] },
					],
				},
				{ headers: { "content-type": "application/manifest+json", "cache-control": "max-age=3600" } },
			),
		"/icons/:file": (req) => {
			const png = (APP_ICONS as readonly string[]).includes(req.params.file) ? h.file(req.params.file as AppIcon) : null;
			return png
				? new Response(png, { headers: { "content-type": "image/png", "cache-control": "max-age=86400" } })
				: new Response("not found", { status: 404 });
		},
		// Settings → People: this computer only, like the rest of Settings.
		"/api/devices": {
			GET: (req, srv) => (localRead(req, srv) ? json(devicesInfo(req, srv)) : json({ error: SETTINGS_LOCAL }, 403)),
			// Remove all: every other device has to pair again. The one that asks stays: on the cloud board it's a
			// device like the rest, and with none left only the owner key would get anyone back in.
			DELETE: jsonOnly((req, srv) => {
				if (!boardOnly(req, srv)) return json({ error: SETTINGS_LOCAL }, 403);
				const no = refuseMember(req, srv, "remove every device");
				if (no) return no;
				removeAllDevices(db, asker(req, srv)?.id);
				return json(devicesInfo(req, srv));
			}),
		},
		"/api/devices/pairing": {
			// A new code (it replaces one still open), good for CODE_MINUTES and one phone. { person } (an id or a name)
			// or { name } (someone new): whose device it adds; nothing, the asker's own. Only the owner adds someone else's.
			POST: jsonOnly(async (req, srv) => {
				if (!boardOnly(req, srv)) return json({ error: SETTINGS_LOCAL }, 403);
				try {
					const body = (await req.json().catch(() => ({}))) as { person?: unknown; name?: unknown; orgs?: unknown };
					const w = who(req, srv);
					const ref = String(body?.person || body?.name || "").trim();
					const p = ref ? findPerson(db, ref) : w.person;
					const forWho: PairFor = p ? { person: p.id } : { name: checkPersonName(db, ref) };
					// One code at a time: a member's own doesn't replace one open for someone else.
					const open = pairing.openFor();
					if (!w.owner && open && open.person !== w.person.id)
						return json({ error: "Another code is open on the board right now. Try again in a few minutes." }, 409);
					if (forWho.person !== w.person.id) {
						const no = refuseMember(req, srv, "add a device for someone else");
						if (no) return no;
					}
					// { orgs }: what a member's devices see (people.ts). Someone on the board gets them now; someone new
					// when the code is used. Never the owner's, who sees everything.
					if (Array.isArray(body?.orgs) && w.owner && p?.role !== "owner") {
						const orgs = body.orgs.map((o) => checkOrg(db, o)).filter(Boolean);
						if (p) setOrgsOf(db, p.id, orgs);
						else forWho.orgs = orgs;
					}
					pairing.open(Date.now(), forWho);
					return json(devicesInfo(req, srv), 201);
				} catch (e) {
					return fail(e);
				}
			}),
			DELETE: jsonOnly((req, srv) => {
				if (!boardOnly(req, srv)) return json({ error: SETTINGS_LOCAL }, 403);
				// A member cancels only a code for themselves.
				if (pairing.openFor()?.person !== who(req, srv).person.id) {
					const no = refuseMember(req, srv, "cancel this code");
					if (no) return no;
				}
				pairing.close();
				return json(devicesInfo(req, srv));
			}),
		},
		"/api/devices/:id": {
			DELETE: jsonOnly((req, srv) => {
				if (!boardOnly(req, srv)) return json({ error: SETTINGS_LOCAL }, 403);
				// The page can't remove the device it's on (it would lock itself out, the whole board if it's the last).
				// A tool with the device's own token can: that's `wb sync off`, taking this computer off the cloud board.
				if (asker(req, srv)?.id === req.params.id.trim().toLowerCase() && !req.headers.get("authorization"))
					return json({ error: "That's the device you're on. Remove it from another device, or take this computer off the cloud board with wb sync off." }, 400);
				// A member removes their own devices only.
				const d = listDevices(db).find((x) => x.id === req.params.id.trim().toLowerCase());
				if (d && d.person !== who(req, srv).person.id) {
					const no = refuseMember(req, srv, "remove someone else's device");
					if (no) return no;
				}
				if (!removeDevice(db, req.params.id)) return json({ error: "no such device" }, 404);
				return json(devicesInfo(req, srv));
			}),
			// { person }: the device is someone else's now (people.ts). The owner's call.
			PATCH: jsonOnly(async (req, srv) => {
				if (!boardOnly(req, srv)) return json({ error: SETTINGS_LOCAL }, 403);
				const no = refuseMember(req, srv, "give a device to someone else");
				if (no) return no;
				try {
					const { person } = await req.json();
					const p = findPerson(db, person);
					if (!p) throw new Error("no such person");
					moveDevice(db, req.params.id, p.id);
					return json(devicesInfo(req, srv));
				} catch (e) {
					return fail(e);
				}
			}),
		},
		// People (people.ts): read with the devices (GET /api/devices); added, renamed and removed by the owner only.
		"/api/people": {
			POST: jsonOnly(async (req, srv) => {
				if (!boardOnly(req, srv)) return json({ error: SETTINGS_LOCAL }, 403);
				const no = refuseMember(req, srv);
				if (no) return no;
				try {
					// { name, orgs?, guest?, invite? }: Invite someone: the person now, with what they'll see, and a link
					// for their first device (invites.ts).
					const { name, orgs, guest, invite } = await req.json();
					const p = addPerson(db, name);
					if (Array.isArray(orgs)) setOrgsOf(db, p.id, orgs.map((o: unknown) => checkOrg(db, o)).filter(Boolean));
					if (guest === true) setGuest(db, p.id, true);
					if (invite) makeInvite(db, p.id);
					return json({ ...devicesInfo(req, srv), added: p.id }, 201);
				} catch (e) {
					return fail(e);
				}
			}),
		},
		// A new invite link for a member (theirs before stops working), or cancel it. Cancelling the invite of someone
		// who never joined (no device) takes them off the board too: they were only the invite.
		"/api/people/:id/invite": {
			POST: jsonOnly((req, srv) => {
				if (!boardOnly(req, srv)) return json({ error: SETTINGS_LOCAL }, 403);
				const no = refuseMember(req, srv);
				if (no) return no;
				const p = getPerson(db, req.params.id);
				if (!p || p.role === "owner") return json({ error: p ? "Add a device of your own with Add a device" : "no such person" }, p ? 400 : 404);
				makeInvite(db, p.id);
				return json(devicesInfo(req, srv), 201);
			}),
			DELETE: jsonOnly((req, srv) => {
				if (!boardOnly(req, srv)) return json({ error: SETTINGS_LOCAL }, 403);
				const no = refuseMember(req, srv);
				if (no) return no;
				const p = getPerson(db, req.params.id);
				if (!p) return json({ error: "no such person" }, 404);
				cancelInvite(db, p.id);
				const removed = p.role !== "owner" && !db.query("SELECT 1 FROM devices WHERE person = ?").get(p.id);
				if (removed) removePerson(db, p.id);
				return json({ ...devicesInfo(req, srv), removed });
			}),
		},
		// { orgs: [slug…] }: a member's organizations become these, which their devices see from the next request on.
		"/api/people/:id/orgs": {
			PUT: jsonOnly(async (req, srv) => {
				if (!boardOnly(req, srv)) return json({ error: SETTINGS_LOCAL }, 403);
				const no = refuseMember(req, srv);
				if (no) return no;
				try {
					const { orgs } = await req.json();
					setOrgsOf(db, req.params.id, (Array.isArray(orgs) ? orgs : []).map((o: unknown) => checkOrg(db, o)).filter(Boolean));
					return json(devicesInfo(req, srv));
				} catch (e) {
					return fail(e);
				}
			}),
		},
		// { atOnce, perDay, cap }: a member's own agent limits (null: the board's), never above the board's (dispatch.ts personLimits).
		"/api/people/:id/agents": {
			PUT: jsonOnly(async (req, srv) => {
				if (!boardOnly(req, srv)) return json({ error: SETTINGS_LOCAL }, 403);
				const no = refuseMember(req, srv);
				if (no) return no;
				try {
					const body = await req.json();
					const pick = (k: string) => (body && k in body ? { [k]: body[k] } : {});
					setAgentLimits(db, req.params.id, { ...pick("atOnce"), ...pick("perDay"), ...pick("cap") });
					return json(devicesInfo(req, srv));
				} catch (e) {
					return fail(e);
				}
			}),
		},
		"/api/people/:id": {
			// { name }. The owner's name is the board's `name` setting (Settings → You says the same).
			PATCH: jsonOnly(async (req, srv) => {
				if (!boardOnly(req, srv)) return json({ error: SETTINGS_LOCAL }, 403);
				const no = refuseMember(req, srv);
				if (no) return no;
				try {
					// { name }, or { guest: true | false }: reads and comments only, or a member again.
					const { name, guest } = await req.json();
					// Both or neither: a rename that's refused leaves the guest switch as it was.
					db.transaction(() => {
						if (typeof guest === "boolean") setGuest(db, req.params.id, guest);
						if (name !== undefined) renamePerson(db, req.params.id, name);
					})();
					return json(devicesInfo(req, srv));
				} catch (e) {
					return fail(e);
				}
			}),
			// Their devices go with them, at once. Never the owner, never the device that asks.
			DELETE: jsonOnly((req, srv) => {
				if (!boardOnly(req, srv)) return json({ error: SETTINGS_LOCAL }, 403);
				const no = refuseMember(req, srv);
				if (no) return no;
				try {
					if (who(req, srv).person.id === req.params.id) throw new Error("that's you");
					removePerson(db, req.params.id);
					return json(devicesInfo(req, srv));
				} catch (e) {
					return fail(e);
				}
			}),
		},
		"/api/projects": {
			// `here`: the folder set by hand for the asking computer ('' for none: it finds its own; folders.ts).
			GET: (req, srv) => {
				const mine = setHere(db, folderDevice(req, srv));
				// `mine`: what waits on whoever asks (a member's own asks, not the owner's).
				return json(projectsWithCounts(db, who(req, srv).person.id).map((p) => ({ ...p, here: mine.get(p.slug) ?? "" })));
			},
			// Settings → Projects. A folder decides where git and tracker commands run, so projects change only
			// from the board's own page on this computer, like data sources (`wb project` runs as you anyway).
			POST: jsonOnly(async (req, srv) => {
				if (!boardOnly(req, srv)) return json({ error: SETTINGS_LOCAL }, 403);
				try {
					const body = await req.json();
					// In the cloud a folder is on a computer, not here: kept as given, for `wb` there to find the project by.
					return json(addProject(db, { ...body, path: h.cloud ? String(body?.path ?? "").trim() : checkFolder(body?.path) }), 201);
				} catch (e) {
					return fail(e);
				}
			}),
		},
		// Settings → Projects' "Update agents": files the project's agent task (agentTask) and starts a run on it, as Run.
		"/api/projects/:slug/agents": {
			POST: jsonOnly(async (req, srv) => {
				const from = runFrom(req, srv);
				if (!from) return json({ error: "agents start only from the board on this computer, or a phone paired with it" }, 403);
				let id = 0;
				try {
					id = agentTask(db, req.params.slug, from.by ?? "kostas");
					const run = await startRun(db, id, from);
					return json({ run, item: getItem(db, run.item_id) }, 201);
				} catch (e) {
					// The task stays filed for Run later; the page says why this one didn't start.
					return json({ error: (e as Error).message, item: id ? getItem(db, id) : null }, 400);
				}
			}),
		},
		"/api/projects/:slug": {
			PATCH: jsonOnly(async (req, srv) => {
				if (!boardOnly(req, srv)) return json({ error: SETTINGS_LOCAL }, 403);
				try {
					const body = await req.json();
					const before = getProject(db, req.params.slug);
					if (before && body?.path !== undefined && body.path !== before.path) body.path = h.cloud ? String(body.path ?? "").trim() : checkFolder(body.path);
					const p = updateProject(db, req.params.slug, body ?? {});
					forgetLogo(p.slug);
					return json(p);
				} catch (e) {
					return fail(e);
				}
			}),
			DELETE: jsonOnly((req, srv) => {
				if (!boardOnly(req, srv)) return json({ error: SETTINGS_LOCAL }, 403);
				try {
					removeProject(db, req.params.slug);
					return json({ ok: true });
				} catch (e) {
					return fail(e);
				}
			}),
		},
		// A project's folder on one computer, set by hand (folders.ts): `device` names it on the cloud board (the asking
		// device when it doesn't); on a board on this computer it's this computer's. An empty path takes it away.
		"/api/projects/:slug/folder": {
			PUT: jsonOnly(async (req, srv) => {
				if (!boardOnly(req, srv)) return json({ error: SETTINGS_LOCAL }, 403);
				try {
					const body = (await req.json()) ?? {};
					const device = h.cloud && typeof body.device === "string" ? body.device : folderDevice(req, srv);
					if (h.cloud && !device) throw new Error("which computer? Give its device");
					if (h.cloud && !db.query("SELECT 1 FROM devices WHERE id = ?").get(device)) throw new Error(`no device "${device}" on the board`);
					const path = setProjectFolder(db, req.params.slug, device, String(body.path ?? ""));
					forgetFolders();
					forgetLogo(req.params.slug);
					return json({ project: req.params.slug, device, path });
				} catch (e) {
					return fail(e);
				}
			}),
		},
		// Organizations (orgs.ts): anyone who can open the board reads them, as the nav groups projects by them; they
		// change where projects do (Settings → Organizations, `wb org`).
		"/api/orgs": {
			GET: () => json(orgsWithProjects(db)),
			POST: jsonOnly(async (req, srv) => {
				if (!boardOnly(req, srv)) return json({ error: SETTINGS_LOCAL }, 403);
				try {
					const { name } = await req.json();
					return json(addOrg(db, name), 201);
				} catch (e) {
					return fail(e);
				}
			}),
		},
		"/api/orgs/:slug": {
			PATCH: jsonOnly(async (req, srv) => {
				if (!boardOnly(req, srv)) return json({ error: SETTINGS_LOCAL }, 403);
				try {
					const { name } = await req.json();
					return json(renameOrg(db, req.params.slug, name));
				} catch (e) {
					return fail(e);
				}
			}),
			// Its projects go back to Personal.
			DELETE: jsonOnly((req, srv) => {
				if (!boardOnly(req, srv)) return json({ error: SETTINGS_LOCAL }, 403);
				try {
					return json({ moved: removeOrg(db, req.params.slug) });
				} catch (e) {
					return fail(e);
				}
			}),
		},
		"/api/org-order": {
			PUT: jsonOnly(async (req, srv) => {
				if (!boardOnly(req, srv)) return json({ error: SETTINGS_LOCAL }, 403);
				try {
					const { slugs } = await req.json();
					if (!Array.isArray(slugs)) throw new Error("slugs: a list of organization slugs");
					setOrgOrder(db, slugs.map(String));
					return json(orgsWithProjects(db));
				} catch (e) {
					return fail(e);
				}
			}),
		},
		"/api/project-order": {
			PUT: jsonOnly(async (req, srv) => {
				if (!boardOnly(req, srv)) return json({ error: SETTINGS_LOCAL }, 403);
				try {
					const { slugs } = await req.json();
					if (!Array.isArray(slugs)) throw new Error("slugs: a list of project slugs");
					setProjectOrder(db, slugs.map(String));
					return json(projectsWithCounts(db));
				} catch (e) {
					return fail(e);
				}
			}),
		},
		// Board-wide settings (settings.ts). Anyone who can open the board reads them (nothing secret); they change
		// only from the board's own page on this computer, like projects.
		"/api/settings": {
			GET: () => json(getSettings(db)),
			PATCH: jsonOnly(async (req, srv) => {
				if (!boardOnly(req, srv)) return json({ error: SETTINGS_LOCAL }, 403);
				try {
					const patch = await req.json();
					// The name is the owner's (people.ts): theirs to change.
					if (patch && typeof patch === "object" && "name" in patch) {
						const no = refuseMember(req, srv, "change their own name");
						if (no) return no;
					}
					return json(updateSettings(db, patch));
				} catch (e) {
					return fail(e);
				}
			}),
		},
		"/api/settings/defs": () => json(settingDefs()),
		// Settings → About (updates.ts): this server's version, how it runs, and the newest release it knows of.
		// Read by anyone who can open the board (the board bar says when there's a newer one); "Check now" calls the
		// internet, so only from this computer.
		"/api/update": () => json(updateInfo(db, h.compiled)),
		"/api/update/check": {
			POST: jsonOnly(async (req, srv) => {
				if (!boardOnly(req, srv)) return json({ error: SETTINGS_LOCAL }, 403);
				await checkNow();
				return json(updateInfo(db, h.compiled));
			}),
		},

		// Settings → About and Agents: routes
		// end: About and Agents routes

		// Settings → Notifications: routes
		// end: Notifications routes

		// Settings → Data: routes
		...(() => {
			// A backup or an export hands over everything on the board: localRead (above) only.
			const local = () => json({ error: SETTINGS_LOCAL }, 403);
			const overview = () => {
				const keep = tidyKeep(db);
				const list = listBackups().map((b) => ({ name: b.file.slice(b.file.lastIndexOf("/") + 1), at: b.at.getTime(), bytes: b.bytes }));
				return { db: dbStats(db), backups: { dir: BACKUP_DIR, list }, keep, tidy: tidyCount(db, keep) };
			};
			// The tidy settings as they are, with any given in the query string tried instead (for "would remove").
			const keepFrom = (u: URLSearchParams): TidyKeep => {
				const keep = tidyKeep(db);
				const map = { "backups.keep": "backups", "keep.report-versions": "reportVersions", "keep.tracker-history": "trackerHistory", "keep.closed-items-days": "closedItemsDays" } as const;
				for (const [key, field] of Object.entries(map)) {
					const v = u.get(key);
					if (v === null) continue;
					try {
						keep[field] = SETTINGS[key].check(v) as number;
					} catch (e) {
						throw new Error(`${SETTINGS[key].about}: ${(e as Error).message}`);
					}
				}
				return keep;
			};
			const attachment = (name: string, type: string) => ({
				"content-type": type,
				"content-disposition": `attachment; filename="${name}"`,
				"cache-control": "no-store",
				"x-content-type-options": "nosniff",
			});
			return {
				"/api/data": (req: Request, srv: Server<unknown>) => (localRead(req, srv) ? json(overview()) : local()),
				"/api/data/tidy": {
					// What the tidy settings (or the values in the query) would remove right now.
					GET: (req: Request, srv: Server<unknown>) => {
						if (!localRead(req, srv)) return local();
						try {
							const keep = keepFrom(new URL(req.url).searchParams);
							return json({ keep, counts: tidyCount(db, keep) });
						} catch (e) {
							return fail(e);
						}
					},
					// Applies them now (they also run every night after the backup). When rows would go, a backup
					// is made first, so this can always be undone.
					POST: jsonOnly((req, srv) => {
						if (!boardOnly(req, srv)) return local();
						try {
							const { backups: _, ...rows } = tidyCount(db, tidyKeep(db));
							const saved = Object.values(rows).some(Boolean) ? backup(db) : null;
							const removed = tidy(db);
							return json({ removed, backup: saved && saved.slice(saved.lastIndexOf("/") + 1), ...overview() });
						} catch (e) {
							return fail(e);
						}
					}),
				},
				"/api/data/backups": {
					POST: jsonOnly((req, srv) => {
						if (!boardOnly(req, srv)) return local();
						try {
							const file = backup(db);
							const pruned = pruneBackups(backupsKeep(db));
							return json({ name: file.slice(file.lastIndexOf("/") + 1), pruned, ...overview() }, 201);
						} catch (e) {
							return fail(e);
						}
					}),
				},
				"/api/data/backups/:name": (req: Request & { params: { name: string } }, srv: Server<unknown>) => {
					if (!localRead(req, srv)) return local();
					const file = backupFile(req.params.name);
					if (!file) return json({ error: "no such backup" }, 404);
					return new Response(Bun.file(file), { headers: attachment(req.params.name, "application/vnd.sqlite3") });
				},
				// The commands that restore this backup on this computer; the board can't swap its own database.
				"/api/data/backups/:name/restore": async (req: Request & { params: { name: string } }, srv: Server<unknown>) => {
					if (!localRead(req, srv)) return local();
					const file = backupFile(req.params.name);
					if (!file) return json({ error: "no such backup" }, 404);
					const su = await startup();
					const env = ["WB_DB", "WB_PORT", "WB_BACKUPS", "WB_SOURCES_KEY"].filter((k) => process.env[k]).map((k) => `${k}=${shellWord(process.env[k]!)}`);
					const start = [...env, ...(h.compiled ? [process.execPath, ...process.argv.slice(2)] : process.argv).map(shellWord)].join(" ");
					return json(restoreSteps(file, { systemd: su.underSystemd, pid: process.pid, start }));
				},
				"/api/data/export": (req: Request, srv: Server<unknown>) => {
					if (!localRead(req, srv)) return local();
					const d = new Date();
					const day = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
					// Streamed a page of rows at a time (export.ts), here and from the cloud board's Durable Object, which
					// `wb export` reads while it syncs. On a computer it reads its own connection in one transaction, so
					// the file is the board at one moment; the cloud board can't hold one open between pages.
					const snap = h.cloud ? null : snapshotOf(db);
					return new Response(exportStream(snap ?? db, { done: () => snap?.close() }), {
						headers: attachment(`workbench-export-${day}.jsonl`, "application/x-ndjson; charset=utf-8"),
					});
				},
				"/api/data/compact": {
					POST: jsonOnly((req, srv) => {
						if (!boardOnly(req, srv)) return local();
						try {
							return json({ ...compactDb(db), ...overview() });
						} catch (e) {
							return json({ error: (e as Error).message }, /busy/.test((e as Error).message) ? 409 : 400);
						}
					}),
				},
			};
		})(),
		// end: Data routes

		// Settings → Data: routes
		// What's exposed and how secrets behave, for the tab: never a secret, a header value or the vault's salt.
		// Only for the board's page on this computer (localRead: no other site, no DNS rebinding).
		"/api/settings/privacy": (req, srv) => {
			if (!localRead(req, srv)) return json({ error: SETTINGS_LOCAL }, 403);
			const v = vaultInfo(db);
			return json({
				lan: h.lan,
				port: h.port,
				vault: v ? { changed_at: v.changed_at, secrets: listSecrets(db).length } : null,
				sources: listSources(db),
				// On the cloud board the key comes from its Worker's secrets (sources.ts cloudKeyring), never a file.
				sourcesKey: currentKeyring().prefix === "c1" ? { path: currentKeyring().where, exists: true, cloud: true } : { path: KEY_PATH, exists: existsSync(KEY_PATH) },
				share: shareLimits(db),
			});
		},
		"/api/shares/stop-all": {
			POST: jsonOnly((req, srv) => {
				if (!boardOnly(req, srv)) return json({ error: "sharing is managed only on this computer" }, 403);
				stopAllShares();
				return json(listShares());
			}),
		},
		// end: Privacy and security routes

		// Settings → About: routes
		// end: About routes

		// Settings: projects with their folder and what points at them, folders that could be projects, and health.
		// `folders`: its folder on each computer (folders.ts), found or set by hand.
		"/api/settings/projects": (req, srv) => {
			if (!localRead(req, srv)) return json({ error: SETTINGS_LOCAL }, 403);
			const where = computerFolders(db, h.cloud);
			return json(
				projectsWithCounts(db).map((p) => ({
					...p,
					folder: folderState(p.path),
					folders: where.get(p.slug) ?? [],
					usage: projectUsage(db, p.slug),
					agents: p.path ? { ...agentFiles(p.path), prompt: integratePrompt(p.path) } : null,
				})),
			);
		},
		"/api/settings/folders": (req, srv) =>
			localRead(req, srv) ? json(candidateFolders(db)) : json({ error: SETTINGS_LOCAL }, 403),
		"/api/settings/health": async (req, srv) =>
			localRead(req, srv) ? json({ ...(await health(db, { port: h.port, lan: h.lan })), integrate: integrateSummary(db), devices: listDevices(db).length }) : json({ error: SETTINGS_LOCAL }, 403),
		// The setup guide (#welcome) and its checklist: what's set up, checked now (setup.ts). This computer only,
		// like Health: it reads Claude Code's config and the projects' folders.
		"/api/setup": async (req, srv) =>
			localRead(req, srv) ? json(await setupStatus(db, { port: h.port })) : json({ error: SETTINGS_LOCAL }, 403),
		"/api/projects/:slug/logo": async (req) => {
			const p = projects(db).find((p) => p.slug === req.params.slug);
			const logo = p && (await projectLogo(p));
			if (!logo) return new Response("no logo", { status: 404, headers: { "cache-control": "no-store" } });
			return new Response(logo.file, {
				headers: {
					"content-type": logo.type,
					"cache-control": "max-age=3600",
					"content-security-policy": "default-src 'none'; style-src 'unsafe-inline'",
				},
			});
		},
		"/api/search": (req, srv) => {
			const u = new URL(req.url).searchParams;
			const q = (u.get("q") ?? "").trim();
			// Someone who sees only some projects: scoped before each list is cut (access.ts MemberView.scope).
			const w = who(req, srv);
			const scope = w.owner ? undefined : new MemberView(db, w).scope(q);
			return json(q ? search(db, q, u.get("project") || undefined, scope) : { items: [], reports: [], links: [], rulings: [], goals: [] });
		},
		// Rulings, live and retired (rulings.ts): the board's sidebar part and its view.
		"/api/rulings": {
			GET: () => json(listRulings(db, { retired: "all" })),
			POST: jsonOnly(async (req, srv) => {
				try {
					const { project, text, item } = await req.json();
					const id = addRuling(db, { project: String(project ?? ""), text, item: item ? itemId(String(item)) : undefined }, by(req, srv));
					return json(getRuling(db, id), 201);
				} catch (e) {
					return fail(e);
				}
			}),
		},
		"/api/rulings/:id": {
			PATCH: jsonOnly(async (req, srv) => {
				try {
					const { text, project, retired } = await req.json();
					return json(updateRuling(db, Number(req.params.id), { text, project, retired: retired === undefined ? undefined : !!retired }, by(req, srv)));
				} catch (e) {
					return fail(e);
				}
			}),
		},
		// What the Inbox and Agents pages can't build alone: what agents finished since `since` (with the finishing
		// note's first line) and the reports updated since. ?project= (default all), ?since= (any time).
		"/api/today": (req, srv) => {
			const u = new URL(req.url).searchParams;
			return json(todayData(db, u.get("project") || "", u.get("since"), visibleProjects(db, who(req, srv))));
		},
		// Catch up (ui/catchup.js): what agents finished since whoever asks last caught up, on any of their devices.
		// PUT {until}: they've seen it up to then.
		"/api/catchup": {
			GET: (req, srv) => {
				const viewer = who(req, srv);
				const { since, done } = todayData(db, "", caughtUp(db, viewer.person.id), visibleProjects(db, viewer));
				return json({ since, done });
			},
			PUT: jsonOnly(async (req, srv) => {
				try {
					const { until } = await req.json();
					return json({ since: catchUp(db, who(req, srv).person.id, String(until ?? "")) });
				} catch (e) {
					return fail(e);
				}
			}),
		},
		// Live updates for an open page (pulse.ts): a WebSocket, from the board's own page only (its Origin is this
		// board), for a paired device or this computer.
		"/api/live": (req, srv) => {
			if (req.headers.get("upgrade")?.toLowerCase() !== "websocket") return json({ error: "this is a WebSocket" }, 426);
			const origin = req.headers.get("origin");
			const host = req.headers.get("host") ?? new URL(req.url).host;
			if (origin && new URL(origin).host !== host) return json({ error: "only the board's own page" }, 403);
			if (!h.live) return json({ error: "no live updates here" }, 501);
			const device = h.loopback(req, srv) ? null : (h.gate.device(req, srv)?.id ?? null);
			return h.live(req, srv, device) as Response;
		},
		// Queue mode (queue.ts): what waits on you in the order to go through it, notices after; deferred ones apart.
		// The queue, and what's ready to start (plan.ts) beside it.
		// What waits on whoever asks; ?all=1 for everyone's on the board (the Inbox's switch, people.ts).
		"/api/queue": (req, srv) => {
			const u = new URL(req.url).searchParams;
			const project = u.get("project") || "";
			const person = u.get("all") === "1" ? undefined : who(req, srv).person.id;
			return json({ ...buildQueue(db, { project, person }), next: nextUp(db, { project }) });
		},
		// Out of the queue until {until}: "tomorrow", a date, "in 3 days"; "none" brings it back.
		"/api/items/:id/defer": {
			POST: jsonOnly(async (req, srv) => {
				try {
					const { until } = await req.json();
					return json(deferItem(db, itemId(req.params.id), until ?? "tomorrow", by(req, srv)));
				} catch (e) {
					return fail(e);
				}
			}),
		},
		// Take it {over}: your name on it, so nobody else starts it (take.ts); DELETE lets go of it.
		"/api/items/:id/take": {
			POST: jsonOnly(async (req, srv) => {
				try {
					const { over } = await req.json().catch(() => ({}));
					return json(takeFor(db, itemId(req.params.id), who(req, srv).person.id, by(req, srv), { over: over === true }));
				} catch (e) {
					return fail(e);
				}
			}),
			DELETE: jsonOnly(async (req, srv) => {
				try {
					return json(letGo(db, itemId(req.params.id), who(req, srv).person.id, by(req, srv)));
				} catch (e) {
					return fail(e);
				}
			}),
		},
		// Back to the agent with your line {text} ("Go with your recommendation" when empty).
		"/api/items/:id/give-back": {
			POST: jsonOnly(async (req, srv) => {
				try {
					const { text } = await req.json();
					return json(giveBack(db, itemId(req.params.id), String(text ?? ""), by(req, srv)));
				} catch (e) {
					return fail(e);
				}
			}),
		},
		// end: Queue routes
		// Goals: routes (goals.ts). Every goal with its progress and what blocks it; changing them is open like items.
		"/api/goals": {
			GET: (req) => {
				const u = new URL(req.url).searchParams;
				return json(goalsWithStats(db, { project: u.get("project") || undefined }));
			},
			POST: jsonOnly(async (req) => {
				try {
					addGoal(db, await req.json());
					return json(goalsWithStats(db), 201);
				} catch (e) {
					return fail(e);
				}
			}),
		},
		// Each item's goal and where it stands among its project's open goals (rank 1 = the active one): for
		// ordering a queue of work by goal. Keyed by the item's ref; items with no open goal aren't listed.
		"/api/goals/items": (req) => json(Object.fromEntries(itemGoals(db, new URL(req.url).searchParams.get("project") || undefined))),
		"/api/goals/:id": {
			PATCH: jsonOnly(async (req) => {
				try {
					const id = Number(req.params.id);
					const { move, ...patch } = (await req.json()) as GoalPatch & { move?: number };
					updateGoal(db, id, patch);
					if (move) moveGoal(db, id, move);
					return json(goalsWithStats(db));
				} catch (e) {
					return fail(e);
				}
			}),
		},
		// end: Goals routes
		"/api/reports": (req) => json(listReports(db, new URL(req.url).searchParams.get("project") || undefined)),
		// The order of a project's report groups in the sidebar: a rail convenience, so the phone can change it too.
		"/api/projects/:slug/report-order": {
			PUT: jsonOnly(async (req) => {
				try {
					const { groups } = await req.json();
					return json({ groups: setReportOrder(db, req.params.slug, groups) });
				} catch (e) {
					return fail(e);
				}
			}),
		},
		// The order of a project's agent work (order.ts): agents pick in it and the Projects page drags it.
		"/api/projects/:slug/order": {
			PUT: jsonOnly(async (req) => {
				try {
					if (!getProject(db, req.params.slug)) return json({ error: "not found" }, 404);
					const { refs } = await req.json();
					return json({ refs: setOrder(db, req.params.slug, refs) });
				} catch (e) {
					return fail(e);
				}
			}),
		},
		// Autopilot (autopilot.ts): a project's switch, and every one that's on with why it starts nothing now. It
		// starts agents, so it turns on where agents may be started from; off from anywhere they may.
		"/api/autopilot": async () => json(await autopilotStates(db)),
		"/api/projects/:slug/autopilot": {
			PUT: jsonOnly(async (req, srv) => {
				const from = runFrom(req, srv);
				if (!from) return json({ error: "autopilot is turned on and off from the board on this computer, or a phone paired with it" }, 403);
				try {
					const { on } = await req.json();
					if (on === true && from.where === "phone" && !getSetting<boolean>(db, "agents.phone"))
						return json({ error: "Starting agents from a phone is off. To allow it, open Settings → Agents on the computer running Workbench." }, 403);
					const p = setAutopilot(db, req.params.slug, on);
					// A free slot takes its first item now, rather than at the next look.
					if (on) await runAutopilot(db).catch((e) => console.error(`autopilot: ${(e as Error).message}`));
					return json({ project: p, autopilot: (await autopilotStates(db)).find((x) => x.slug === p.slug) ?? { slug: p.slug, on: false, why: "" } });
				} catch (e) {
					return fail(e);
				}
			}),
		},
		"/api/reports/:id": (req) => {
			const r = getReport(db, Number(req.params.id));
			return r ? json(r) : json({ error: "not found" }, 404);
		},
		// A report page's saved inputs. The board passes these on for the page in its frame only.
		"/api/reports/:id/state": {
			GET: (req) => {
				const id = Number(req.params.id);
				if (!getReport(db, id)) return json({ error: "not found" }, 404);
				return new Response(reportState(db, id) ?? "null", { headers: { "content-type": "application/json" } });
			},
			PUT: jsonOnly(async (req) => {
				try {
					if (Number(req.headers.get("content-length")) > REPORT_STATE_MAX) throw new Error("state is too big");
					setReportState(db, Number(req.params.id), await req.text());
					return json({ ok: true });
				} catch (e) {
					return fail(e);
				}
			}),
			DELETE: jsonOnly((req) => {
				try {
					setReportState(db, Number(req.params.id), null);
					return json({ ok: true });
				} catch (e) {
					return fail(e);
				}
			}),
		},
		// A report page's `wb.fetch`: its own project's data source, called here with the source's headers.
		"/api/reports/:id/fetch": {
			POST: jsonOnly(async (req, srv) => {
				if (!boardOnly(req, srv))
					return json({ ok: false, status: 0, error: "data sources answer only the board on this computer (localhost)" }, 403);
				const { name, path, opts } = await req.json().catch(() => ({}));
				return json(await sourceFetch(db, Number(req.params.id), name, path, opts ?? {}));
			}),
		},
		// Status trackers (trackers.ts). A command runs on this computer, so setting one is for the board's own
		// page here only, like data sources; reading, recording and refreshing are open like the rest of the board.
		"/api/trackers": {
			GET: (req) => json(listTrackers(db, new URL(req.url).searchParams.get("project") || undefined)),
			POST: jsonOnly(async (req, srv) => {
				try {
					const body = await req.json();
					if (body?.command && !boardOnly(req, srv)) return json({ error: COMMAND_LOCAL }, 403);
					const t = addTracker(db, body);
					readSoon(t.id);
					return json(t, 201);
				} catch (e) {
					return fail(e);
				}
			}),
		},
		"/api/tracker-presets": () =>
			json(Object.fromEntries(Object.entries(PRESETS).map(([k, { read: _, ...p }]) => [k, p]))),
		"/api/trackers/:id": {
			GET: (req) => {
				const t = getTracker(db, Number(req.params.id));
				return t ? json({ ...t, history: trackerHistory(db, t.id, 200) }) : json({ error: "not found" }, 404);
			},
			PATCH: jsonOnly(async (req, srv) => {
				try {
					const id = Number(req.params.id);
					const body = await req.json();
					const before = getTracker(db, id);
					if (before && body?.command !== undefined && body.command !== before.command && !boardOnly(req, srv))
						return json({ error: COMMAND_LOCAL }, 403);
					const t = updateTracker(db, id, body);
					if (!t.checked_at) readSoon(id);
					return json(t);
				} catch (e) {
					return fail(e);
				}
			}),
			DELETE: jsonOnly((req) => {
				try {
					removeTracker(db, Number(req.params.id));
					return json({ ok: true });
				} catch (e) {
					return fail(e);
				}
			}),
		},
		"/api/trackers/:id/refresh": {
			POST: jsonOnly(async (req, srv) => {
				try {
					return json(await refreshTracker(db, Number(req.params.id), by(req, srv)));
				} catch (e) {
					return fail(e);
				}
			}),
		},
		"/api/trackers/:id/reading": {
			POST: jsonOnly(async (req, srv) => {
				try {
					const { text, reading } = await req.json();
					return json(recordReading(db, Number(req.params.id), reading ?? String(text ?? ""), by(req, srv)));
				} catch (e) {
					return fail(e);
				}
			}),
		},
		// MCP over Streamable HTTP, for agents on this computer (mcp.ts).
		"/mcp": (req, srv) => mcpHttp(req, db, { loopback: loopback(req, srv), cloud: h.cloud, device: jobDevice(req, srv) }),
		// Names and base URLs only; header values never leave the server.
		"/api/sources": (req) => json(listSources(db, new URL(req.url).searchParams.get("project") || undefined)),
		// The page itself, sandboxed: it reads the board only through the frame's postMessage bridge.
		"/r/:id": (req) => {
			const r = getReport(db, Number(req.params.id));
			const v = Number(new URL(req.url).searchParams.get("v")) || undefined;
			const page = r && reportHtml(db, r.id, v);
			if (!r || !page) return new Response("no such report", { status: 404 });
			return new Response(withBridge(page.html, r, page.n), {
				headers: {
					"content-type": "text/html; charset=utf-8",
					"content-security-policy": REPORT_CSP,
					"cache-control": "no-store",
				},
			});
		},
		// Sharing a report through a Cloudflare quick tunnel (see share.ts). Started only from this computer.
		"/api/share/check": async (req, srv) =>
			localRead(req, srv) ? json(await checkShare()) : json({ error: "sharing starts only on this computer" }, 403),
		// Links are as good as the report, so a page that rebinds a name to 127.0.0.1 (a non-localhost Host) gets none.
		"/api/shares": (req, srv) =>
			localRead(req, srv) ? json(listShares()) : json({ error: "sharing starts only on this computer" }, 403),
		"/api/reports/:id/share": {
			POST: jsonOnly(async (req, srv) => {
				if (!boardOnly(req, srv)) return json({ error: "sharing starts only on this computer" }, 403);
				try {
					const { version, hours } = await req.json().catch(() => ({}));
					const id = Number(req.params.id);
					return json(
						await startShare(db, id, Number(version) || undefined, hours == null ? undefined : Number(hours)),
						201,
					);
				} catch (e) {
					return fail(e);
				}
			}),
			DELETE: jsonOnly((req, srv) => {
				if (!boardOnly(req, srv)) return json({ error: "sharing starts only on this computer" }, 403);
				stopShare(Number(req.params.id));
				return json(listShares());
			}),
		},
		"/api/reports/:id/share/extend": {
			POST: jsonOnly((req, srv) => {
				if (!boardOnly(req, srv)) return json({ error: "sharing starts only on this computer" }, 403);
				try {
					return json(extendShare(Number(req.params.id)));
				} catch (e) {
					return fail(e);
				}
			}),
		},
		"/api/links": {
			GET: () => json(listLinks(db)),
			POST: jsonOnly(async (req) => {
				try {
					return json({ id: addLink(db, await req.json()) }, 201);
				} catch (e) {
					return fail(e);
				}
			}),
		},
		// Fetched once and kept in the database; a failed lookup is retried after a day.
		"/api/links/:id/icon": async (req) => {
			const id = Number(req.params.id);
			let row = linkIcon(db, id);
			if (!row) return new Response("not found", { status: 404 });
			const checked = row.icon_checked_at ? Date.parse(row.icon_checked_at.replace(" ", "T") + "Z") : 0;
			if (!row.icon && Date.now() - checked > 86400e3) {
				storeIcon(db, id, await findIcon(row.url, row.icon_url));
				row = linkIcon(db, id)!;
			}
			if (!row.icon) return new Response("no icon", { status: 404, headers: { "cache-control": "no-store" } });
			return new Response(new Uint8Array(row.icon), {
				headers: {
					"content-type": row.icon_type,
					"cache-control": "max-age=86400",
					"content-security-policy": "default-src 'none'; style-src 'unsafe-inline'",
				},
			});
		},
		"/api/links/icons/refresh": {
			POST: jsonOnly(() => {
				clearIcon(db);
				return json(listLinks(db));
			}),
		},
		"/api/links/:id": {
			PATCH: jsonOnly(async (req) => {
				try {
					updateLink(db, Number(req.params.id), await req.json());
					return json(listLinks(db));
				} catch (e) {
					return fail(e);
				}
			}),
			DELETE: jsonOnly((req) => {
				try {
					removeLink(db, Number(req.params.id));
					return json(listLinks(db));
				} catch (e) {
					return fail(e);
				}
			}),
		},
		"/api/vault": {
			GET: async (req, srv) => (await vaultGate(req, srv, { auth: false })) ?? json(vaultInfo(db)),
			POST: jsonOnly(async (req, srv) => {
				const no = await vaultGate(req, srv, { auth: false });
				if (no) return no;
				try {
					setupVault(db, await req.json());
					return json(vaultInfo(db), 201);
				} catch (e) {
					return fail(e);
				}
			}),
		},
		"/api/vault/rekey": {
			POST: jsonOnly(async (req, srv) => {
				const no = await vaultGate(req, srv);
				if (no) return no;
				try {
					const { secrets, ...v } = await req.json();
					rekeyVault(db, v, secrets);
					return json(vaultInfo(db));
				} catch (e) {
					return fail(e);
				}
			}),
		},
		// What agents asked of the vault (vaultask.ts): secrets by id, which the unlocked page names.
		"/api/vault/access": {
			GET: async (req, srv) => (await vaultGate(req, srv)) ?? json(vaultAccessLog(db)),
		},
		"/api/secrets": {
			GET: async (req, srv) => (await vaultGate(req, srv)) ?? json(listSecrets(db)),
			POST: jsonOnly(async (req, srv) => {
				const no = await vaultGate(req, srv);
				if (no) return no;
				try {
					return json({ id: addSecret(db, await req.json()) }, 201);
				} catch (e) {
					return fail(e);
				}
			}),
		},
		"/api/secrets/:id": {
			GET: async (req, srv) => {
				const no = await vaultGate(req, srv);
				if (no) return no;
				const value = secretValue(db, Number(req.params.id));
				return value ? json({ value }) : json({ error: "not found" }, 404);
			},
			PATCH: jsonOnly(async (req, srv) => {
				const no = await vaultGate(req, srv);
				if (no) return no;
				try {
					updateSecret(db, Number(req.params.id), await req.json());
					return json(listSecrets(db));
				} catch (e) {
					return fail(e);
				}
			}),
			DELETE: jsonOnly(async (req, srv) => {
				const no = await vaultGate(req, srv);
				if (no) return no;
				try {
					removeSecret(db, Number(req.params.id));
					return json(listSecrets(db));
				} catch (e) {
					return fail(e);
				}
			}),
		},
		"/api/git": async (req) => {
			const only = new URL(req.url).searchParams.get("project");
			return json(await Promise.all(projects(db).filter((p) => (only ? p.slug === only : !p.archived_at)).map((p) => repoStateOf(p, 0))));
		},
		"/api/items": {
			GET: (req) => {
				const u = new URL(req.url).searchParams;
				const f: ItemFilter = {
					project: u.get("project") || undefined,
					owner: (u.get("owner") || undefined) as ItemFilter["owner"],
					kind: (u.get("kind") || undefined) as ItemFilter["kind"],
					q: u.get("q") || undefined,
					status: u.get("status")?.split(",") as ItemFilter["status"],
					goal: u.get("goal") === "none" ? "none" : u.get("goal") ? Number(u.get("goal")) : undefined,
				};
				const items = listItems(db, f);
				// The board needs closed items for counts, area suggestions and the reader's first paint.
				// Agents and Done have their own feeds. The reader fetches the complete item by id.
				if (u.get("view") === "board") return json(items.map((item) => {
					if (item.status !== "done" && item.status !== "dropped") return item;
					const { id, ref, project, title, kind, owner, status, area, goal_id, created_at, done_at, version } = item;
					return { id, ref, project, title, kind, owner, status, area, goal_id, created_at, done_at, version };
				}));
				// Older pages request just the omission of closed bodies.
				if (u.get("bodies") === "open") for (const i of items) if (!["todo", "doing", "waiting"].includes(i.status)) delete (i as { body?: string }).body;
				return json(items);
			},
			POST: jsonOnly(async (req, srv) => {
				try {
					// The one way items are filed (filing.ts). What people file on the page is never checked.
					const body = await req.json();
					if (body.answer || body.picks || body.answer_source) throw new Error("File the item first, then answer the decision.");
					return json({ id: (await fileItem(db, { who: { person: who(req, srv).person.id, board: true }, item: body, author: by(req, srv, "web"), byAgent: false })).id }, 201);
				} catch (e) {
					return fail(e);
				}
			}),
		},
		"/api/items/:id": {
			GET: (req) => {
				const id = resolveItem(db, req.params.id);
				// member_wrote: a member wrote or changed it, or what it waits on (dispatch.ts): agents wait for the owner.
				return id === undefined ? json({ error: "not found" }, 404) : json({ ...getItem(db, id), member_wrote: memberWrote(db, id) });
			},
			PATCH: jsonOnly(async (req, srv) => {
				try {
					const patch = await req.json();
					if ("answer" in patch || "picks" in patch || "answer_source" in patch) throw new Error("Use Answer or Change answer to record a decision.");
					const id = itemId(req.params.id);
					const actor = { person: who(req, srv).person.id, board: true, version: patch.version };
					delete patch.version;
					db.transaction(() => {
						const i = getItem(db, id)!;
						checkVersion(i, actor.version);
						const reopen = ["done", "dropped"].includes(i.status) && patch.status === "todo";
						if (!reopen && (patch.status || patch.owner || patch.project || patch.session !== undefined || patch.branch !== undefined))
							guardWrite(db, id, actor, patch.status);
						if (patch.status === "doing" && i.owner === "agent") claim(db, id, actor, patch, by(req, srv, "web"));
						else updateItem(db, id, patch, by(req, srv, "web"));
					}).immediate();
					return json(getItem(db, itemId(req.params.id)));
				} catch (e) {
					return fail(e);
				}
			}),
		},
		// OK for agents: what a member wrote on it may reach an agent, which may then start on it by itself again.
		"/api/items/:id/agents-ok": {
			POST: jsonOnly((req, srv) => {
				if (!boardOnly(req, srv)) return json({ error: SETTINGS_LOCAL }, 403);
				try {
					const id = itemId(req.params.id);
					okForAgents(db, id);
					addNote(db, id, "OK for agents: what a member wrote here may reach an agent", by(req, srv));
					// The ruling its answer would have made, held back while it was a member's (rulings.ts).
					if (getItem(db, id)?.kind === "decision") draftRuling(db, id, by(req, srv));
					return json({ ...getItem(db, id), member_wrote: memberWrote(db, id) });
				} catch (e) {
					return fail(e);
				}
			}),
		},
		"/api/items/:id/answer": {
			POST: jsonOnly(async (req, srv) => {
				try {
					const { answer, shortcut } = await req.json();
					resolveAsk(db, itemId(req.params.id), { answer, shortcut }, by(req, srv));
					return json(getItem(db, itemId(req.params.id)));
				} catch (e) {
					return fail(e);
				}
			}),
		},
		// An answer taken back: the decision is open again (asks.ts reopenAsk).
		"/api/items/:id/reopen": {
			POST: jsonOnly((req, srv) => {
				try {
					return json(reopenAsk(db, itemId(req.params.id), by(req, srv)));
				} catch (e) {
					return fail(e);
				}
			}),
		},
		// A notice: Got it (a review: No objections), or an objection in your words, back to the agent (asks.ts).
		"/api/items/:id/ack": {
			POST: jsonOnly((req, srv) => {
				try {
					return json(resolveAsk(db, itemId(req.params.id), { ack: true }, by(req, srv)));
				} catch (e) {
					return fail(e);
				}
			}),
		},
		"/api/items/:id/object": {
			POST: jsonOnly(async (req, srv) => {
				try {
					const { text } = await req.json();
					return json(resolveAsk(db, itemId(req.params.id), { object: String(text ?? "") }, by(req, srv)));
				} catch (e) {
					return fail(e);
				}
			}),
		},
		// Pictures you add on the board: base64 in JSON, like every other write, checked and shrunk like an agent's.
		// Agents the board starts (dispatch.ts): the limits and what's used, whether this client may start one,
		// recent runs; one run with its output; start (on an agent's to-do, one of yours handed over, answering an ask
		// first, or only to explain the item); stop.
		"/api/runs": {
			GET: async (req, srv) => {
				const item = new URL(req.url).searchParams.get("item");
				if (item) return json(listRuns(db, { item: itemId(item), limit: 10 }));
				// Someone who sees only some projects: their runs, before the newest 30 are taken.
				return json(await runsInfo(db, runFrom(req, srv), visibleProjects(db, who(req, srv))));
			},
			POST: jsonOnly(async (req, srv) => {
				const from = runFrom(req, srv);
				if (!from) return json({ error: "agents start only from the board on this computer, or a phone paired with it" }, 403);
				try {
					// take: one of your own tasks, handed to the agent first. explain: a run that only says what the item is.
					const { item, answer, shortcut, object, choices, take, explain } = await req.json();
					const how = answer !== undefined ? { answer, shortcut: shortcut === true } : object !== undefined ? { object: String(object) } : {};
					const once = checkChoices(choices);
					if ((once.mode === "bypassPermissions" || once.mode === "danger-full-access") && from.where !== "local") return json({ error: BYPASS_LOCAL }, 403);
					const run = await startRun(db, itemId(String(item)), from, { ...how, choices: once, take: take === true, explain: explain === true });
					return json({ run, item: getItem(db, answer !== undefined ? itemId(String(item)) : run.item_id) }, 201);
				} catch (e) {
					return fail(e);
				}
			}),
		},
		// Jobs (jobs.ts): long work on a computer, reported by whoever runs it (`wb job run`, the MCP tool `job`). Read
		// like items; written like items, from this computer or a paired device. Every report counts as a word from it.
		// `github`: each project's GitHub Actions runs, which the board reads itself (ghruns.ts); never fails the jobs.
		"/api/jobs": {
			GET: async (req, srv) => {
				const since = new URL(req.url).searchParams.get("since");
				try {
					const jobs = jobsView(db, { since, projects: visibleProjects(db, who(req, srv)) });
					return json({ ...jobs, github: await githubRuns(db, { since }) });
				} catch (e) {
					return fail(e);
				}
			},
			POST: jsonOnly(async (req, srv) => {
				try {
					const b = await req.json();
					// A member's job is theirs, on their own device: never filed as someone else's, or another computer's.
					const w = who(req, srv);
					if (!w.owner) Object.assign(b, { by: w.person.name, device: w.device?.name || w.person.name });
					const job = startJob(db, {
						title: b.title,
						device: typeof b.device === "string" && b.device.trim() ? b.device : jobDevice(req, srv),
						project: b.project || undefined,
						item: b.item,
						command: b.command,
						eta_minutes: b.eta_minutes ?? undefined,
						pid: b.pid ?? undefined,
						by: b.by,
						cwd: typeof b.cwd === "string" ? b.cwd : undefined,
					});
					return json(job, 201);
				} catch (e) {
					return fail(e);
				}
			}),
		},
		"/api/jobs/:id": {
			GET: (req) => {
				const job = getJob(db, Number(req.params.id));
				return job ? json(job) : json({ error: "no such job" }, 404);
			},
			PATCH: jsonOnly(async (req, srv) => {
				const mine = notTheirJob(req, srv);
				if (mine) return mine;
				try {
					const { progress, note, eta_minutes } = await req.json().catch(() => ({}));
					return json(updateJob(db, Number(req.params.id), { progress, note, eta_minutes }));
				} catch (e) {
					return fail(e);
				}
			}),
		},
		"/api/jobs/:id/end": {
			POST: jsonOnly(async (req, srv) => {
				const mine = notTheirJob(req, srv);
				if (mine) return mine;
				try {
					const { status, exit_code, note } = await req.json().catch(() => ({}));
					return json(endJob(db, Number(req.params.id), { status, exit_code, note }));
				} catch (e) {
					return fail(e);
				}
			}),
		},
		// The Agents place (agents.ts): running, waiting to be merged, stuck and finished, in one answer; and Merge it, a run
		// that lands a done item's branch.
		"/api/agents": async (req, srv) => {
			const u = new URL(req.url).searchParams;
			try {
				return json(await agentsView(db, { project: u.get("project") || "*", since: u.get("since") || undefined, visible: visibleProjects(db, who(req, srv)) }, runFrom(req, srv)));
			} catch (e) {
				return fail(e);
			}
		},
		// What a done item's branch changes against the main branch (landing.ts): the reader's file list.
		"/api/items/:id/diff": async (req) => {
			try {
				return json(await itemDiff(db, itemId(req.params.id)));
			} catch (e) {
				return fail(e);
			}
		},
		"/api/items/:id/land": {
			POST: jsonOnly(async (req, srv) => {
				const from = runFrom(req, srv);
				if (!from) return json({ error: "agents start only from the board on this computer, or a phone paired with it" }, 403);
				try {
					const run = await landItem(db, itemId(req.params.id), from);
					return json({ run, item: getItem(db, run.item_id) }, 201);
				} catch (e) {
					return fail(e);
				}
			}),
		},
		"/api/runs/test": {
			POST: jsonOnly(async (req, srv) => {
				if (!boardOnly(req, srv)) return json({ error: SETTINGS_LOCAL }, 403);
				const { command } = await req.json().catch(() => ({}));
				return json(await testCommand(String(command || limits(db).command)));
			}),
		},
		"/api/runs/prompt/:id": (req) => {
			try {
				return json({ prompt: runPrompt(db, getItem(db, itemId(req.params.id))!) });
			} catch (e) {
				return fail(e);
			}
		},
		"/api/runs/:id": (req) => {
			const r = getRun(db, Number(req.params.id));
			return r ? json(r) : json({ error: "no such run" }, 404);
		},
		// What the agent said and did, parsed from its output (dispatch.ts RunEvent), while it runs and after: the run
		// (without its tail) and its events after number `after` (none given: from the start).
		"/api/runs/:id/events": (req) => {
			const r = getRun(db, Number(req.params.id));
			if (!r) return json({ error: "no such run" }, 404);
			const raw = new URL(req.url).searchParams.get("after");
			const after = raw === null || raw === "" || !Number.isFinite(Number(raw)) ? -1 : Number(raw);
			const events = runEvents(db, r.id, after);
			const { tail: _, command: __, ...run } = r;
			return json({ run, events, next: events.at(-1)?.n ?? after, permissions: runPermissions(db, r.id) });
		},
		// While a run goes (live.ts). Tell: { message } reaches it on its stdin, or continues its session once it has
		// ended. Permissions: its permission prompt files one (the relay of a run's `wb mcp` on the cloud board), asks
		// how it stands (?wait=s, at most 25), and you answer it ({ answer: allow | run | deny }), from a phone too.
		"/api/runs/:id/tell": {
			POST: jsonOnly(async (req, srv) => {
				const from = runFrom(req, srv);
				if (!from) return json({ error: "messages go to agents only from the board on this computer, or a phone paired with it" }, 403);
				try {
					const { message } = await req.json();
					const out = await tellRun(db, Number(req.params.id), String(message ?? ""), from);
					return json(out, out.continued ? 201 : out.queued ? 202 : 200);
				} catch (e) {
					return fail(e);
				}
			}),
		},
		"/api/runs/:id/permissions": {
			POST: jsonOnly(async (req, srv) => {
				if (!loopback(req, srv) && !gate.device(req, srv)) return json({ error: "only a run's own MCP server asks this" }, 403);
				try {
					return json({ permission: askPermission(db, Number(req.params.id), await req.json()) }, 201);
				} catch (e) {
					return fail(e);
				}
			}),
		},
		"/api/permissions": () => json(pendingPermissions(db)),
		"/api/permissions/:id": {
			GET: async (req) => {
				const wait = Math.max(0, Math.min(25, Number(new URL(req.url).searchParams.get("wait")) || 0));
				try {
					return json({ permission: await waitPermission(db, Number(req.params.id), wait * 1000) });
				} catch (e) {
					return fail(e);
				}
			},
			POST: jsonOnly(async (req, srv) => {
				const from = runFrom(req, srv);
				if (!from) return json({ error: "permissions are answered only from the board on this computer, or a phone paired with it" }, 403);
				try {
					const { answer } = await req.json();
					return json({ permission: answerPermission(db, Number(req.params.id), answer, from.by ?? "kostas") });
				} catch (e) {
					return fail(e);
				}
			}),
		},
		// Continue: a new run that resumes this run's Claude Code session with { message } as the prompt.
		"/api/runs/:id/continue": {
			POST: jsonOnly(async (req, srv) => {
				const from = runFrom(req, srv);
				if (!from) return json({ error: "agents start only from the board on this computer, or a phone paired with it" }, 403);
				try {
					const { message } = await req.json();
					const run = await continueRun(db, Number(req.params.id), String(message ?? ""), from);
					return json({ run, item: getItem(db, run.item_id) }, 201);
				} catch (e) {
					return fail(e);
				}
			}),
		},
		"/api/runs/:id/stop": {
			POST: jsonOnly(async (req, srv) => {
				if (!runFrom(req, srv)) return json({ error: "runs stop only from the board on this computer, or a phone paired with it" }, 403);
				try {
					return json(await stopRun(db, Number(req.params.id), by(req, srv)));
				} catch (e) {
					return fail(e);
				}
			}),
		},
		// Move to Claude Desktop: a run that's going stops here (as Stop), marked moved; the page opens its link.
		"/api/runs/:id/move": {
			POST: jsonOnly(async (req, srv) => {
				if (!runFrom(req, srv)) return json({ error: "runs stop only from the board on this computer, or a phone paired with it" }, 403);
				try {
					return json(await moveRun(db, Number(req.params.id)));
				} catch (e) {
					return fail(e);
				}
			}),
		},
		// An item's own model, effort and mode for its runs ({ model, effort, mode }: a value, '' or null for the
		// board's default). Whoever may start runs may set it; Bypass permissions only the board on this computer.
		"/api/items/:id/agent": {
			PUT: jsonOnly(async (req, srv) => {
				const from = runFrom(req, srv);
				if (!from) return json({ error: "an item's agent choice changes only from the board on this computer, or a phone paired with it" }, 403);
				try {
					const patch = await req.json();
					if ((patch?.mode === "bypassPermissions" || patch?.mode === "danger-full-access") && from.where !== "local") return json({ error: BYPASS_LOCAL }, 403);
					return json(setItemChoice(db, itemId(req.params.id), patch));
				} catch (e) {
					return fail(e);
				}
			}),
		},
		"/api/runs/:id/desktop": {
			POST: jsonOnly(async (req, srv) => {
				if (!boardOnly(req, srv)) return json({ error: "a run opens in Claude Desktop only from the board on this computer" }, 403);
				try {
					return json(openInDesktop(db, Number(req.params.id)));
				} catch (e) {
					return fail(e);
				}
			}),
		},
		"/api/items/:id/images": {
			POST: jsonOnly(async (req, srv) => {
				try {
					const id = itemId(req.params.id);
					const { data, caption } = await req.json();
					if (typeof data !== "string" || !data) throw new Error("no image");
					addImage(db, id, await prepareImage(Buffer.from(data.replace(/^data:[^,]*,/, ""), "base64"), "that file"), String(caption ?? ""), by(req, srv));
					return json(getItem(db, id), 201);
				} catch (e) {
					return fail(e);
				}
			}),
		},
		// Running a check on a device, step by step (checkruns.ts): the steps with the results so far, a step's
		// pass or fail, its photos, finishing (done, or a bug per failed step) and starting over.
		"/api/items/:id/check": { GET: (req) => { try { return json(runState(db, itemId(req.params.id))); } catch (e) { return fail(e); } } },
		"/api/items/:id/check/steps/:n": {
			PUT: jsonOnly(async (req, srv) => {
				try {
					const { result, words } = await req.json();
					return json(saveStep(db, itemId(req.params.id), Number(req.params.n) - 1, { result: String(result ?? ""), words }, deviceOf(req, srv), by(req, srv)));
				} catch (e) {
					return fail(e);
				}
			}),
		},
		"/api/items/:id/check/steps/:n/photos": {
			POST: jsonOnly(async (req, srv) => {
				try {
					const { data } = await req.json();
					if (typeof data !== "string" || !data) throw new Error("no image");
					const image = await prepareImage(Buffer.from(data.replace(/^data:[^,]*,/, ""), "base64"), "that file");
					return json(addStepPhoto(db, itemId(req.params.id), Number(req.params.n) - 1, image, deviceOf(req, srv), by(req, srv)), 201);
				} catch (e) {
					return fail(e);
				}
			}),
		},
		"/api/items/:id/check/steps/:n/photos/:image": {
			DELETE: jsonOnly((req, srv) => {
				try {
					return json(removeStepPhoto(db, itemId(req.params.id), Number(req.params.n) - 1, Number(req.params.image), by(req, srv)));
				} catch (e) {
					return fail(e);
				}
			}),
		},
		"/api/items/:id/check/finish": {
			POST: jsonOnly((req, srv) => {
				try {
					return json(finishRun(db, itemId(req.params.id), deviceOf(req, srv), by(req, srv)));
				} catch (e) {
					return fail(e);
				}
			}),
		},
		"/api/items/:id/check/reset": {
			POST: jsonOnly((req, srv) => {
				try {
					return json(startOver(db, itemId(req.params.id), by(req, srv)));
				} catch (e) {
					return fail(e);
				}
			}),
		},
		// Pictures on items. The type was checked when it came in; the headers make sure a browser never treats one as a page.
		"/api/images/:id": {
			GET: (req) => {
				const row = imageData(db, Number(req.params.id));
				if (!row) return new Response("not found", { status: 404 });
				return new Response(new Uint8Array(row.data), {
					headers: {
						"content-type": row.type,
						"cache-control": "private, max-age=86400",
						"x-content-type-options": "nosniff",
						"content-security-policy": "default-src 'none'; style-src 'unsafe-inline'",
					},
				});
			},
			DELETE: jsonOnly((req, srv) => {
				try {
					return json(getItem(db, removeImage(db, Number(req.params.id), by(req, srv))));
				} catch (e) {
					return fail(e);
				}
			}),
			PATCH: jsonOnly(async (req, srv) => {
				try {
					const { caption } = await req.json();
					return json(getItem(db, setImageCaption(db, Number(req.params.id), String(caption ?? ""), by(req, srv))));
				} catch (e) {
					return fail(e);
				}
			}),
		},
		"/api/code": async (req) => {
			const asked = codeAsked(db, new URL(req.url));
			if ("error" in asked) return json({ error: asked.error }, 404);
			return json(codePick(await projectCode(asked.project), asked.pick));
		},
		"/api/items/:id/notes": {
			POST: jsonOnly(async (req, srv) => {
				try {
					const { text } = await req.json();
					if (!text?.trim()) throw new Error("empty note");
					addNote(db, itemId(req.params.id), text.trim(), by(req, srv));
					return json(getItem(db, itemId(req.params.id)));
				} catch (e) {
					return fail(e);
				}
			}),
		},
	})));
}
