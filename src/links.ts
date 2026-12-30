import type { Db } from "./db";

// Keep the old table shapes so earlier backups and paired computers can still transfer their data.
export function createLegacyLinkTables(db: Db) {
	db.run(`CREATE TABLE IF NOT EXISTS item_links (
		item_id INTEGER NOT NULL REFERENCES items(id) ON DELETE CASCADE,
		blocker_id INTEGER NOT NULL REFERENCES items(id) ON DELETE CASCADE,
		created_at TEXT NOT NULL DEFAULT (datetime('now')),
		PRIMARY KEY (item_id, blocker_id)
	)`);
	db.run("CREATE INDEX IF NOT EXISTS item_links_blocker ON item_links(blocker_id)");
	// Keep original notes in backups. Do not present old generated notices as instructions to an agent.
	db.run(`CREATE VIEW IF NOT EXISTS visible_notes AS SELECT * FROM notes
		WHERE NOT (text GLOB 'Waits on wb-????' OR text GLOB 'Waits on wb-???? (*)'
			OR text GLOB 'Waits on wb-????, wb-*' OR text GLOB 'Waits on wb-???? (*), wb-*'
			OR (author = 'workbench' AND text GLOB 'Unblocked: wb-???? was *'))`);
	// Historical resolutions stay available for audit.
	db.run(`CREATE TABLE IF NOT EXISTS item_resolutions (
		id INTEGER PRIMARY KEY, item_id INTEGER NOT NULL REFERENCES items(id) ON DELETE CASCADE,
		blocker_id INTEGER NOT NULL REFERENCES items(id) ON DELETE CASCADE,
		outcome TEXT NOT NULL, answer TEXT NOT NULL, resolved_at TEXT NOT NULL DEFAULT (datetime('now')), revoked_at TEXT
	)`);
	db.run("CREATE INDEX IF NOT EXISTS resolution_blocker ON item_resolutions(blocker_id, revoked_at)");
	db.run(`CREATE TABLE IF NOT EXISTS resume_requests (
		id INTEGER PRIMARY KEY, item_id INTEGER NOT NULL REFERENCES items(id) ON DELETE CASCADE,
		resolution INTEGER NOT NULL UNIQUE REFERENCES item_resolutions(id) ON DELETE CASCADE,
		auto INTEGER NOT NULL, state TEXT NOT NULL DEFAULT 'pending', attempt TEXT,
		created_at TEXT NOT NULL DEFAULT (datetime('now'))
	)`);
	db.run("CREATE UNIQUE INDEX IF NOT EXISTS pending_resume ON resume_requests(item_id) WHERE state = 'pending'");
}

// Idempotent on startup and after importing an older board. A manual hold has no link and stays put.
// A formerly linked request cannot authorize a launch, even if its answer is later withdrawn.
export const RETIRE_DEPENDENCIES = [
	`UPDATE items SET status = CASE WHEN status = 'waiting' THEN 'todo' ELSE status END,
		needs_review = 0, version = version + 1, updated_at = datetime('now')
		WHERE needs_review != 0 OR (status = 'waiting' AND id IN (SELECT item_id FROM item_links))`,
	"UPDATE resume_requests SET state = 'cancelled' WHERE state = 'pending'",
	"DELETE FROM item_links",
];
