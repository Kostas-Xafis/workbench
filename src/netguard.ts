/**
 * Fetching an address someone gave the board (a link's page and icon): never one of the board's own or of the network
 * it is on. The board on a computer counts a request from this computer as the owner's (loopback), so a link whose icon
 * is http://localhost:<port>/api/images/2 would make the board read itself, owner-only pages included, and hand the
 * answer back to whoever added the link. So, for every hop (redirects are followed here, one by one):
 *
 * - only http and https;
 * - no loopback (127/8, ::1), private (10/8, 172.16/12, 192.168/16), shared (100.64/10), link-local (169.254/16,
 *   fe80::/10), unique-local (fc00::/7), unspecified (0.0.0.0, ::) or multicast address, nor `localhost`;
 * - no address of this computer's own network interfaces, nor the board's own host (setBoardHost: the cloud board's);
 * - a name is resolved first and every address it resolves to is checked.
 *
 * Where names can't be resolved (the cloud board's Worker), the name and the literal addresses are checked, and the
 * Worker's own fetch can't reach a private network anyway. A name that resolves to a public address when checked and
 * to a private one a moment later (DNS rebinding) is not caught: the fetch resolves it again.
 */
const own = new Set<string>();
/** The board's own host (the cloud board's, as a request reaches it): never fetched. */
export function setBoardHost(host: string) {
	if (host) own.add(host.toLowerCase().replace(/^\[|\]$/g, ""));
}

function v4(ip: string): number[] | null {
	const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip);
	if (!m) return null;
	const p = m.slice(1).map(Number);
	return p.every((n) => n <= 255) ? p : null;
}

/** Why an address (an IP literal) is refused, or null. */
export function badIp(ip: string): string | null {
	const a = ip.toLowerCase().replace(/^\[|\]$/g, "");
	const p = v4(a);
	if (p) {
		const [x, y] = p;
		if (x === 0 || x === 127 || x === 10 || (x === 172 && y >= 16 && y <= 31) || (x === 192 && y === 168) || (x === 100 && y >= 64 && y <= 127) || (x === 169 && y === 254) || x >= 224)
			return `${a} is a local or private address`;
		return null;
	}
	if (!a.includes(":")) return null;
	const mapped = /^::(?:ffff:)?(\d+\.\d+\.\d+\.\d+)$/.exec(a);
	if (mapped) return badIp(mapped[1]);
	const hex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(a);
	if (hex) {
		const n = (parseInt(hex[1], 16) << 16) | parseInt(hex[2], 16);
		return badIp([(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join("."));
	}
	if (a === "::" || a === "::1" || /^f[cd]/.test(a) || /^fe[89ab]/.test(a) || /^ff/.test(a)) return `${a} is a local or private address`;
	return null;
}

/** This computer's own addresses (none where there are no interfaces to read: the Worker). */
async function localAddresses(): Promise<Set<string>> {
	const out = new Set<string>();
	try {
		const { networkInterfaces } = await import("node:os");
		for (const list of Object.values(networkInterfaces())) for (const n of list ?? []) out.add(n.address.toLowerCase());
	} catch {}
	return out;
}

async function resolve(host: string): Promise<string[] | null> {
	try {
		const dns = await import("node:dns/promises");
		return (await dns.lookup(host, { all: true, verbatim: true })).map((r) => r.address);
	} catch {
		return null;
	}
}

/** Why the board won't fetch this address, or null when it may. */
export async function refusal(url: URL): Promise<string | null> {
	if (url.protocol !== "http:" && url.protocol !== "https:") return "only http and https addresses";
	const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, "");
	if (!host || host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal")) return `${host || "no host"} is this computer or its network`;
	if (own.has(host) || own.has(url.host.toLowerCase())) return "that's the board itself";
	const literal = badIp(host);
	if (literal) return literal;
	const mine = await localAddresses();
	if (mine.has(host)) return "that's this computer";
	const addresses = v4(host) || host.includes(":") ? [host] : await resolve(host);
	for (const a of addresses ?? []) {
		const why = badIp(a);
		if (why) return `${host} is ${a}: a local or private address`;
		if (mine.has(a.toLowerCase())) return `${host} is this computer`;
	}
	return null;
}

/** fetch() for an address someone gave: each hop checked (refusal), redirects followed one by one, at most `hops`. */
export async function guardedFetch(input: string, init: RequestInit = {}, hops = 5): Promise<Response> {
	let url = new URL(input);
	for (let n = 0; n <= hops; n++) {
		const why = await refusal(url);
		if (why) throw new Error(`not fetched: ${why}`);
		const res = await fetch(url, { ...init, redirect: "manual" });
		const to = res.status >= 300 && res.status < 400 ? res.headers.get("location") : null;
		if (!to) return res;
		url = new URL(to, url);
	}
	throw new Error("not fetched: too many redirects");
}
