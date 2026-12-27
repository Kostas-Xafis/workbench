import { isAbsolute } from "node:path";

export type Segment = { path: string; offset: number; size: number; kind: "claude" | "codex" | "index" };
const MAX_LINE = 16 * 1024 * 1024;

/**
 * An explicitly configured local executable, never a command or a PATH lookup. The manifest is on stdin.
 * Consume records as they arrive. The caller stages them separately until every file is accounted for
 * and the process has succeeded. A bad response must never end up in a log (it may contain private text).
 */
export async function readUsageBatch(
	executable: string,
	segments: Segment[],
	onLine: (index: number, line: string) => void,
): Promise<number[] | null> {
	if (!isAbsolute(executable)) return null;
	const offsets: number[] = [];
	try {
		const proc = Bun.spawn([executable], {
			stdin: Buffer.from(JSON.stringify(segments)),
			stdout: "pipe",
			stderr: "ignore",
			env: {},
		});
		const timeout = setTimeout(() => proc.kill("SIGKILL"), 60_000);
		try {
			const decoder = new TextDecoder("utf-8", { fatal: true });
			let rest = "";
			for await (const chunk of proc.stdout) {
				const text = rest + decoder.decode(chunk, { stream: true });
				let start = 0;
				for (;;) {
					const end = text.indexOf("\n", start);
					if (end === -1) break;
					const index = offsets.length;
					if (end - start > MAX_LINE || index >= segments.length) return null;
					const row = JSON.parse(text.slice(start, end));
					if (!Array.isArray(row) || row.length !== 2 || row[0] !== index) return null;
					const value = row[1];
					const segment = segments[index];
					if (typeof value === "string" && !value.includes("\n")) onLine(index, value);
					else if (Number.isSafeInteger(value) && value >= 0 && value <= segment.size - segment.offset) offsets.push(value);
					else return null;
					start = end + 1;
				}
				rest = text.slice(start);
				if (rest.length > MAX_LINE) return null;
			}
			if (rest || decoder.decode() || offsets.length !== segments.length || (await proc.exited) !== 0) return null;
			return offsets;
		} finally {
			clearTimeout(timeout);
			if (proc.exitCode === null) proc.kill("SIGKILL");
			await proc.exited;
		}
	} catch {
		return null;
	}
}
