/* ---------- The kit: what every view draws with (kit.css; docs/development.md, "The board's page") ---------- */

// Animate an actual change, never a render. The DOM already has its final state, even if motion is skipped.
function playMotion(el, frames, duration = 160, delay = 0, easing = "cubic-bezier(.2, .75, .25, 1)") {
	if (!el?.animate || !motionAllowed()) return;
	return el.animate(frames, { duration, delay, easing, fill: "backwards" });
}
function motionAllowed() {
	return !document.hidden && matchMedia("(prefers-reduced-motion: no-preference)").matches;
}

// Reveal all series along the same time axis, leaving the grid, labels and hit area in place.
function traceTrend(plot, duration, delay = 0) {
	playMotion(plot, [{ clipPath: "inset(-2px 100% -2px -2px)" }, { clipPath: "inset(-2px)" }],
		duration, delay, "cubic-bezier(.24, .45, .32, 1)");
}

// The two dashboards have four or eight totals. Leave the labels and cards still.
function revealTotals(box) {
	box.querySelectorAll(".us-v").forEach((value, i) => playMotion(value, [
		{ transform: "translateY(12px)", opacity: .1 }, { transform: "none", opacity: 1 },
	], 190, i * 18));
}

// Inspecting a point takes priority over the entrance, even during the first frame.
function inspectChart(chart, tip) {
	if (tip.style.display === "block") return;
	for (const animation of chart.getAnimations?.({ subtree: true }) ?? []) animation.finish();
	tip.style.display = "block";
	playMotion(tip, [
		{ transform: "translateY(6px) scale(.96)", opacity: 0 },
		{ transform: "none", opacity: 1 },
	], 155);
}

// Only the first few entries take part, even in a list of hundreds.
function cascade(root, selector, x, y, delay = 0) {
	if (!motionAllowed()) return;
	const entries = root.querySelectorAll(selector);
	for (let i = 0; i < Math.min(entries.length, 5); i++) {
		playMotion(entries[i], [
			{ opacity: .18, transform: `translate(${x}px, ${y}px)` },
			{ opacity: 1, transform: "none" },
		], 165, delay + i * 22);
	}
}

// Read the old selection before the view replaces it. The marker stretches towards the destination,
// then its trailing edge catches up. The actual controls stay under the pointer throughout.
function markerRect(el) {
	if (!el || !motionAllowed()) return;
	const rect = el.getBoundingClientRect();
	if (rect.width && rect.height) return rect;
}
function slideMarker(before, el, vertical = false) {
	if (!before) return;
	const after = markerRect(el);
	if (!after) return;
	const axis = vertical ? "Y" : "X", size = vertical ? "height" : "width";
	// A keyboard jump or an Undo can cross hundreds of rows.
	const distance = vertical ? Math.max(-180, Math.min(180, before.top - after.top)) : before.left - after.left;
	const scale = before[size] / after[size];
	if (!distance && scale === 1) return;
	const stretch = Math.min(Math.abs(distance) * .48, after[size] * .8);
	const frame = (pos, length, offset) => ({
		offset, transformOrigin: "0 0", transform: `translate${axis}(${pos}px) scale${axis}(${length})`,
	});
	return playMotion(el, [
		frame(distance, scale, 0),
		frame(distance * .46 - stretch / 2, 1 + stretch / after[size], .42),
		frame(-Math.sign(distance) * 1.5, 1, .8),
		frame(0, 1, 1),
	], 260, 0, "cubic-bezier(.32, .03, .32, 1)");
}

// A temporary layer for a highlight normally painted by the row itself.
function moveHighlight(before, row) {
	if (!before || !row) return;
	const mark = document.createElement("span");
	mark.className = "k-marker";
	mark.setAttribute("aria-hidden", "true");
	row.append(mark);
	const motion = slideMarker(before, mark, true);
	if (motion) motion.onfinish = motion.oncancel = () => mark.remove();
	else mark.remove();
}

// A redraw replaces a progress bar, so CSS transitions on it never see the previous value.
// Read the inline scales, without measuring either element or laying out each intermediate width.
function advanceBar(before, after) {
	const from = before?.style.transform, to = after?.style.transform;
	if (from && to && from !== to) playMotion(after, [{ transform: from }, { transform: to }], 240);
}

// A kind is a small neutral glyph, never a colour: colour is kept for state (--st-*, base.css).
const KIND_GLYPH = {
	decision: '<path d="M8 14.25V8.75L4 4.25M8 8.75l4-4.5M3.75 7.25V4h3.25M12.25 7.25V4H9"/>',
	setup: '<path d="M10.6 2.1a3.4 3.4 0 0 0-3.9 4.5L2.3 11a1.5 1.5 0 0 0 2.1 2.1l4.4-4.4a3.4 3.4 0 0 0 4.5-3.9l-2.1 2.1-1.9-.3-.3-1.9z"/>',
	check: '<rect x="4.25" y="1.75" width="7.5" height="12.5" rx="1.75"/><path d="M6.3 7.9l1.3 1.3 2.2-2.5M7.25 12.1h1.5"/>',
	review: '<path d="M1.75 8S4.25 3.75 8 3.75 14.25 8 14.25 8 11.75 12.25 8 12.25 1.75 8 1.75 8z"/><circle cx="8" cy="8" r="1.9"/>',
	bug: '<path d="M6.2 5.9a1.8 1.8 0 0 1 3.6 0M6.6 4.3 5.7 2.7M9.4 4.3l.9-1.6"/><rect x="4.75" y="5.75" width="6.5" height="8" rx="3.25"/><path d="M8 8.25v5.5M4.75 9.5H2.4M11.25 9.5h2.35M5 7.2 3.4 5.9M11 7.2l1.6-1.3M5.1 12.2l-1.7 1.3M10.9 12.2l1.7 1.3"/>',
	task: '<path d="M5.25 4.5 1.75 8l3.5 3.5M10.75 4.5 14.25 8l-3.5 3.5M9.1 3 6.9 13"/>',
	notice: '<circle cx="8" cy="8" r="6.25"/><path d="M8 7.4v3.85M8 4.9v.05"/>',
	idea: '<path d="M6.25 11.25c0-1.1-.5-1.8-1.2-2.5a4 4 0 1 1 5.9 0c-.7.7-1.2 1.4-1.2 2.5zM6.5 13.75h3"/>',
};
/** The kind's glyph, inline SVG in the muted colour (16 px; `.kg` sizes it). Its title is the kind, for a tooltip. */
const kindGlyph = (kind) => `<span class="kg" title="${esc(kind)}"><svg class="gl" viewBox="0 0 16 16" aria-hidden="true">${KIND_GLYPH[kind] ?? KIND_GLYPH.task}</svg></span>`;

/** A small label in a state's colour: state is "yours", "running", "stuck", "failed", "done", or nothing (neutral). */
const chip = (text, state) => `<span class="chip${state ? ` st-${state}` : ""}">${esc(text)}</span>`;

/** What a list says when it has nothing: a title, a line of text, and optionally an action (HTML, e.g. a button). */
const emptyState = (title, text = "", action = "") =>
	`<div class="k-empty"><b>${esc(title)}</b>${text ? `<p>${esc(text)}</p>` : ""}${action ? `<div class="k-empty-act">${action}</div>` : ""}</div>`;

// Stale work (stale.ts): an agent's item in progress with no sign of life for a day, or waiting a week or more.
const STALE_TIP = {
	stalled: "In progress with no sign of life for a day: no note, and no call to the board about it",
	waiting: "Waiting for a week or more",
};
const staleDays = (s) => Math.max(0, Math.floor((Date.now() - parseTime(s.since)) / 86400e3));
/** "stalled 3 d", in the stuck colour, with why in its tooltip; "" when the item isn't stale. */
const staleMark = (i) => (i.stale ? `<span class="k-stale" title="${esc(STALE_TIP[i.stale.why] ?? "")} (since ${esc(i.stale.since)})">${esc(i.stale.why)} ${staleDays(i.stale)} d</span>` : "");
/** "deferred to Thu" while an open item is out of the Inbox until a day (Later); "" otherwise. */
const deferredMark = (i) => (i.deferred_until && OPEN.includes(i.status) && parseTime(i.deferred_until) > Date.now()
	? `<span title="Out of the Inbox until then">deferred to ${esc(day(i.deferred_until, { weekday: true, relative: true }))}</span>` : "");
/**
 * The meta line of an item's row: project · area · recommends: X · unblocks N · stalled N d · deferred to … · age.
 * `project: false` leaves the project out (a list of one project's items).
 */
function rowMeta(i, { project = true } = {}) {
	const rec = i.kind === "decision" && typeof askRecommends === "function" ? askRecommends(i) : "";
	return [
		project && i.project ? esc(projectName(i.project)) : "",
		i.area ? esc(i.area) : "",
		rec ? `recommends: <b>${esc(rec)}</b>` : "",
		i.unblocks > 0 ? `unblocks ${i.unblocks}` : "",
		i.taken_name ? (i.taken_by === ME ? "you have it" : `${esc(i.taken_name)} has it`) : "",
		staleMark(i),
		deferredMark(i),
		i.created_at ? esc(ago(i.created_at, { short: true })) : "",
	].filter(Boolean).join(" · ");
}
/**
 * One item as a row: its kind's glyph, the title (two lines at most), one meta line, and a slot on the right.
 * Rows, not cards. `meta`: the meta line as HTML (default rowMeta(item)); `right`: HTML for the right slot (a chip,
 * an age, a button); `selected`: drawn as the one picked. The row is an option (role="option") with the item's id and
 * ref on it (data-id, data-ref): put rows in a role="listbox" element and handle clicks and keys in the view.
 */
function row(i, { meta, right = "", selected = false } = {}) {
	return `<div class="k-row${selected ? " is-sel" : ""}" role="option" aria-selected="${selected}" tabindex="${selected ? 0 : -1}" data-id="${i.id}" data-ref="${esc(i.ref ?? "")}">
		${kindGlyph(i.kind)}<div class="k-main"><div class="k-title">${esc(i.title)}</div><div class="k-meta">${meta ?? rowMeta(i)}</div></div>${right ? `<div class="k-right">${right}</div>` : ""}</div>`;
}

/**
 * Draws a list in `el` that changes only where it must: one child per item, keyed by keyFn(item) (a string), each
 * drawn by renderFn(item) → HTML for exactly one element. A child whose HTML is the same as last time is left as it
 * is, so focus, a text selection and the scroll position stay; one whose HTML changed is replaced (and gets the focus
 * back if it had it); children are moved only when the order changed, and the ones whose item went are removed.
 * Headers and other lines go in as items of their own, with their own keys. onReplace(old, fresh) sees only
 * replacements with the same key, never initial rows or moves. Returns `el`.
 */
function keyedList(el, items, keyFn, renderFn, onReplace) {
	const old = new Map();
	for (const c of [...el.children]) {
		if (c.dataset.key !== undefined) old.set(c.dataset.key, c);
		else c.remove();
	}
	let at = el.firstElementChild;
	const seen = new Set();
	for (const item of items) {
		const key = String(keyFn(item));
		if (seen.has(key)) { console.warn("keyedList: two items with the key", key); continue; }
		seen.add(key);
		const html = renderFn(item);
		let node = old.get(key);
		if (!node || node._html !== html) {
			const t = document.createElement("template");
			t.innerHTML = html.trim();
			const fresh = t.content.firstElementChild ?? document.createElement("div");
			fresh.dataset.key = key;
			fresh._html = html;
			if (node) {
				const hadFocus = node.contains(document.activeElement);
				node.replaceWith(fresh);
				onReplace?.(node, fresh);
				if (hadFocus) (fresh.matches("[tabindex], a, button, input, textarea, select") ? fresh : fresh.querySelector("[tabindex], a, button, input, textarea, select") ?? fresh).focus({ preventScroll: true });
				if (at === node) at = fresh;
			}
			old.set(key, fresh);
			node = fresh;
		}
		if (node !== at) el.insertBefore(node, at);
		else at = at.nextElementSibling;
	}
	for (const [key, node] of old) if (!seen.has(key)) node.remove();
	return el;
}

/**
 * Asks yes or no in the page, in place of the browser's confirm(): resolves true for yes, false for no, Escape or a
 * click outside. `anchorOrText` is the question as text (a box in the middle of the window), or an element the
 * question sits beside (then the question is `text`). `yes` and `no` are the buttons' words; `danger` draws yes in
 * the failed colour. It goes over open dialogs too (the reader), being one itself.
 *   if (!(await confirmIn(`Delete "${l.label}"?`, { yes: "Delete", danger: true }))) return;
 *   if (!(await confirmIn(button, { text: "Remove this picture?", yes: "Remove" }))) return;
 */
function confirmIn(anchorOrText, { text, yes = "OK", no = "Cancel", danger = false } = {}) {
	const anchor = anchorOrText instanceof Element ? anchorOrText : null;
	const question = anchor ? text ?? "Are you sure?" : String(anchorOrText);
	const dlg = document.createElement("dialog");
	dlg.className = `k-confirm${anchor ? " k-anchored" : ""}`;
	dlg.innerHTML = `<form method="dialog"><p>${esc(question)}</p><div class="k-confirm-row"><button type="submit" class="ghost" value="no">${esc(no)}</button>
		<button type="submit" class="primary${danger ? " k-danger" : ""}" value="yes">${esc(yes)}</button></div></form>`;
	document.body.append(dlg);
	return new Promise((resolve) => {
		// Settled from the click itself: the dialog's own close event can come late (or not at all in a page the app hides).
		let done = false;
		const finish = (answer) => {
			if (done) return;
			done = true;
			if (dlg.open) dlg.close();
			dlg.remove();
			resolve(answer);
		};
		dlg.querySelector("form").addEventListener("submit", (e) => { e.preventDefault(); finish(e.submitter?.value === "yes"); });
		dlg.addEventListener("cancel", (e) => { e.preventDefault(); finish(false); });
		dlg.addEventListener("click", (e) => { if (e.target === dlg) finish(false); });
		dlg.addEventListener("close", () => finish(false));
		dlg.showModal();
		if (anchor) {
			const a = anchor.getBoundingClientRect(), w = dlg.offsetWidth, h = dlg.offsetHeight;
			const below = a.bottom + 6 + h < innerHeight;
			dlg.style.left = `${Math.max(8, Math.min(a.right - w, innerWidth - w - 8))}px`;
			dlg.style.top = `${below ? a.bottom + 6 : Math.max(8, a.top - h - 6)}px`;
		}
		dlg.querySelector('[value="yes"]').focus();
	});
}

/**
 * Asks in the page which of a few things, as confirmIn does: `choices` are `{ value, label }`, one button each.
 * Resolves to the value picked, or null when cancelled.
 */
function pickIn(question, choices, { no = "Cancel" } = {}) {
	const dlg = document.createElement("dialog");
	dlg.className = "k-confirm";
	dlg.innerHTML = `<form method="dialog"><p>${esc(question)}</p><div class="k-confirm-row"><button type="submit" class="ghost" value="">${esc(no)}</button>
		${choices.map((c, n) => `<button type="submit" class="${n ? "ghost" : "primary"}" value="${esc(c.value)}">${esc(c.label)}</button>`).join("")}</div></form>`;
	document.body.append(dlg);
	return new Promise((resolve) => {
		let done = false;
		const finish = (v) => {
			if (done) return;
			done = true;
			if (dlg.open) dlg.close();
			dlg.remove();
			resolve(v || null);
		};
		dlg.querySelector("form").addEventListener("submit", (e) => { e.preventDefault(); finish(e.submitter?.value ?? ""); });
		dlg.addEventListener("cancel", (e) => { e.preventDefault(); finish(""); });
		dlg.addEventListener("click", (e) => { if (e.target === dlg) finish(""); });
		dlg.addEventListener("close", () => finish(""));
		dlg.showModal();
		dlg.querySelector(".primary")?.focus();
	});
}

/**
 * Shows pictures in the page, one at a time over everything else (the reader included), in place of opening them in a
 * new tab. `pics` are `{ src, caption }`; `start` is the one shown first. With more than one: arrows, ← and →, a swipe
 * and the dots move between them; Escape, a click outside the picture or × closes it.
 *   viewImages([{ src: "/api/images/12", caption: "Sign-up screen" }]);
 * A link marked `data-view` opens it from a click, with the other `data-view` links in its `data-view-group` around
 * it; its `href` stays, so a middle click still opens a new tab.
 *   <div data-view-group><a href="/api/images/12" data-view data-caption="…"><img …></a> …</div>
 */
function viewImages(pics, start = 0) {
	if (!pics.length) return;
	let at = Math.max(0, Math.min(start, pics.length - 1));
	const many = pics.length > 1;
	const dlg = document.createElement("dialog");
	dlg.className = "k-viewer";
	dlg.setAttribute("aria-label", "Picture");
	dlg.innerHTML = `<figure><img alt=""><figcaption></figcaption></figure>
		<button type="button" class="k-vw-x" data-vw="close" aria-label="Close" title="Close (Esc)">×</button>
		${many ? `<button type="button" class="k-vw-nav k-vw-prev" data-vw="-1" aria-label="Previous picture" title="Previous (←)">‹</button>
		<button type="button" class="k-vw-nav k-vw-next" data-vw="1" aria-label="Next picture" title="Next (→)">›</button>
		<div class="k-vw-dots">${pics.map((_, n) => `<button type="button" data-vw-to="${n}" aria-label="Picture ${n + 1} of ${pics.length}"></button>`).join("")}</div>` : ""}`;
	const img = dlg.querySelector("img"), cap = dlg.querySelector("figcaption");
	const show = () => {
		const p = pics[at];
		img.src = p.src;
		img.alt = p.caption || "";
		cap.textContent = [p.caption, many ? `${at + 1} of ${pics.length}` : ""].filter(Boolean).join(" · ");
		cap.hidden = !cap.textContent;
		dlg.querySelectorAll("[data-vw-to]").forEach((b, n) => b.setAttribute("aria-current", String(n === at)));
	};
	const move = (by) => { if (many) { at = (at + by + pics.length) % pics.length; show(); } };
	const close = () => { if (dlg.open) dlg.close(); dlg.remove(); };
	dlg.addEventListener("click", (e) => {
		const b = e.target.closest("[data-vw], [data-vw-to]");
		if (b?.dataset.vwTo) { at = Number(b.dataset.vwTo); return show(); }
		if (b) return b.dataset.vw === "close" ? close() : move(Number(b.dataset.vw));
		// Anywhere but the picture itself closes it.
		if (e.target !== img) close();
	});
	dlg.addEventListener("keydown", (e) => {
		if (e.key === "ArrowLeft" || e.key === "ArrowRight") { e.preventDefault(); e.stopPropagation(); move(e.key === "ArrowLeft" ? -1 : 1); }
	});
	dlg.addEventListener("close", () => dlg.remove());
	let x0 = null;
	dlg.addEventListener("touchstart", (e) => { x0 = e.touches.length === 1 ? e.touches[0].clientX : null; }, { passive: true });
	dlg.addEventListener("touchend", (e) => {
		if (x0 == null) return;
		const dx = e.changedTouches[0].clientX - x0;
		x0 = null;
		if (Math.abs(dx) > 50) move(dx < 0 ? 1 : -1);
	});
	document.body.append(dlg);
	show();
	dlg.showModal();
	dlg.querySelector(many ? ".k-vw-next" : ".k-vw-x").focus();
}

/**
 * An item's pictures in a row: a small thumbnail of the first, with how many there are when it isn't alone; "" for none.
 * `pics` are { id, caption } (outcome.ts picsOf). A click shows them all (viewImages, by data-view): a row that opens
 * something on a click leaves its links alone.
 */
function picThumb(pics) {
	if (!pics?.length) return "";
	const many = pics.length > 1;
	return `<span class="k-thumb" data-view-group>${pics.map((p, n) => {
		const link = `href="/api/images/${p.id}" data-view data-caption="${esc(p.caption)}"`;
		return n ? `<a ${link} hidden></a>` : `<a ${link} title="${esc(p.caption || "Show the picture")}" aria-label="${many ? `Show its ${pics.length} pictures` : "Show its picture"}"><img src="/api/images/${p.id}" alt="" width="72" height="48" loading="lazy" decoding="async"></a>`;
	}).join("")}${many ? `<b aria-hidden="true">${pics.length}</b>` : ""}</span>`;
}

document.addEventListener("click", (e) => {
	const a = e.target.closest?.("a[data-view]");
	if (!a || e.button !== 0 || e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return;
	e.preventDefault();
	const links = [...(a.closest("[data-view-group]") ?? a.parentElement).querySelectorAll("a[data-view]")];
	viewImages(links.map((l) => ({ src: l.href, caption: l.dataset.caption ?? l.querySelector("img")?.alt ?? "" })), Math.max(0, links.indexOf(a)));
});
