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
	const g = v6(a);
	if (!g) return `${a} isn't an address the board reads`;
	const bad = `${a} is a local or private address`;
	// IPv4 inside IPv6 (compatible ::a.b.c.d, mapped ::ffff:, translated ::ffff:0:, NAT64 64:ff9b::/96 and
	// 64:ff9b:1::/48, 6to4 2002::/16, Teredo 2001::/32): refused outright, whatever the IPv4 in it.
	if (g.slice(0, 5).every((x) => x === 0)) return bad; // ::/80: ::, ::1, ::a.b.c.d, ::ffff:a.b.c.d
	if (g.slice(0, 4).every((x) => x === 0) && g[4] === 0xffff) return bad; // ::ffff:0:a.b.c.d
	if (g[0] === 0x64 && g[1] === 0xff9b) return bad;
	if (g[0] === 0x2002 || (g[0] === 0x2001 && g[1] === 0)) return bad;
	if ((g[0] & 0xfe00) === 0xfc00 || (g[0] & 0xffc0) === 0xfe80 || (g[0] & 0xffc0) === 0xfec0 || (g[0] & 0xff00) === 0xff00) return bad;
	return null;
}

/** An IPv6 address as its 8 groups, or null when it isn't one. */
function v6(a: string): number[] | null {
	let s = a.split("%")[0];
	const tail = /(\d+\.\d+\.\d+\.\d+)$/.exec(s);
	if (tail) {
		const p = v4(tail[1]);
		if (!p) return null;
		s = s.slice(0, -tail[1].length) + `${((p[0] << 8) | p[1]).toString(16)}:${((p[2] << 8) | p[3]).toString(16)}`;
	}
	const halves = s.split("::");
	if (halves.length > 2) return null;
	const part = (h: string) => (h ? h.split(":") : []);
	const head = part(halves[0]);
	const rest = halves.length === 2 ? part(halves[1]) : [];
	const fill = halves.length === 2 ? 8 - head.length - rest.length : 0;
	if (fill < 0 || (halves.length === 1 && head.length !== 8)) return null;
	const all = [...head, ...Array(fill).fill("0"), ...rest];
	if (all.length !== 8 || !all.every((x) => /^[0-9a-f]{1,4}$/.test(x))) return null;
	return all.map((x) => parseInt(x, 16));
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
	// "localhost." is localhost: a name's trailing dot goes.
	const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");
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
