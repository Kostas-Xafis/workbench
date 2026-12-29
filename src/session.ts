/** A provider identity links to an existing session. It does not imply that this board can launch it. */
export function sessionIdentity(env: Record<string, string | undefined> = process.env) {
	const run = /^\d{1,9}$/.test(env.WB_RUN ?? "") ? Number(env.WB_RUN) : undefined;
	const sources = [
		["codex", env.CODEX_THREAD_ID ?? env.CODEX_SESSION_ID],
		["claude", env.CLAUDE_CODE_HOST_SESSION_ID ?? env.CLAUDE_CODE_SESSION_ID],
		["dsh", env.DSH_SHELL && env.DSH_SESSION_ID],
	];
	for (const [provider, session] of sources)
		if (session && /^[\w.:-]{1,120}$/.test(session)) return { provider, session, run };
	return { run };
}
export const providerName = (s?: string) => s && ["codex", "claude", "dsh"].includes(s) ? s : "external";
