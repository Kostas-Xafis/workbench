// Live updates (pulse.ts): what a page is told and when. "changed" at once and at most every CHANGED_MS in a burst;
// who has what open, by person, never yourself, only items you may see; the stamp that notices other processes.
import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { addItem, addProject, updateProject } from "../src/db";
import { addOrg } from "../src/orgs";
import { addDevice } from "../src/devices";
import { addPerson, giveOrg } from "../src/people";
import { CHANGED_MS, dbStamp, presenceFor, Pulse, readFromPage, type Peer, type ToPage } from "../src/pulse";
import { freshDb } from "./helpers";

describe("what a page says", () => {
	test("an item it opened, none, or nothing at all", () => {
		expect(readFromPage('{"t":"open","item":12}')).toEqual({ t: "open", item: 12 });
		expect(readFromPage('{"t":"open","item":null}')).toEqual({ t: "open", item: null });
		expect(readFromPage('{"t":"open","item":"x"}')).toEqual({ t: "open", item: null });
		expect(readFromPage(new TextEncoder().encode('{"t":"open","item":3}').buffer)).toEqual({ t: "open", item: 3 });
		expect(readFromPage("ping")).toBeNull();
		expect(readFromPage('{"t":"drop tables"}')).toBeNull();
	});
});

describe("who has what open", () => {
	test("everyone else's, by person, once each; never your own; only what you see", () => {
		const db = freshDb();
		addProject(db, { slug: "secret", name: "Secret", path: "" });
		addOrg(db, "Acme");
		updateProject(db, "demo", { org: "acme" });
		const maria = addPerson(db, "Maria");
		giveOrg(db, maria.id, "acme");
		const shared = addItem(db, { title: "Shared", project: "demo" });
		const hidden = addItem(db, { title: "Owner only", project: "secret" });
		const mPhone = addDevice(db, { name: "Maria's phone", person: maria.id }).device.id;
		const mLaptop = addDevice(db, { name: "Maria's laptop", person: maria.id }).device.id;
		const kPhone = addDevice(db, { name: "Konstantinos's phone" }).device.id;
		const peers: Peer[] = [
			{ id: "k-here", device: null, item: shared },
			{ id: "k-phone", device: kPhone, item: hidden },
			{ id: "m-phone", device: mPhone, item: shared },
			{ id: "m-laptop", device: mLaptop, item: shared },
		];
		const p = presenceFor(db, peers);
		// Kostas sees Maria once on the shared item (two devices), and not himself on the hidden one.
		expect(p.get("k-here")).toEqual({ [shared]: ["Maria"] });
		expect(p.get("k-phone")).toEqual({ [shared]: ["Maria"] });
		// A page that says it has an item open that its person can't see counts for nobody.
		const sneaky = presenceFor(db, [peers[0], { id: "m-sneaky", device: mPhone, item: hidden }]);
		expect(sneaky.get("k-here")).toEqual({});
		// Maria sees Kostas on the shared item, nothing of the item she can't see, and not her own other device.
		expect(p.get("m-phone")).toEqual({ [shared]: ["Konstantinos"] });
		expect(p.get("m-laptop")).toEqual({ [shared]: ["Konstantinos"] });
	});
});

describe("telling pages", () => {
	function rig() {
		const db = freshDb();
		const peers: Peer[] = [
			{ id: "a", device: null, item: null },
			{ id: "b", device: null, item: null },
		];
		const got: [string, ToPage][] = [];
		let now = 1_000_000;
		const pulse = new Pulse(db, () => peers, (p, m) => got.push([p.id, m]), () => now);
		return { db, peers, got, pulse, tick: (ms: number) => (now += ms) };
	}

	test("a write: every page hears at once; a burst ends with one more, not one each", async () => {
		const { got, pulse, tick } = rig();
		pulse.changed();
		expect(got).toEqual([["a", { t: "changed" }], ["b", { t: "changed" }]]);
		got.length = 0;
		pulse.changed();
		pulse.changed();
		pulse.changed();
		expect(got).toEqual([]);
		tick(CHANGED_MS);
		await Bun.sleep(CHANGED_MS + 50);
		expect(got).toEqual([["a", { t: "changed" }], ["b", { t: "changed" }]]);
		pulse.stop();
	});

	test("a page that joins is told who has what open; others only when their view moved", () => {
		const { db, peers, got, pulse } = rig();
		addOrg(db, "Acme");
		updateProject(db, "demo", { org: "acme" });
		const maria = addPerson(db, "Maria");
		giveOrg(db, maria.id, "acme");
		const item = addItem(db, { title: "One", project: "demo" });
		const mPhone = addDevice(db, { name: "M", person: maria.id }).device.id;
		pulse.joined(peers[0]);
		// Two people on the board (Kostas and Maria): a team, so cards say whose agent.
		expect(got).toEqual([["a", { t: "presence", open: {}, team: true }], ["b", { t: "presence", open: {}, team: true }]]);
		got.length = 0;
		const m: Peer = { id: "m", device: mPhone, item: null };
		peers.push(m);
		pulse.joined(m);
		expect(got).toEqual([["m", { t: "presence", open: {}, team: true }]]);
		got.length = 0;
		m.item = item;
		pulse.moved();
		expect(got).toEqual([["a", { t: "presence", open: { [item]: ["Maria"] }, team: true }], ["b", { t: "presence", open: { [item]: ["Maria"] }, team: true }]]);
		got.length = 0;
		// She leaves: the owner's pages hear it, once.
		peers.pop();
		pulse.moved();
		expect(got).toEqual([["a", { t: "presence", open: {}, team: true }], ["b", { t: "presence", open: {}, team: true }]]);
	});
});

describe("noticing other processes", () => {
	test("the stamp moves when another connection commits, and when this one writes", () => {
		const db = freshDb();
		const before = dbStamp(db);
		const other = new Database(db.filename);
		other.run("INSERT INTO projects (slug, name) VALUES ('other', 'From wb')");
		other.close();
		const after = dbStamp(db);
		expect(after.split(".")[0]).not.toBe(before.split(".")[0]);
		addItem(db, { title: "Here", project: "demo" });
		expect(dbStamp(db).split(".")[1]).not.toBe(after.split(".")[1]);
	});
});
