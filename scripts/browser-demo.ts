// Started only by the desktop shim, with a temporary home. Bind the real board server
// to an OS-assigned port and tell the parent where to find it once it is listening.
import { join } from "node:path";
import { addItem, addProject, DB_PATH, open } from "../src/db";
import { PORT, serve } from "../src/server";

const home = process.env.HOME;
if (!home || DB_PATH !== join(home, "demo.db") || PORT !== 0 || await Bun.file(DB_PATH).exists())
	throw new Error("The browser demo requires a fresh temporary database and an ephemeral port.");
const db = open();
addProject(db, { slug: "notes", name: "Notebook", path: home });
addItem(db, {
	project: "notes", kind: "decision", title: "When should the morning digest arrive?",
	body: "Choose the time that works best for you.", options: ["Morning", "Evening"], recommended: "Morning",
});
addItem(db, { project: "notes", title: "Review the inbox design" });
db.close();
// Reserve stdout for the port. The server logs backup and maintenance events.
console.log = console.error;
const server = serve();
process.stdout.write(String(server.port) + "\n");
// Also stop if the window's process disappears without running its cleanup.
process.stdin.resume();
process.stdin.on("end", () => process.exit(0));
