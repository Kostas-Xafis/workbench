/* ---------- Catch up: what agents finished since you last looked, pictures first (#catchup) ---------- */

// A walk through finished work, one piece at a time: its screenshots large, what was done in a sentence, and the next
// one an arrow, a swipe or Enter away. It opens on a cover (every piece with a picture, as a wall), goes project by
// project (work with pictures first, then the project's rest as one list) and ends with what waits on you.
// - The work is GET /api/catchup: agents' items done since you last caught up, on any of your devices (today.ts).
//   Reaching the end, or "Mark all as seen", says so (PUT); leaving halfway doesn't, and it opens where you left it.
// - The walk is taken when it starts and doesn't move under you: what finishes meanwhile shows at the end.
// - The Inbox's head has the way in (catchStrip), drawn only when something finished.
// - "Ask for changes" puts your words on the item and it back on its agent's to-do.
const cu = {
	data: null,
	// The walk: its slides, where it is, the picture shown, and up to when it goes (the newest thing in it).
	slides: null, at: 0, pic: 0, until: "", dir: 1,
	writing: false, sending: false,
};
const CU_WALL = 15;
const cuImg = (p) => `/api/images/${p.id}`;

const catchEl = document.createElement("section");
catchEl.id = "catchup-view";
catchEl.setAttribute("aria-label", "Catch up");
catchEl.tabIndex = -1;
catchEl.hidden = true;
$("#content").append(catchEl);
const cuOn = () => !catchEl.hidden;

/* ---------- What finished ---------- */

async function catchLoad() {
	let data;
		const failed = cu.error;
		try { data = await api("/api/catchup"); cu.error = false; }
		catch {
			cu.error = true;
			if (ibOn()) ibPaintHead();
			if (cuOn()) cuRender();
			return;
		}
	if (data === cu.data && !failed) return;
	cu.data = data;
	if (ibOn()) ibPaintHead();
	// At the end of the walk: more finished meanwhile.
	if (cuOn()) { if (!cu.slides) cuStart(); else if (cuSlide()?.type === "end") cuRender(); }
}
// What the nav's switch shows (orgs.js), as every list of the board.
const catchDone = () => (cu.data?.done ?? []).filter((d) => inGroup(d.project));

// Notices stay on their original items. Opening an update retains its pictures, history and reply controls.
const catchUpdates = () => (ib.q?.items ?? []).filter(i => i.kind === "notice" && ibInProject(i));
function catchStrip() {
	const done = catchDone(), updates = catchUpdates();
	if (!done.length && !updates.length && !cu.error) return "";
	const n = updates.length;
	const pics = done.filter((d) => d.pics?.length).slice(0, 3);
	const summary = [n && `${n} update${n === 1 ? "" : "s"}`, done.length && `${done.length} finished`].filter(Boolean).join(" · ");
	return `<a class="cu-strip" href="${n ? "#catchup/updates" : "#catchup"}">
		${pics.length ? `<span class="cu-pile" aria-hidden="true">${pics.map((d) => `<img src="${cuImg(d.pics[0])}" alt="" loading="lazy">`).join("")}</span>` : ""}
		<span class="cu-strip-t"><b>Catch up</b><small>${cu.error ? "Couldn’t refresh finished work. " : ""}${summary}</small></span>
		<span class="cu-go">${n ? "View updates" : "View work"} →</span></a>`;
}

function cuDigest() {
	const groups = new Map(), list = catchUpdates();
	for (const i of list) {
		if (!groups.has(i.project)) groups.set(i.project, []);
		groups.get(i.project).push(i);
	}
	const projectUpdates = [...groups].map(([project, items]) => `<section>
		<header>${cuProject(project)} <span>${items.length}</span></header>
		${items.sort((a,b) => b.id - a.id).map(i => `<button type="button" class="cu-update" data-cu-open="${i.id}">
			<span><b>${esc(i.title)}</b>${i.summary ? `<small>${esc(i.summary)}</small>` : ""}</span>
			<small>${i.image_count ? glyph("image") + " " : ""}${esc(ago(i.created_at, {short:true}))} ›</small></button>`).join("")}
	</section>`).join("");
	const done = catchDone().length;
	paint(catchEl, `<div class="cu-digest"><div>
		<header><a href="${ibHash(false, ib.project)}">← Inbox</a>${done ? `<a href="#catchup">${done} finished →</a>` : ""}</header>
		<h2>Project updates</h2><p>Open an update to see details or ask for changes.</p>
		${cu.error || ib.loadError ? '<p role="alert">Couldn’t refresh. <button data-cu="retry">Retry</button></p>' : ""}
		${projectUpdates || (!ib.loaded ? "<p>Loading…</p>" : ib.loadError ? "" : "<p>There are no new updates here.</p>")}
	</div></div>`);
}
/* ---------- The walk ---------- */

function cuBuild() {
	const done = catchDone();
	const by = new Map();
	for (const d of done) (by.get(d.project) ?? by.set(d.project, []).get(d.project)).push(d);
	const slides = [];
	for (const [project, list] of by) {
		for (const item of list.filter((d) => d.pics?.length)) slides.push({ type: "work", project, item });
		const rest = list.filter((d) => !d.pics?.length);
		if (rest.length) slides.push({ type: "rest", project, items: rest, also: rest.length < list.length });
	}
	if (slides.length > 2) slides.unshift({ type: "cover", done, by });
	if (slides.length) slides.push({ type: "end" });
	return { slides, until: done.reduce((m, d) => (d.done_at > m ? d.done_at : m), "") };
}
function cuStart() {
	const { slides, until } = cuBuild();
	Object.assign(cu, { slides, until, at: 0, pic: 0, writing: false });
	// Left halfway through this same walk: back where it was.
	try {
		const was = JSON.parse(localGet("catchup.at") || "null");
		if (was?.until === until && was.at > 0 && was.at < slides.length - 1 && was.n === slides.length) cu.at = was.at;
	} catch {}
	cuRender();
}
const cuSlide = () => cu.slides?.[cu.at];
const cuPics = () => (cuSlide()?.type === "work" ? cuSlide().item.pics : []);
function cuGo(to) {
	if (cu.digest || !cu.slides?.length) return;
	to = Math.max(0, Math.min(cu.slides.length - 1, to));
	if (to === cu.at) return;
	cu.dir = to > cu.at ? 1 : -1;
	Object.assign(cu, { at: to, pic: 0, writing: false });
	localSet("catchup.at", JSON.stringify({ until: cu.until, at: to, n: cu.slides.length }));
	if (cuSlide().type === "end") cuSeen();
	cuRender(true);
}
function cuPic(by) {
	const n = cuPics().length;
	if (n < 2) return;
	cu.pic = (cu.pic + by + n) % n;
	cuRender();
}
// Seen up to the newest thing in this walk; the Inbox's strip goes, unless something finished after it.
async function cuSeen() {
	if (!cu.until) return;
	try {
		await api("/api/catchup", { method: "PUT", body: JSON.stringify({ until: cu.until }) });
		await catchLoad();
	} catch (e) { toast(e.message); }
}

/* ---------- Drawing ---------- */

const cuLogo = (slug) => { const p = state.allProjects.find((x) => x.slug === slug); return p ? logo(p) : ""; };
const cuProject = (slug) => `<div class="cu-proj">${cuLogo(slug)}<span>${esc(projectName(slug))}</span></div>`;
// Whether its branch still waits to be merged, as the Agents place says (asked for by the Inbox: ib.agents).
const cuWaits = (id) => (ib.agents?.ready ?? []).some((r) => r.item.id === id || r.also?.some((a) => a.id === id));
const CU_ARROW = { prev: '<path d="M9.75 3.5 5.25 8l4.5 4.5"/>', next: '<path d="M6.25 3.5 10.75 8l-4.5 4.5"/>' };
const cuIcon = (d) => `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${d}</svg>`;

function cuCover(s) {
	// In the order of the walk, so a picture here is where it says it is.
	const wall = cu.slides.filter((x) => x.type === "work").map((x) => x.item);
	const n = s.done.length, projects = s.by.size;
	return `<div class="cu-cover">
		<div class="cu-cover-t"><h2>${n} thing${n === 1 ? "" : "s"} finished</h2>
			<p>since ${esc(when(cu.data.since))}${projects > 1 ? `, across ${projects} projects` : ` on ${esc(projectName(s.done[0].project))}`}</p>
			<div class="cu-acts"><button type="button" class="primary" data-cu="next">Show me</button><button type="button" class="ghost" data-cu="skip">Mark all as seen</button></div></div>
		${wall.length ? `<div class="cu-wall">${wall.slice(0, CU_WALL).map((d) => `<button type="button" data-cu-to="${cu.slides.findIndex((x) => x.item?.id === d.id)}" title="${esc(d.title)}"><img src="${cuImg(d.pics[0])}" alt=""><span>${cuLogo(d.project)}<span>${esc(d.title)}</span></span></button>`).join("")}</div>` : ""}
	</div>`;
}
function cuWork(s) {
	const i = s.item, pics = i.pics, p = pics[Math.min(cu.pic, pics.length - 1)];
	const tall = p.height > p.width;
	return `<div class="cu-work${tall ? " cu-tall" : ""}">
		<figure class="cu-stage"><button type="button" class="cu-shot" data-cu="zoom" aria-label="Enlarge the picture"><img src="${cuImg(p)}" alt="${esc(p.caption || i.title)}"${p.width && p.height ? ` width="${p.width}" height="${p.height}"` : ""}></button>
			${p.caption ? `<figcaption>${esc(p.caption)}</figcaption>` : ""}
			${pics.length > 1 ? `<div class="cu-film" role="group" aria-label="Pictures">${pics.map((x, n) => `<button type="button" data-cu-pic="${n}" aria-label="Picture ${n + 1} of ${pics.length}" aria-current="${n === cu.pic}"><img src="${cuImg(x)}" alt=""></button>`).join("")}</div>` : ""}</figure>
		<div class="cu-text">${cuProject(s.project)}
			<h2>${esc(i.title)}</h2>
			${i.outcome || i.note ? `<p class="cu-out">${esc(i.outcome || i.note)}</p>` : ""}
			<p class="cu-meta">${esc(ago(i.done_at))}${cuWaits(i.id) ? ` · <a href="#agents">waiting to be merged</a>` : ""}</p>
			${cu.writing ? `<form class="cu-write"><textarea rows="3" placeholder="What should change?" aria-label="What should change"></textarea>
				<div class="cu-acts"><button type="submit" class="primary sm"${cu.sending ? " disabled" : ""}>Send to the agent</button><button type="button" class="ghost sm" data-cu="unwrite">Cancel</button></div></form>`
			: `<div class="cu-acts"><button type="button" class="ghost sm" data-cu-open="${i.id}">Open</button><button type="button" class="ghost sm" data-cu="write">Ask for changes…</button></div>`}
		</div></div>`;
}
function cuRest(s) {
	return `<div class="cu-rest">${cuProject(s.project)}
		<h2>${s.also ? "Also finished" : "Finished"}</h2>
		<ul>${s.items.map((i) => `<li><button type="button" data-cu-open="${i.id}"><b>${esc(i.title)}</b>${i.outcome || i.note ? `<span>${esc(i.outcome || i.note)}</span>` : ""}</button></li>`).join("")}</ul></div>`;
}
function cuEnd() {
	const more = catchDone().filter((d) => d.done_at > cu.until).length;
	const n = (tab) => ibAll().filter((i) => ibTabOf(i) === tab).length;
	const go = [["answer", n("answer"), "to decide"], ["errands", n("errands"), "to do"], ["look", n("look"), "to look at"]].filter(([, k]) => k);
	return `<div class="cu-end"><div class="ib-calm">${glyph("check")}</div>
		<h2>You're caught up</h2>
		<p>${more ? `${more} more finished while you were reading.` : go.length ? "What waits on you:" : "Nothing waits on you either."}</p>
		<div class="cu-acts">${more ? '<button type="button" class="primary" data-cu="again">Show me</button>' : ""}
			${go.map(([tab, k, what], x) => `<button type="button" class="${x || more ? "ghost" : "primary"}" data-cu-tab="${tab}">${k} ${what}</button>`).join("")}
			${go.length ? "" : '<button type="button" class="primary" data-cu="leave">To the Inbox</button>'}</div></div>`;
}
const CU_DRAW = { cover: cuCover, work: cuWork, rest: cuRest, end: cuEnd };

function cuRender(moved = false) {
	if (!cuOn()) return;
	if (cu.digest) return cuDigest();
	if (cu.error && !cu.slides?.length) return paint(catchEl, '<div class="cu-end" role="alert">Couldn’t refresh finished work. <button data-cu="retry">Retry</button><button data-cu="leave">Inbox</button></div>');
	if (!cu.slides) return paint(catchEl, `<div class="cu-end"><p>Loading…</p></div>`);
	if (!cu.slides.length) return paint(catchEl, `<div class="cu-end"><div class="ib-calm">${glyph("check")}</div>${emptyState("Nothing new", `No agent finished anything since ${when(cu.data.since)}.`, '<button type="button" class="ghost" data-cu="leave">To the Inbox</button>')}</div>`);
	const s = cuSlide(), last = cu.slides.length - 1;
	// Not while you're writing: drawing again would take the words with it.
	if (cu.writing && !moved && $(".cu-write", catchEl)) return;
	const typed = $(".cu-write textarea", catchEl)?.value;
	paint(catchEl, `<div class="cu-top">${catchUpdates().length ? `<a href="#catchup/updates">${catchUpdates().length} updates</a>` : ""}<div class="cu-bar" role="progressbar" aria-label="How far" aria-valuemin="0" aria-valuemax="${last}" aria-valuenow="${cu.at}">${cu.slides.map((_, n) => `<i class="${n <= cu.at ? "on" : ""}"></i>`).join("")}</div>
			<button type="button" class="icon-btn" data-cu="leave" title="Leave (Esc): it opens here again" aria-label="Leave"><svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6"><path d="m4.5 4.5 7 7M11.5 4.5l-7 7"/></svg></button></div>
		<div class="cu-slide">${CU_DRAW[s.type](s)}</div>
		${s.type === "cover" || s.type === "end" ? "" : `<div class="cu-foot"><button type="button" class="ghost" data-cu="prev"${cu.at ? "" : " disabled"} aria-label="Back">${cuIcon(CU_ARROW.prev)}</button><span>${cu.at + (cu.slides[0].type === "cover" ? 0 : 1)} of ${last - (cu.slides[0].type === "cover" ? 1 : 0)}</span><button type="button" class="primary" data-cu="next">Next ${cuIcon(CU_ARROW.next)}</button></div>`}`);
	if (moved) {
		// The slide comes in from the side it was asked from; the next picture is fetched ahead, so it's there at once.
		$(".cu-slide", catchEl).animate?.(matchMedia("(prefers-reduced-motion: reduce)").matches ? [] : [{ opacity: 0, translate: `${24 * cu.dir}px 0` }, { opacity: 1, translate: "0 0" }], { duration: 180, easing: "ease-out" });
		$(".cu-slide", catchEl).scrollTop = 0;
		catchEl.focus({ preventScroll: true });
	}
	const next = cu.slides[cu.at + 1];
	if (next?.type === "work") new Image().src = cuImg(next.item.pics[0]);
	if (cu.writing) { const t = $(".cu-write textarea", catchEl); if (typed) t.value = typed; t.focus(); }
}

/* ---------- Clicks, keys and swipes ---------- */

const cuOpen = (id) => openItemById(id).catch((e) => toast(e.message));
const CU_DO = {
	retry: () => Promise.all([catchLoad(), inboxLoad()]).then(() => cuRender()),
	next: () => cuGo(cu.at + 1),
	prev: () => cuGo(cu.at - 1),
	skip: () => { cuSeen(); goHome(); },
	leave: () => goHome(),
	again: () => cuStart(),
	write: () => { cu.writing = true; cuRender(true); },
	unwrite: () => { cu.writing = false; cuRender(); },
	zoom: () => viewImages(cuPics().map((p) => ({ src: cuImg(p), caption: p.caption })), cu.pic),
};
catchEl.addEventListener("click", (e) => {
	const t = e.target.closest("button");
	if (!t) return;
	if (t.dataset.cu) return CU_DO[t.dataset.cu]?.();
	if (t.dataset.cuTo) return cuGo(Number(t.dataset.cuTo));
	if (t.dataset.cuPic) { cu.pic = Number(t.dataset.cuPic); return cuRender(); }
	if (cu.digest && t.dataset.cuOpen) return openItemById(t.dataset.cuOpen, { list: [...catchEl.querySelectorAll("[data-cu-open]")].map(b => Number(b.dataset.cuOpen)) }).catch(e => toast(e.message));
	if (t.dataset.cuOpen) return cuOpen(Number(t.dataset.cuOpen));
	if (t.dataset.cuTab) { ibSetTab(t.dataset.cuTab); goHome(); }
});
catchEl.addEventListener("submit", async (e) => {
	e.preventDefault();
	const i = cuSlide()?.item, text = $(".cu-write textarea", catchEl).value.trim();
	if (!i || !text || cu.sending) return;
	cu.sending = true;
	$(".cu-write [type=submit]", catchEl).disabled = true;
	try {
		await act.note(i.id, text);
		await act.update(i.id, { status: "todo" });
		toast("Back on the agent's to-do, with your words");
		cu.writing = false;
		cuGo(cu.at + 1);
	} catch (err) {
		$(".cu-write [type=submit]", catchEl).disabled = false;
		toast(err.message);
	} finally { cu.sending = false; }
});
document.addEventListener("keydown", (e) => {
	if (!cuOn() || e.altKey || e.ctrlKey || e.metaKey || e.defaultPrevented || document.querySelector("dialog[open]")) return;
	if (cu.digest) { if (e.key === "Escape") goHome(); return; }
	if (e.target.closest?.(".cu-write")) { if (e.key === "Escape") { e.preventDefault(); CU_DO.unwrite(); } return; }
	if (rdTyping()) return;
	const k = e.key.length === 1 ? e.key.toLowerCase() : e.key;
	const on = e.target.closest?.("button, a");
	// Enter and Space on a button are that button's.
	if ((k === "Enter" || k === " ") && on && catchEl.contains(on)) return;
	const type = cuSlide()?.type;
	const what = { ArrowRight: "next", j: "next", " ": "next", Enter: "next", ArrowLeft: "prev", k: "prev", Escape: "leave" }[k];
	if (what) { e.preventDefault(); return (what === "next" && (!type || type === "end")) ? goHome() : CU_DO[what](); }
	if (type !== "work") return;
	if (k === "ArrowDown" || k === "ArrowUp") { e.preventDefault(); cuPic(k === "ArrowDown" ? 1 : -1); }
	else if (k === "o") { e.preventDefault(); CU_DO.write(); }
	else if (k === "r") { e.preventDefault(); cuOpen(cuSlide().item.id); }
	else if (k === "z") { e.preventDefault(); CU_DO.zoom(); }
});
// A mostly sideways swipe goes on or back; up and down still scroll.
let cuTouch = null;
catchEl.addEventListener("touchstart", (e) => { cuTouch = e.touches.length === 1 && !e.target.closest(".cu-film, textarea") ? { x: e.touches[0].clientX, y: e.touches[0].clientY } : null; }, { passive: true });
catchEl.addEventListener("touchend", (e) => {
	if (!cuTouch) return;
	const dx = e.changedTouches[0].clientX - cuTouch.x, dy = e.changedTouches[0].clientY - cuTouch.y;
	cuTouch = null;
	if (Math.abs(dx) > 50 && Math.abs(dx) > 1.5 * Math.abs(dy)) cuGo(cu.at + (dx < 0 ? 1 : -1));
});

/* ---------- The view ---------- */

defineView({
	name: "catchup",
	el: "#catchup-view",
	match: (h) => (h === "#catchup" ? {} : h === "#catchup/updates" ? {digest:true} : null),
	show(p) {
		cu.digest = !!p.digest;
		if (cu.digest) inboxLoad().then(() => cuRender());
		cu.slides = null;
		if (cu.data) cuStart();
		cuRender();
		catchLoad().then(() => { if (cuOn() && cu.data && !cu.slides) cuStart(); });
		requestAnimationFrame(() => catchEl.focus({ preventScroll: true }));
	},
	hide() { cu.slides = null; },
	title: "Catch up",
	nav: "inbox",
});
hooks.readerClosed.push(() => { if (cuOn() && cu.digest) inboxLoad().then(() => cuRender()); });
hooks.start.push(() => catchLoad());
hooks.refresh.push(() => { if (ibOn() || cuOn()) catchLoad(); });
onScope(() => { if (cuOn()) cuStart(); });
hooks.shortcuts.push([[["→"], ["←"]], "In Catch up: the next or previous piece of work (↑ ↓ its pictures, O ask for changes, R open it)"]);
