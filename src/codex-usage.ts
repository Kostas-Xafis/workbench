/** Codex rollouts interleave session metadata, turn context and per-response counters.
 * Keep just the current context and counters across reads, never prompts or replies. */
import type { Msg } from "./usage";

type Counts = {
	input_tokens?: number;
	cached_input_tokens?: number;
	cache_write_input_tokens?: number;
	output_tokens?: number;
	total_tokens?: number;
};

const count = (n: unknown) => typeof n === "number" && Number.isSafeInteger(n) && n > 0 ? n : 0;
const total = (u: Counts) => count(u.total_tokens) || count(u.input_tokens) + count(u.output_tokens);

export class CodexUsage {
	private thread = "";
	private session = "";
	private side: 0 | 1 = 0;
	private started = 0;
	private cwd = "";
	private model = "";
	private previous: Counts = {};

	read(line: string | Buffer, msgs: Map<string, Msg>, branches: Map<string, string>) {
		// Skip large tool results and messages without parsing their contents.
		if (!line.includes('"token_count"') && !line.includes('"turn_context"') && !line.includes('"session_meta"')) return;
		let d;
		try { d = JSON.parse(line.toString()); } catch { return; }
		const p = d?.payload;
		if (!p) return;
		if (d.type === "session_meta") {
			// A child can contain another session_meta copied from its parent. The first is its own.
			if (this.thread || typeof p.id !== "string") return;
			this.thread = p.id;
			const parent = p.parent_thread_id || p.source?.subagent?.thread_spawn?.parent_thread_id;
			this.side = parent || p.source?.subagent || p.source === "subagent" ? 1 : 0;
			const root = p.session_id || parent;
			this.session = this.side && typeof root === "string" ? root : p.id;
			if (typeof p.model === "string") this.model = p.model;
			this.started = Date.parse(p.timestamp || d.timestamp) || 0;
			if (typeof p.cwd === "string") this.cwd = p.cwd;
			const branch = p.git?.branch;
			if (!this.side && typeof branch === "string" && branch !== "HEAD") branches.set(this.session, branch);
			return;
		}
		if (!this.thread) return;
		if (d.type === "turn_context") {
			if (typeof p.model === "string") this.model = p.model;
			if (typeof p.cwd === "string") this.cwd = p.cwd;
			return;
		}
		if (d.type !== "event_msg" || p.type !== "token_count" || !p.info) return;
		const ts = Date.parse(d.timestamp);
		if (!ts) return;
		const cumulative: Counts | undefined = p.info.total_token_usage;
		const last: Counts | undefined = p.info.last_token_usage;
		const before = this.previous;
		if (cumulative) {
			// Rate-limit updates repeat the previous count. Copied history before a fork is a baseline only.
			if (total(cumulative) === total(before)) return;
			this.previous = cumulative;
		}
		if (ts < this.started || (!last && !cumulative)) return;
		// Prefer this response. The first cumulative count may already include work from a parent.
		const base = cumulative && total(cumulative) >= total(before) ? before : {};
		const delta = (key: keyof Counts) => last ? count(last[key]) : Math.max(0, count(cumulative?.[key]) - count(base[key]));
		// Input already includes cached tokens. Output already includes reasoning.
		const input = delta("input_tokens");
		const cached = Math.min(input, delta("cached_input_tokens"));
		const write = Math.min(input - cached, delta("cache_write_input_tokens"));
		const output = delta("output_tokens");
		// Some synced sessions have only a token total. Don't invent a request count, split or price.
		const unknown = input || output ? 0 : delta("total_tokens");
		if (!input && !output && !unknown) return;
		const key = `codex:${this.thread}:${cumulative ? total(cumulative) : d.timestamp}`;
		msgs.set(key, [
			ts, unknown ? "Codex total only" : this.model || "Unknown Codex model", this.cwd, this.session, "codex", this.side,
			input - cached - write, write, 0, cached, output, 0, unknown,
		]);
	}
}
