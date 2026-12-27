import { expect, test } from "bun:test";
import { appendFileSync, mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { flushLog, forgetLog, readLog } from "../src/dispatch";

test("the live run tail handles split characters, large lines and a final line without a newline", () => {
	const old = process.env.WB_RUNS_DIR;
	const dir = mkdtempSync(join(process.env.WB_TEST_DIR!, "logs-"));
	process.env.WB_RUNS_DIR = dir;
	const run = { id: 937123, tag: "synthetic" };
	const file = join(dir, run.tag + ".log");
	try {
		const greek = Buffer.from("δοκιμή\n");
		writeFileSync(file, greek.subarray(0, 3));
		expect(readLog(run).events).toEqual([]);
		appendFileSync(file, greek.subarray(3));
		// The first byte of this emoji is the last byte in a 1 MiB read.
		const assistant = JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "✓" }] } });
		appendFileSync(file, " ".repeat((1 << 20) - 1) + "📌\n" + assistant + "\nfinal");
		const l = readLog(run);
		expect(l.events.map((e) => e.text)).toEqual(["δοκιμή", "📌", "✓"]);
		expect(l.partial).toBe("final");
		flushLog(l);
		flushLog(l);
		expect(l.lines.at(-1)).toBe("final");
		expect(l.events).toHaveLength(4);

		// The remainder of an unfinished character cannot leak into a replacement log.
		appendFileSync(file, greek.subarray(0, 1));
		readLog(run);
		writeFileSync(file, "after truncation\n");
		expect(readLog(run).lines).toEqual(["after truncation"]);
		appendFileSync(file, ("a".repeat(9000) + "\n").repeat(204));
		const tail = readLog(run);
		expect(tail.lines).toHaveLength(200);
		expect(tail.lines.every((line) => line.length === 500)).toBe(true);
	} finally {
		forgetLog(run);
		if (old === undefined) delete process.env.WB_RUNS_DIR;
		else process.env.WB_RUNS_DIR = old;
	}
});
