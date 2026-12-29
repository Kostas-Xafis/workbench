import { expect, test } from "bun:test";
import { createSchema, listReports, publishReport, reportHtml, reportState, setReportState } from "../src/db";
import { freshDb } from "./helpers";

test("upgrading removes generated Day reports, their versions, parts and state", () => {
	const db = freshDb();
	const publish = (name: string, html: string, grp = "Days") =>
		publishReport(db, { project: "demo", name, html, grp }).id;
	const generated = '<meta name="wb-day" content="final:x:1">';
	const day = publish("day-2026-11-10", generated);
	publish("day-2026-11-10", generated + " updated");
	db.run("INSERT INTO report_parts(version_id, i, html) SELECT id, 1, 'tail' FROM report_versions");
	setReportState(db, day, "[1]");

	// A report can have both manual and generated versions under the same name.
	const mixed = publish("day-2026-11-11", generated);
	publish("day-2026-11-11", "manual");
	setReportState(db, mixed, "[2]");
	const manual = publish("day-2026-11-12", "another manual page");
	const otherGroup = publish("day-2026-11-13", generated, "Plans");
	const otherName = publish("day-notes", generated);

	createSchema(db);
	createSchema(db);
	expect(listReports(db).map((r) => r.id).sort()).toEqual([mixed, manual, otherGroup, otherName]);
	expect(reportHtml(db, day)).toBeNull();
	expect(reportHtml(db, mixed, 1)).toBeNull();
	expect(reportHtml(db, mixed)).toEqual({ n: 2, html: "manual" });
	expect(reportState(db, mixed)).toBe("[2]");
	expect(db.query("SELECT json FROM report_state").values()).toEqual([["[2]"]]);
	expect(db.query("SELECT count(*) FROM report_versions").values()).toEqual([[4]]);
	expect(db.query("SELECT count(*) FROM report_parts").values()).toEqual([[0]]);
});
