/* ---------- The reader: one item as a document ---------- */

// createReader(host) shows an item in `host` as something to read: a line of context, the title, the brief with its
// pictures, what it asks of you (choices, No objections / Request changes…, a check's steps), the agent's run, the history
// as a thread and one reply box; its properties in a narrow column beside it, each changed in place. Nothing waits
// for a Save: an answer goes at once, a property when it's changed, the title and brief when you leave them.
// It doesn't care where it's shown: today the sheet below opens it over the board (openItemById), and it can sit
// beside a list as a reading pane. Features add sections through hooks.readerDoc and hooks.readerProps (hooks.js);
// the agent's run box comes from ui/dispatch.js: runPanel(item), wireRunPanel(el, item), runLive(item) and
// canResume(item), each used only when dispatch.js is there.
// A new item is the same reader in compose mode (r.compose, fields in r.draft): title, brief, pictures and a few
// properties, and Create.

const RD_PRIORITY = [["1", "P1 · urgent"], ["2", "P2 · before launch"], ["3", "P3 · later"]];
// Lines the board writes when a field changes ("status: todo → doing", "body edited"…): small and grey in the thread.
const RD_CHANGE = /^(created|body edited|image (added|removed)\b.*|options: .*|pick: (one|several)|recommended: .*|default: .*|deadline: .*|Deferred until .*|Back in the queue|[a-z_]+: .* → .*)$/;
const RD_SYSTEM = new Set(["workbench", "board"]);
const RD_SHOWN_NOTES = 8;
const RD_IMAGE_TYPES = ["image/png", "image/jpeg", "image/webp", "image/gif"];
const rdTyping = (a = document.activeElement) => !!a && (a.isContentEditable || a.matches?.("textarea, select, input:not([type=checkbox]):not([type=radio]):not([type=button]):not([type=file])"));
const rdName = () => setting("name") || "Konstantinos";
const rdKey = (k) => `<kbd class="rd-k">${esc(k)}</kbd>`;
/** A property: its label above its value. */
const readerProp = (label, value, cls = "") => `<div class="rd-prop${cls ? ` ${cls}` : ""}"><span class="rd-label">${label}</span>${value}</div>`;
const rdSelect = (field, options, value, label) => `<select class="rd-val" data-field="${field}" aria-label="${esc(label)}">${options.map(([v, l]) => `<option value="${esc(v)}"${String(v) === String(value ?? "") ? " selected" : ""}>${esc(l)}</option>`).join("")}</select>`;
const rdInput = (field, value, label, more = "", ph = "—") => `<input class="rd-val" data-field="${field}" value="${esc(value ?? "")}" aria-label="${esc(label)}" placeholder="${esc(ph)}" spellcheck="false"${more}>`;
const rdAuthor = (a) => a === "kostas" || a === "web" ? rdName() : a === "agent" ? "Agent" : a === "import" ? "Imported" : RD_SYSTEM.has(a) ? "Board" : a || "Someone";
const rdMine = (a) => a === "kostas" || a === "web";
// Someone else on the board (people.ts): history holds a member's name as their author.
const rdPerson = (a) => !!a && !rdMine(a) && a !== "agent" && a !== "import" && !RD_SYSTEM.has(a);
// Who gave an item's answer, as its last answer change says: "" when it's yours (or unknown).
const rdAnsweredBy = (i) => { const a = [...(i.notes ?? [])].reverse().find((n) => /(^| · )answer: .* → /.test(n.text))?.author; return rdPerson(a) ? a : ""; };
const asDataUrl = (file) => new Promise((ok, no) => {
	const f = new FileReader();
	f.onload = () => ok(f.result);
	f.onerror = () => no(f.error);
	f.readAsDataURL(file);
});
const uploadImage = async (itemId, file, caption = "") =>
	api(`/api/items/${itemId}/images`, { method: "POST", body: JSON.stringify({ data: await asDataUrl(file), caption }) });

// Pull an explicit request forward, even in older briefs that put it after the background.
// A preview is always a quote from the brief. The full markdown stays intact for reading and editing.
function rdFocus(i) {
	const body = i.body?.trim() || "";
	const label = {
		decision: askMany(i) ? "Choose any that apply" : optionsOf(i).length ? "Choose one" : "Give your answer",
		review: "What to review", check: "What to test", setup: "What to do", notice: "What changed",
	}[i.kind];
	if (!label || !askOpen(i) || !body) return null;
	const lines = body.split(/\r?\n/);
	let fenced = false, first = -1, at = -1, request = "";
	for (const [n, line] of lines.entries()) {
		if (/^\s*```/.test(line)) { fenced = !fenced; continue; }
		if (fenced || !line.trim() || /^(?:\s|>|[-*] |\d+[.)] |!\[)/.test(line)) continue;
		const match = line.match(/^(?:#{1,6} +)?(\*\*)?(what (?:i need from you|to (?:judge|review|decide|check|test|do)|changed)|your (?:task|call|decision)|to judge|question|decide)([.:?]?)(\*\*)?[.:]?\s*(.*)$/i);
		if (match && (match[3] || match[4])) {
			if (!match[5]) continue;
			if (/^what changed$/i.test(match[2]) && i.kind !== "notice") {
				if (first < 0) first = n;
				continue;
			}
			// “**Decide: Is it clear?**” and “**What to judge** Is it clear?”.
			request = match[1] && !match[4] ? match[5].replace("**", "") : match[5];
			at = n;
			break;
		}
		if (first < 0 && !line.startsWith("#")) first = n;
	}
	if (at < 0) at = first;
	const lead = (request || lines[at] || "").trim();
	const text = lead.length <= 280 ? lead : lead.slice(0, 277).replace(/\s+\S*$/, "") + "…";
	// Keep setup instructions in view. A check has its own interactive list below.
	const fold = i.kind !== "setup" && (body.length > 420 || lines.length > 7 || i.kind === "check" && /^\d+[.)] /m.test(body));
	if (!fold && text && text === lead) {
		if (request || at === 0) lines.splice(at, 1);
		else return { label, text: "", fold, rest: body };
	}
	return { label, text, fold, rest: lines.join("\n").trim() };
}

/* The thread: notes become entries, oldest first. A field change is a grey line, and changes in a row fold into one
   ("4 changes"); your answer, which the board writes as a field change, reads as what you said. */
function rdThread(notes) {
	const out = [];
	for (const n of notes) {
		if (n.text === "created") continue;
		const parts = n.text.includes("\n") ? null : n.text.split(" · ").map((p) => p.trim());
		const change = parts?.every((p) => RD_CHANGE.test(p));
		const said = change && (rdMine(n.author) || rdPerson(n.author)) && parts.map((p) => p.match(/^answer: .* → (.+)$/)?.[1]).find((a) => a && a !== "—");
		if (said) out.push({ type: rdMine(n.author) ? "mine" : "note", note: { ...n, text: `Answered: ${said}` } });
		else if (change || (RD_SYSTEM.has(n.author) && !n.text.includes("\n"))) {
			const last = out.at(-1);
			if (last?.type === "changes") last.notes.push(n); else out.push({ type: "changes", notes: [n] });
		} else out.push({ type: rdMine(n.author) ? "mine" : "note", note: n });
	}
	return out;
}
const rdTime = (at) => `<time title="${esc(at)} UTC">${esc(ago(at))}</time>`;
// Store the position in the ordinary note so the CLI and agents can read it too.
// The link only resolves against the current item's attachments.
function rdSpot(text, images) {
	const match = text.match(/^(?:Objection: )?\[Image #(\d+), (\d{1,3})% from left, (\d{1,3})% from top\] /);
	if (!match || +match[2] > 100 || +match[3] > 100 || !images?.some((m) => m.id === +match[1])) return null;
	return { id: +match[1], x: +match[2], y: +match[3], text: text.slice(match[0].length), objection: text.startsWith("Objection:") };
}

function rdMark(r, m, x, y) {
	const i = r.item;
	const read = x !== undefined;
	const canObject = () => !GUEST && askOpen(r.item) && ["review", "notice"].includes(r.item.kind);
	const dlg = document.createElement("dialog");
	dlg.className = "rd-mark";
	dlg.setAttribute("aria-label", read ? "Marked spot" : "Mark a spot");
	dlg.innerHTML = `<header><strong>${read ? "Marked spot" : "Mark a spot"}</strong>
		<button class="ghost" data-zoom aria-pressed="false">Zoom in</button>
		<button class="ghost" data-close>${read ? "Close" : "Cancel"}</button></header>
		<div class="rd-canvas"><div class="rd-photo"><img src="/api/images/${m.id}" alt="${esc(m.caption)}" draggable="false">
			<span hidden></span></div></div>
		${read ? `<p>${esc(m.caption)}</p>` : `<p>Tap a spot or use the arrow keys. Add a note to keep the item open.${canObject() ? " Request changes to send it back to the agent." : ""}</p>
		<textarea rows="2" placeholder="What should change here?" aria-label="Feedback"></textarea>
		<p class="rd-err" role="alert"></p>
		<footer><button class="${canObject() ? "ghost" : "primary"}" data-note disabled>Add note</button>
			${canObject() ? '<button class="primary" data-change disabled>Request changes</button>' : ""}</footer>`}`;
	const photo = $(".rd-photo", dlg), pin = $("span", photo), img = $("img", photo);
	const field = $("textarea", dlg), zoom = $("[data-zoom]", dlg);
	const update = () => {
		if (x !== undefined) {
			pin.hidden = false;
			pin.style.left = x + "%";
			pin.style.top = y + "%";
		}
		for (const b of dlg.querySelectorAll("footer button")) b.disabled = pin.hidden || !field.value.trim();
	};
	const move = (a, b) => {
		const pct = (n) => Math.max(0, Math.min(100, Math.round(n)));
		x = pct(a); y = pct(b);
		update();
	};
	if (field) {
		photo.tabIndex = 0;
		photo.setAttribute("aria-label", "Place marker with arrow keys");
		photo.onclick = (e) => {
			if (!img.naturalWidth) return;
			const rect = img.getBoundingClientRect();
			move(100 * (e.clientX - rect.left) / rect.width, 100 * (e.clientY - rect.top) / rect.height);
		};
		photo.onkeydown = (e) => {
			const step = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[e.key];
			if (!step) return;
			e.preventDefault();
			move((x ?? 50) + step[0], (y ?? 50) + step[1]);
			pin.scrollIntoView({ block: "nearest", inline: "nearest" });
		};
		field.oninput = update;
		$("footer", dlg).onclick = async (e) => {
			const b = e.target.closest("button");
			if (!b || b.disabled || r.busy) return;
			const change = b.hasAttribute("data-change");
			const err = $(".rd-err", dlg);
			if (r.item?.id !== i.id || !r.item.images?.some((p) => p.id === m.id) || (change && !canObject())) {
				err.textContent = "The item changed. Copy your feedback and reopen it.";
				return;
			}
			const text = `[Image #${m.id}, ${x}% from left, ${y}% from top] ${field.value.trim()}`;
			dlg.inert = true;
			const sent = await (change ? r.object(text) : r.note(text));
			dlg.inert = false;
			if (!sent || r.err) { err.textContent = r.err || "Try again."; return; }
			dlg.close();
			if (!change) toast("Note added");
		};
	}
	zoom.onclick = () => {
		const big = dlg.classList.toggle("zoomed");
		zoom.setAttribute("aria-pressed", String(big));
		zoom.textContent = big ? "Fit image" : "Zoom in";
		if (!pin.hidden) pin.scrollIntoView({ block: "center", inline: "center" });
	};
	$("[data-close]", dlg).onclick = () => dlg.close();
	dlg.onclose = () => dlg.remove();
	update();
	document.body.append(dlg);
	dlg.showModal();
}

function rdEntry(e, images) {
	if (e.type === "changes") {
		// Someone else's change says who made it.
		const line = (n) => `<div class="rd-change">${rdPerson(n.author) ? `${esc(n.author)}: ` : ""}${esc(n.text)} <span class="rd-dot">·</span> ${rdTime(n.at)}</div>`;
		if (e.notes.length === 1) return line(e.notes[0]);
		return `<details class="rd-changes"><summary>${e.notes.length} changes <span class="rd-dot">·</span> ${rdTime(e.notes.at(-1).at)}</summary>${e.notes.map(line).join("")}</details>`;
	}
	const n = e.note;
	const spot = rdSpot(n.text, images);
	const message = spot?.text ?? n.text;
	const link = spot ? `<button type="button" class="rd-link rd-spot" data-rd-pin="${spot.id}" data-x="${spot.x}" data-y="${spot.y}">${glyph("image")}${spot.objection ? "Change requested · " : ""}View marked spot</button>` : "";
	const text = link + (message.includes("\n") ? `<div class="rd-md">${md(message)}</div>` : `<div class="rd-line">${esc(message)}</div>`);
	return `<div class="rd-note${e.type === "mine" ? " mine" : ""}"><div class="rd-who"><b>${esc(rdAuthor(n.author))}</b> ${rdTime(n.at)}</div>${text}</div>`;
}

/* The core properties, in order; features add theirs with hooks.readerProps. In compose mode only those that make
   sense for a new item show. The ones with nothing in them, and a decision's choices (they're in the item itself), wait
   behind one line that names them (rdMore), so the column says only what's known. */
const rdRun = (i) => !i.session && typeof runsOf === "function" ? runsOf(i).find((x) => x.session) : null;
const rdMore = (i, r) => r.compose || r.propsAll ? [] : [!i.area && "area", !i.branch && "branch", !i.session && !i.desktop && !rdRun(i) && "session", i.kind === "decision" && "choices"].filter(Boolean);
// A member only reads the branch and the session: nothing of theirs to edit there.
const rdMoreEdit = (i, r) => rdMore(i, r).filter((k) => !MEMBER || (k !== "branch" && k !== "session"));
const RD_PROPS = [
	{ order: 10, html: (i, r) => r.compose ? "" : readerProp("Status", rdSelect("status", STATUSES.map((s) => [s, s]), i.status, "Status")) },
	{ order: 20, html: (i) => readerProp("Assigned to", rdSelect("owner", [["kostas", rdName()], ["agent", "Agent"]], i.owner, "Assigned to")) },
	// Who a person's item waits on, on a board with more than one person (people.ts): the Inbox's queue lists them.
	{ order: 25, html: (i) => {
		const people = typeof ib === "object" ? ib.q?.people ?? [] : [];
		if (i.owner !== "kostas" || people.length < 2) return "";
		const opts = [...people.map((p) => [p.id, p.name]), ["*", "Anyone"]];
		const now = i.for_person || "kostas";
		// Someone no longer on the list (removed since): shown by the name the board gives.
		if (!opts.some(([v]) => v === now)) opts.push([now, i.for_name || "Someone"]);
		return readerProp("For", rdSelect("for_person", opts, now, "Waiting for"));
	} },
	{ order: 30, html: (i) => readerProp("Kind", rdSelect("kind", KINDS.map((k) => [k, k]), i.kind, "Kind")) },
	{ order: 40, html: (i) => readerProp("Priority", rdSelect("priority", RD_PRIORITY, i.priority, "Priority")) },
	{ order: 50, html: (i) => readerProp("Project", rdSelect("project", state.allProjects.filter((p) => !p.archived_at || p.slug === i.project).map((p) => [p.slug, p.name]), i.project, "Project")) },
	{ order: 60, html: (i, r) => r.compose || rdMore(i, r).includes("area") ? "" : readerProp("Area", rdInput("area", i.area, "Area", ' list="areas"')) },
	// The branch is what Merge it merges, the session what an agent resumes: a member reads them (access.ts).
	{ order: 70, html: (i, r) => r.compose || rdMore(i, r).includes("branch") ? "" : readerProp("Branch", MEMBER ? esc(i.branch || "—") : rdInput("branch", i.branch, "Branch")) },
	{ order: 80, html: (i, r) => {
		if (r.compose || rdMore(i, r).includes("session")) return "";
		// The server's link (a Claude Code or a Desktop session, dispatch.ts desktopLink), opened by the page itself.
		// The field is the session an agent recorded on the item (start_item); the board's own runs keep theirs on the
		// run, so with none recorded it shows the newest run's, greyed (dispatch.js runsOf), and that run's link.
		const run = rdRun(i);
		const href = i.session ? i.desktop || ((!i.session_provider || i.session_provider === "claude") && sessionHref(i.session)) : run?.desktop || "";
		const more = run ? ` title="${esc(`From a run of ${ago(run.started_at)}`)}"` : "";
		return readerProp("Session", (MEMBER ? esc(i.session || "—") : rdInput("session", i.session, "Session", more, run?.session)) + (href ? `<a class="rd-small" href="${esc(href)}" title="Opens the session in Claude Desktop on this computer">Open in Claude Desktop</a>` : ""));
	} },
	{ order: 81, html: (i, r) => r.compose ? "" : [
		["Agent", [{codex:"Codex",claude:"Claude Code",dsh:"DeepSeek Harness",external:"External session",board:"Board"}[i.session_provider], i.session_device].filter(Boolean).join(" · ")],
		["Acceptance", i.acceptance], ["Revision", i.revision], ["Merge into", i.merge_target],
		["Checks", i.verification], ["Remaining", i.remaining],
	].map(([label, text]) => text ? readerProp(label, `<span class="rd-text">${esc(text)}</span>`) : "").join("") },
	// A decision's choices, one per line.
	{ order: 85, html: (i, r) => i.kind !== "decision" || rdMore(i, r).includes("choices") ? "" : readerProp("Choices", `<textarea class="rd-val" data-field="options" rows="${Math.max(2, optionsOf(i).length)}" placeholder="One per line" aria-label="Choices, one per line">${esc(optionsOf(i).join("\n"))}</textarea>`) },
	{ order: 110, html: (i, r) => {
		const code = !r.compose && state.code[i.ref];
		if (!code || (!code.prs.length && !code.commits.length)) return "";
		const prs = [...code.prs].sort((a, b) => b.number - a.number).map((pr) => `<li title="${esc(pr.title)}"><a href="${esc(pr.url)}" target="_blank" rel="noreferrer">PR #${pr.number}</a> <span class="pr ${pr.state}">${pr.draft ? "draft" : pr.state.toLowerCase()}</span>${pr.review ? ` · ${esc(pr.review.toLowerCase().replaceAll("_", " "))}` : ""}${pr.checks ? ` · checks<i class="ck ${pr.checks}"></i>` : ""}</li>`);
		const commits = code.commits.slice(0, 6).map((c) => `<li title="${esc(`${c.subject} · ${c.date}`)}"><code>${c.url ? `<a href="${esc(c.url)}" target="_blank" rel="noreferrer">${esc(c.short)}</a>` : esc(c.short)}</code> ${esc(c.subject)}</li>`);
		const more = code.commits.length > 6 ? `<li class="rd-muted">${code.commits.length - 6} more commits</li>` : "";
		return readerProp("Code", `<ul class="rd-code">${[...prs, ...commits].join("")}${more}</ul>`);
	} },
	{ order: 130, html: (i, r) => !r.compose && i.sources ? readerProp("From", `<span class="rd-text">${esc(i.sources)}</span>`) : "" },
	{ order: 190, html: (i, r) => { const more = rdMoreEdit(i, r); return more.length ? `<div class="rd-prop"><button type="button" class="rd-link rd-small" data-rd-more>Edit ${more.length > 1 ? `${more.slice(0, -1).join(", ")} or ` : ""}${more.at(-1)}</button></div>` : ""; } },
	{ order: 200, html: (i, r) => r.compose || !i.updated_at ? "" : `<div class="rd-prop rd-muted rd-small">Updated ${esc(ago(i.updated_at))}</div>` },
];

function createReader(host, opts = {}) {
	const r = {
		host, item: null, compose: false, draft: null, full: null, pending: [], drafts: new Map(), resume: new Set(), toAgent: new Map(),
		briefEdit: false, manage: false, picture: null, compare: false, later: false, mode: "", allNotes: false, ownerPicked: false, err: "", propsOpen: false, propsAll: false,
	};
	host.classList.add("rd");
	host.innerHTML = `<div class="rd-bar">
			${opts.nav ? `<button type="button" class="icon-btn" data-rd-nav="-1" title="Previous item (K)" aria-label="Previous item"><svg viewBox="0 0 16 16" fill="none" stroke="currentColor"><g stroke-width="1.6"><path d="m4 10 4-4 4 4"/></g></svg></button>
			<button type="button" class="icon-btn" data-rd-nav="1" title="Next item (J)" aria-label="Next item"><svg viewBox="0 0 16 16" fill="none" stroke="currentColor"><g stroke-width="1.6"><path d="m4 6 4 4 4-4"/></g></svg></button>` : ""}
			${opts.close ? `<button type="button" class="icon-btn" data-rd-close title="Close (Esc)" aria-label="Close"><svg viewBox="0 0 16 16" fill="none" stroke="currentColor"><g stroke-width="1.6"><path d="m4 4 8 8M12 4l-8 8"/></g></svg></button>` : ""}
		</div>
		<div class="rd-scroll" tabindex="-1">
			<div class="rd-cols">
				<article class="rd-doc">
					<div data-part="ctx"></div><div data-part="runtop"></div><div data-part="title"></div>
					<div data-part="focus"></div><div data-part="gallery"></div>
					<div data-part="brief"></div><div data-part="images"></div><div data-slot="lead"></div><div data-slot="action"></div><div data-part="quiet"></div>
					<div data-part="runend"></div><div data-part="thread"></div><div data-part="reply"></div><div data-part="err"></div>
				</article>
				<aside class="rd-side" aria-label="Properties">
					<button type="button" class="rd-props-toggle" data-rd-props>Properties</button>
					<div class="rd-props" data-slot="props"></div>
				</aside>
			</div>
		</div>
		<input type="file" class="rd-file" accept="image/png,image/jpeg,image/webp,image/gif" multiple hidden>`;
	const scroller = $(".rd-scroll", host);
	const fileInput = $(".rd-file", host);
	// On a phone an ask's choices dock at the bottom (inbox.css). A list of them taller than half the screen would
	// cover the brief, so it stays where it is (rd-act-tall). Measured by its sections, which the docking doesn't size.
	const actionBox = $('[data-slot="action"]', host);
	new ResizeObserver(() => {
		const h = [...actionBox.children].reduce((n, c) => n + c.offsetHeight, 0);
		host.classList.toggle("rd-act-tall", h > scroller.clientHeight / 2);
	}).observe(actionBox);

	/* Drawing. Each part is redrawn only when its markup changed, and never while you type in it, so a refresh
	   from the server doesn't take your cursor or your words. */
	function part(name, html) {
		const old = $(`[data-part="${name}"]`, host);
		if (old._html === html) return old;
		if (!["runtop", "runend"].includes(name) && rdTyping() && old.contains(document.activeElement)) return;
		const el = old.cloneNode(false);
		el.innerHTML = html;
		el._html = html;
		// What you'd typed in a box that's drawn again stays.
		for (const t of old.querySelectorAll("textarea[data-keep]")) { const n = $(`textarea[data-keep="${t.dataset.keep}"]`, el); if (n && t.value) n.value = t.value; }
		old.replaceWith(el);
		return el;
	}
	function slot(name, sections) {
		const box = $(`[data-slot="${name}"]`, host);
		while (box.children.length < sections.length) box.append(document.createElement("div"));
		while (box.children.length > sections.length) box.lastElementChild.remove();
		sections.forEach((s, n) => {
			let html = "";
			try { html = s.html(r.compose ? r.draft : r.item, r) || ""; } catch (e) { console.error(e); }
			const old = box.children[n];
			if (old._html === html && old._sec === s) return;
			if (rdTyping() && old.contains(document.activeElement)) return;
			const el = document.createElement("div");
			el.className = "rd-sec";
			el.innerHTML = html;
			el._html = html;
			el._sec = s;
			old.replaceWith(el);
			if (s.wire && html) try { s.wire(el, r.compose ? r.draft : r.item, r); } catch (e) { console.error(e); }
		});
	}
	r.render = () => {
		const item = r.compose ? r.draft : r.item;
		if (!item) return;
		// Which item it shows, for live updates (live.js: who else has it open).
		host.dataset.item = !r.compose && item.id ? String(item.id) : "";
		host.classList.toggle("rd-composing", r.compose);
		if (!item.images?.length) r.manage = false;
		host.classList.toggle("rd-props-open", r.propsOpen);
		const run = !r.compose && typeof runPanel === "function" ? runPanel(item) : "";
		// Pick the location once per visit. Moving a run when it ends shifts the entire document.
		if (r.runItem !== item.id || !run) {
			r.runItem = run ? item.id : null;
			r.runAtTop = !!run && typeof runLive === "function" && runLive(item);
		}
		part("ctx", ctxHtml(item));
		const top = part("runtop", r.runAtTop ? run : "");
		part("title", `<textarea class="rd-title" data-rd-title rows="1" placeholder="What needs to be done?" aria-label="Title">${esc(item.title)}</textarea>`);
		slot("lead", r.compose ? [] : hooks.readerDoc.filter((s) => s.slot === "lead"));
		const focus = !r.compose && !r.briefEdit && rdFocus(item);
		part("focus", focus ? `<section class="rd-focus"><h2>${focus.label}</h2>${focus.text ? `<div class="rd-md">${md(focus.text)}</div>` : ""}</section>` : "");
		part("gallery", !r.compose && !r.manage ? galleryHtml(item) : "");
		part("brief", briefHtml(item, focus));
		part("images", imagesHtml(item));
		slot("action", r.compose ? [] : [RD_ACTION, ...hooks.readerDoc.filter((s) => s.slot === "action")]);
		part("quiet", quietHtml(item));
		const end = part("runend", r.runAtTop ? "" : run);
		if (run && typeof wireRunPanel === "function") wireRunPanel(r.runAtTop ? top : end, item);
		part("thread", r.compose ? "" : threadHtml(item));
		part("reply", r.compose ? "" : replyHtml(item));
		if (!r.compose && item.id) part("replyfoot", replyFoot(item));
		part("err", r.err ? `<p class="rd-err" role="alert">${esc(r.err)}</p>` : "");
		// A closed item's list entry lacks editable values. Don't offer blank fields while it loads.
		const summary = item.loading && !OPEN.includes(item.status);
		slot("props", summary ? [] : [...RD_PROPS, ...hooks.readerProps].sort((a, b) => (a.order ?? 150) - (b.order ?? 150)));
		// A button that answered is gone now: keys go on working in the reader rather than the page behind it.
		if ((!document.activeElement || document.activeElement === document.body) && host.getClientRects().length) scroller.focus({ preventScroll: true });
	};

	function ctxHtml(i) {
		const creator = i.notes?.find((n) => n.text === "created")?.author;
		const by = r.compose ? "new" : !i.created_at ? "" : `${rdMine(creator) ? "added by you" : creator === "agent" ? "added by the agent" : creator === "import" ? "imported" : "filed"} ${ago(i.created_at)}`;
		const status = !r.compose && i.status !== "todo" ? `<span class="rd-status st-${i.status}">${esc(i.status)}${i.done_at && !OPEN.includes(i.status) ? ` ${esc(ago(i.done_at))}` : ""}</span>` : "";
		return `<div class="rd-ctx">${i.ref ? `<button type="button" class="ref" data-copy="wb-${esc(i.ref)}" title="Copy wb-${esc(i.ref)}">wb-${esc(i.ref)}</button>` : ""}
			<span class="rd-kind">${kindGlyph(i.kind)}${esc(i.kind)}</span>${i.project ? `<span>${esc(projectName(i.project))}</span>` : ""}${by ? `<span>${esc(by)}</span>` : ""}${status}${heres(i)}</div>`;
	}
	// Who else has it open (live.js), kept current there between renders.
	function heres(i) {
		if (r.compose || !i.id || typeof liveHere !== "function") return "";
		const text = liveHere(i.id);
		return `<span class="rd-here" data-here="${i.id}"${text ? "" : " hidden"}>${esc(text)}</span>`;
	}
	function briefHtml(i, focus) {
		if (r.compose || r.briefEdit) {
			const hint = r.compose ? "You can use Markdown and paste or drop images here." : `${rdKey("Ctrl")} ${rdKey("Enter")} or click outside to save · ${rdKey("Esc")} to cancel`;
			return `<textarea class="rd-brief-edit" data-rd-brief data-keep="brief-${i.id ?? "new"}" placeholder="Add instructions, background or links" aria-label="Details">${esc(i.body ?? "")}</textarea>
				<div class="rd-tools"><span class="rd-muted${r.compose ? "" : " rd-keyhint"}">${hint}</span><span class="spacer"></span><button type="button" class="rd-link" data-rd-add-image>Add image</button></div>`;
		}
		if (i.body === undefined) return `<div class="rd-brief rd-muted">Loading the details…</div>`;
		const source = focus ? focus.rest : i.body.trim();
		let body = source ? `<div class="rd-brief rd-md">${md(source)}</div>` : focus ? "" : '<div class="rd-brief rd-muted">No details.</div>';
		if (focus?.fold) body = `<details class="rd-details fold"><summary>Full brief <span>${source.split(/\s+/).length} words</span></summary>${body}</details>`;
		return `<div class="rd-detail-row">${body}<div class="rd-tools"><button type="button" class="rd-link" data-rd-edit-brief>Edit ${rdKey("E")}</button><button type="button" class="rd-link" data-rd-add-image>Add image</button>${i.images?.length ? `<button type="button" class="rd-link" data-rd-manage>${r.manage ? "View images" : "Edit images"}</button>` : ""}</div></div>`;
	}
	function galleryHtml(i) {
		const pics = i.images || [];
		if (!pics.length) return i.image_count && i.loading ? '<p class="rd-muted">Loading pictures…</p>' : "";
		const many = pics.length > 1;
		const at = Math.max(0, pics.findIndex((m) => m.id === r.picture));
		const pair = many && r.compare;
		const shown = pair ? [at, (at + 1) % pics.length] : [at];
		const picker = many ? `<select class="k-pick" data-rd-picture aria-label="Picture">${pics.map((m, n) =>
			`<option value="${m.id}"${n === at ? " selected" : ""}>${n + 1} of ${pics.length}${m.caption ? " · " + esc(m.caption) : ""}</option>`).join("")}</select>` : "";
		const figure = (n) => {
			const m = pics[n];
			return `<figure>
				<a href="/api/images/${m.id}" data-rd-enlarge="${n}" target="_blank" rel="noreferrer" aria-label="Enlarge picture ${n + 1}">
					<img src="/api/images/${m.id}" alt="${esc(m.caption || "Picture " + (n + 1))}">
				</a>
				<figcaption>${pair ? `<b>${n + 1}</b>` : ""}${esc(m.caption)}
					<div class="rd-picture-tools">
						<button type="button" class="rd-link" data-rd-enlarge="${n}">Enlarge</button>
						<button type="button" class="rd-link" data-rd-pin="${m.id}" aria-label="Mark a spot on picture ${n + 1}">Mark a spot</button>
					</div>
				</figcaption></figure>`;
		};
		return `<section class="rd-gallery" aria-label="Pictures">
			${many ? `<div class="rd-gallery-nav">
				<button type="button" data-rd-step="-1" aria-label="Previous picture">‹</button>${picker}
				<button type="button" data-rd-step="1" aria-label="Next picture">›</button>
				<button type="button" data-rd-compare aria-pressed="${!!pair}">${pair ? "Single view" : "Compare"}</button></div>` : ""}
			<div class="rd-frames${shown.some((n) => pics[n].width > pics[n].height) ? " wide" : ""}" aria-live="polite">${shown.map(figure).join("")}</div></section>`;
	}
	function imagesHtml(i) {
		const saved = (r.manage ? i.images || [] : []).map((m) => `<figure><a href="/api/images/${m.id}" target="_blank" rel="noreferrer" title="View full size" data-view><img src="/api/images/${m.id}" alt="${esc(m.caption)}"${m.width && m.height ? ` width="${m.width}" height="${m.height}"` : ""}></a>
			<figcaption><input class="cap" data-cap="${m.id}" value="${esc(m.caption)}" placeholder="Add a caption" aria-label="Caption"><button type="button" class="rd-link" data-rd-unimage="${m.id}">Remove</button></figcaption></figure>`);
		const pending = r.pending.map((p, n) => `<figure class="${p.busy ? "pending" : ""}"><a href="${p.url}" target="_blank" rel="noreferrer" data-view><img src="${p.url}" alt=""></a>
			<figcaption><input class="cap" data-pending="${n}" value="${esc(p.caption)}" placeholder="Add a caption" aria-label="Caption">${p.busy ? "" : `<button type="button" class="rd-link" data-rd-unpend="${n}">Remove</button>`}</figcaption></figure>`);
		return saved.length || pending.length ? `<div class="rd-images" data-view-group>${[...saved, ...pending].join("")}</div>` : "";
	}
	function quietHtml(i) {
		if (r.compose) return `<div class="rd-quiet rd-create"><button type="button" class="primary" data-rd-create>Create</button><button type="button" class="rd-link" data-rd-cancel>Cancel</button><span class="rd-muted rd-keyhint">${rdKey("Ctrl")} ${rdKey("Enter")} creates it</span></div>`;
		if (!i.id || !OPEN.includes(i.status) || (i.assigned && i.session_provider !== "board") || (typeof runActive === "function" && runActive(i.id))) return "";
		const b = (what, label, key, title) => `<button type="button" class="rd-q" data-rd-act="${what}" title="${esc(title)}">${label} ${rdKey(key)}</button>`;
		if (r.later) return `<div class="rd-quiet rd-later"><span class="rd-muted">Snooze until</span>
			<button type="button" class="rd-q" data-rd-later="tomorrow">Tomorrow ${rdKey("D")}</button><button type="button" class="rd-q" data-rd-later="in 3 days">In 3 days ${rdKey("3")}</button>
			<button type="button" class="rd-q" data-rd-later="next week">Next week ${rdKey("W")}</button><label class="rd-q">Another day <input type="date" data-rd-later-date min="${rdLocalDate(new Date(Date.now() + 86400e3))}"></label>
			<button type="button" class="rd-link" data-rd-later-off>Cancel</button></div>`;
		const yours = i.owner === "kostas";
		return `<div class="rd-quiet">${yours && ASK_KINDS.includes(i.kind) ? "" : b("done", "Done", "M", "Mark it done")}${b("drop", "Drop", "X", "Close this item without completing it")}${yours ? b("later", "Later", "D", "Hide this from your Inbox until the date you choose") : ""}${yours && !askExplicit(i) ? b("giveback", "Give back", "G", "Let the agent decide") : ""}</div>`;
	}
	function threadHtml(i) {
		if (!i.id) return "";
		if (!i.notes) return `<h2 class="rd-h">History</h2><p class="rd-muted">Loading the history…</p>`;
		const all = rdThread(i.notes);
		if (!all.length) return "";
		const hidden = r.allNotes ? 0 : Math.max(0, all.length - RD_SHOWN_NOTES);
		return `<h2 class="rd-h">History</h2><div class="rd-thread">${hidden ? `<button type="button" class="rd-link rd-earlier" data-rd-earlier>Show ${hidden} earlier</button>` : ""}${all.slice(hidden).map((e) => rdEntry(e, i.images)).join("")}</div>`;
	}
	// The one reply box. On an ask it answers (a decision) or objects (a review, a notice); otherwise it adds a note.
	const defaultMode = (i) => (askOpen(i) && i.kind === "decision" ? "answer" : askOpen(i) && (i.kind === "review" || i.kind === "notice") ? "object" : "note");
	const RD_MODES = {
		answer: { ph: "Answer in your own words…", send: "Answer" },
		object: { ph: "What should the agent change?", send: "Request changes" },
		note: { ph: "Add a note…", send: "Add note" },
	// A note with "send to the agent" ticked: the agent's session goes on with it (ui/dispatch.js continueAgent).
	agent: { ph: "Send a message to the agent in this session…", send: "Send to the agent" },
		giveback: { ph: "Leave blank to send “Go with your recommendation.”", send: "Give back" },
	};
	// The box itself is drawn once per item, so what you type (and the cursor) stays while the rest changes; what it
	// does (its placeholder, its foot) follows the item.
	const replyHtml = (i) => !i.id ? "" : `<div class="rd-reply"><textarea data-rd-reply data-keep="reply-${i.id}" rows="1"></textarea><div data-part="replyfoot"></div></div>`;
	function replyFoot(i) {
		const mode = r.mode || defaultMode(i), def = defaultMode(i);
		const toAgent = mode === "note" && toAgentIt(i);
		const m = RD_MODES[toAgent ? "agent" : mode];
		const t = $("[data-rd-reply]", host);
		if (t) { t.placeholder = m.ph; t.setAttribute("aria-label", m.send); }
		const swap = mode === "giveback" ? `<button type="button" class="rd-link" data-rd-mode="">Cancel</button>`
			: def !== "note" ? `<button type="button" class="rd-link" data-rd-mode="${mode === "note" ? "" : "note"}">${mode === "note" ? (def === "answer" ? "Answer instead" : "Request changes instead") : "Add a note instead"}</button>` : "";
		// The tick and the button go together, on the right, even when the line wraps.
		return `<div class="rd-reply-foot"><span class="rd-muted rd-keyhint">${rdKey("Enter")} ${esc(m.send.toLowerCase())} · ${rdKey("Shift")} ${rdKey("Enter")} new line</span>${swap}
			<span class="rd-reply-go">${mode === "answer" || mode === "object" ? resumeHtml(i) : mode === "note" ? agentTickHtml(i) : ""}<button type="button" class="${toAgent ? "primary" : "ghost"} sm" data-rd-reply-send>${esc(m.send)}</button></span></div>`;
	}
	// Pin the recipient when the user chooses it. A refresh must never redirect
	// a draft to a different session or silently post it as a note.
	const canContinueIt = (i) => typeof canContinue === "function" && !!i.id && canContinue(i);
	const toAgentIt = (i) => r.toAgent.has(i.id);
	function agentTickHtml(i) {
		const target = r.toAgent.get(i.id);
		if (!target && !canContinueIt(i)) return "";
		const run = runOf(i);
		const label = target && target !== run?.id ? "Run #" + target + " · select again"
			: (run.kind === "explain" ? "Explanation" : run.kind === "land" ? "Merge" : "Session") + " #" + run.id;
		return `<label class="rd-resume" title="Send to the agent in this run’s session"><input type="checkbox" data-rd-to-agent${target ? " checked" : ""}> ${esc(label)}</label>`;
	}
	// "Resume the agent": the answer also starts an agent on the item (ui/dispatch.js decides when that can be).
	const canResumeIt = (i) => typeof canResume === "function" && !!i.id && canResume(i);
	function resumeHtml(i) {
		if (!canResumeIt(i)) return "";
		const folder = state.allProjects.find((p) => p.slug === i.project)?.path ?? "its folder";
		return `<label class="rd-resume" title="${esc(`After you answer, start an agent in ${folder}`)}"><input type="checkbox" data-rd-resume${r.resume.has(i.id) ? " checked" : ""}> start an agent</label>`;
	}
	const sending = (i) => r.resume.has(i.id) && canResumeIt(i);
	r.resumeHtml = resumeHtml;

	/* The action area: what the item asks of you. Decisions: the choices (1–9), the recommended one marked; ticks and
	   one Answer when several can be picked. Reviews and notices: No objections / Got it, and Request changes…. */
	const RD_ACTION = {
		html(i) {
			if (!i.id || !ASK_KINDS.includes(i.kind)) return "";
			// Sent, and on its way: say so at once; nothing here can be clicked again meanwhile.
			if (r.busy?.id === i.id && r.busy.shows) return `<div class="rd-answered"><span class="rd-label">Your answer</span><div>${esc(r.busy.shows)}</div></div>`;
			if (!askOpen(i)) return i.answer ? `<div class="rd-answered"><span class="rd-label">${i.answer_source === "default" ? "Timed default" : i.answer_source === "reported" ? "Answer recorded by agent" : rdAnsweredBy(i) ? `${esc(rdAnsweredBy(i))}'s answer` : i.answer_source === "human" ? "Your answer" : "Recorded answer"}</span><div>${esc(i.answer)}</div>${i.kind === "decision" ? `<button type="button" class="rd-link rd-reopen" data-rd-reopen title="Open the decision again and pick another answer">Change answer</button>` : ""}</div>` : "";
			if (i.kind !== "decision") {
				return `<div class="rd-act"><div class="rd-acts"><button type="button" class="rd-choice rd-ok" data-rd-ack>${i.kind === "review" ? "No objections" : "Got it"} ${rdKey("A")}</button>
					<button type="button" class="rd-choice rd-no" data-rd-object>Request changes… ${rdKey("O")}</button></div>${resumeHtml(i) ? `<div class="rd-act-foot">${resumeHtml(i)}</div>` : ""}</div>`;
			}
			const options = optionsOf(i);
			// The agent's pick: its recommended options, else one whose words say "(recommended)".
			const rec = askRecommended(i).length ? askRecommended(i) : options.filter((o) => /\(recommended\)\s*$/i.test(o));
			if (!options.length) return `<div class="rd-act"><button type="button" class="rd-link" data-rd-own>Answer in your own words ${rdKey("O")}</button></div>`;
			if (askMany(i)) {
				const ticked = askTicked(i);
				return `<div class="rd-act"><div class="rd-choices">${options.map((o, n) => `<label class="rd-choice rd-pick${ticked.has(o) ? " on" : ""}${rec.includes(o) ? " rec" : ""}">
					<input type="checkbox" data-rd-tick value="${esc(o)}"${ticked.has(o) ? " checked" : ""}>${n < 9 ? rdKey(n + 1) : ""}<span>${esc(o)}</span>${rec.includes(o) && !/\(recommended\)/i.test(o) ? `<small>recommended</small>` : ""}</label>`).join("")}</div>
					<div class="rd-act-foot"><button type="button" class="ghost" data-rd-send-picks>${ticked.size ? `Answer with ${ticked.size}` : "Answer: none of them"}</button>${resumeHtml(i)}
					<button type="button" class="rd-link" data-rd-own>Or answer in your own words ${rdKey("O")}</button></div></div>`;
			}
			return `<div class="rd-act"><div class="rd-choices">${options.map((o, n) => `<button type="button" class="rd-choice${rec.includes(o) ? " rec" : ""}" data-rd-choice="${n}">${n < 9 ? rdKey(n + 1) : ""}<span>${esc(o)}</span>${rec.includes(o) && !/\(recommended\)/i.test(o) ? "<small>recommended</small>" : ""}</button>`).join("")}</div>
				<div class="rd-act-foot">${resumeHtml(i)}<button type="button" class="rd-link" data-rd-own>Or answer in your own words ${rdKey("O")}</button></div></div>`;
		},
	};

	/* Showing an item. */
	r.show = (item) => {
		const same = !r.compose && r.item && item.id === r.item.id;
		if (!same) leaveItem();
		r.compose = false;
		r.draft = null;
		r.item = item;
		r.full = item.loading ? null : item;
		if (!same) {
			Object.assign(r, { briefEdit: false, manage: false, picture: null, compare: false, later: false, mode: "", allNotes: false, propsAll: false, err: "" });
			r.render();
			const reply = $("[data-rd-reply]", host);
			if (reply) reply.value = r.drafts.get(item.id) ?? "";
			scroller.scrollTop = 0;
		} else r.render();
		if (item.loading) r.reload();
		else rdLoadCode(item.ref);
	};
	// The item's pull requests and commits (GET /api/code?item=): asked when it's shown and each time it's read again,
	// kept by ref in state.code for its Code section. Drawn again only when the answer changed (api() gives back the
	// same object when the board answered 304).
	async function rdLoadCode(ref) {
		if (!ref || r.compose) return;
		try {
			const got = (await api(`/api/code?item=wb-${encodeURIComponent(ref)}`))[ref];
			if (!got) return;
			state.code[ref] = got;
			if (r.compose || r.item?.ref !== ref || r.codeShown === got) return;
			r.codeShown = got;
			r.render();
		} catch {}
	}
	// The item as the server has it now; nothing happens when it hasn't changed (api() gives back the same object).
	r.reload = async () => {
		const id = r.item?.id;
		if (!id || r.compose) return;
		rdLoadCode(r.item.ref);
		try {
			const full = await api(`/api/items/${id}`);
			if (r.compose || r.item?.id !== id || full === r.full) return;
			r.take(full);
		} catch (e) { if (r.item?.id === id) r.error(e.message); }
	};
	// An answer taken back elsewhere (a toast's Undo): this reader shows the decision open again.
	hooks.settled.push((item) => { if (item && !r.busy && !r.compose && r.item?.id === item.id) r.take(item); });
	r.take = (item) => {
		if (!item || r.compose) return;
		if (r.item?.id !== item.id) return r.show(item);
		r.item = item;
		r.full = item;
		r.render();
	};
	r.error = (text) => { r.err = text || ""; r.render(); };
	r.open = (id) => (opts.open ? opts.open(id) : openItemById(id)).catch((e) => toast(e.message));
	// Leaving an item: what you'd typed in the reply box waits for you to come back to it.
	function leaveItem() {
		r.runItem = null;
		const t = $("[data-rd-reply]", host);
		if (r.item?.id && t) { if (t.value.trim()) r.drafts.set(r.item.id, t.value); else r.drafts.delete(r.item.id); }
		r.pending.forEach((p) => URL.revokeObjectURL(p.url));
		r.pending = [];
	}
	r.leave = leaveItem;

	/** A new item: the same reader with the title and brief open, a few properties, and Create. */
	r.composeNew = (draft) => {
		leaveItem();
		Object.assign(r, { item: null, full: null, compose: true, draft: { title: "", body: "", options: "[]", ...draft }, ownerPicked: false, briefEdit: false, manage: false, picture: null, compare: false, later: false, err: "" });
		r.render();
		scroller.scrollTop = 0;
		setTimeout(() => $("[data-rd-title]", host)?.focus(), 0);
	};
	r.composing = () => r.compose && !!(r.draft.title.trim() || r.draft.body.trim() || r.pending.length);

	/** Saves fields: on an item at once (the server's answer is shown), on a new item into its draft. */
	r.set = async (patch) => {
		if (r.compose) {
			if (patch.owner !== undefined) r.ownerPicked = true;
			Object.assign(r.draft, patch);
			if (patch.kind && !r.ownerPicked) r.draft.owner = setting(`owner.${patch.kind}`) ?? r.draft.owner;
			r.render();
			return r.draft;
		}
		const id = r.item?.id;
		if (!id) return;
		try {
			const item = await act.update(id, { ...patch, version: r.item.version });
			// Moved on to another item meanwhile: it stays there (take would show this one again).
			if (r.item?.id !== id) return item;
			r.err = "";
			r.take(item);
			return item;
		} catch (e) { if (r.item?.id === id) r.error(e.message); }
	};
	// An answer or the like: sent at once; the reader shows the item as it is after.
	// One at a time: while one is on its way, the action area is disabled and further clicks and keys do nothing (a
	// second answer would replace the first, a second ack write it twice). `shows`: what the action area says at once
	// (your answer), before the server has answered. Gives false when another was still on its way.
	async function settle(call, said, shows = "", { undo = false } = {}) {
		const id = r.item?.id;
		if (!id || r.busy) return false;
		r.busy = { id, shows };
		host.classList.add("rd-busy");
		r.render();
		try {
			const item = await call(id);
			r.resume.delete(id);
			r.err = "";
			if (r.item?.id === id) { r.mode = ""; r.later = false; r.item = item; r.full = item; }
			if (said) undo && item?.kind === "decision" && item.answer ? toastAnswered(id, said) : toast(said);
		} catch (e) {
			r.err = e.message;
			if (/^Answer saved[.]/.test(e.message)) {
				const ref = e.message.match(/wb-[a-z0-9]{4}\b/)?.[0];
				await inboxLoad();
				toast(e.message);
				if (ref) await openItemById(ref).catch(() => {});
			}
		}
		finally {
			r.busy = null;
			host.classList.remove("rd-busy");
			r.render();
		}
		return true;
	}
	const picksWord = (a) => Array.isArray(a) ? (a.length ? a.join("; ") : "none of them") : a;
	const sentWord = (i) => (sending(i) ? ". The agent is on it" : "");
	r.answer = (answer, { shortcut = false } = {}) => { const i = r.item; const send = sending(i); return settle((id) => act.answer(id, answer, { send, shortcut }), `Answered${sentWord(i)}`, picksWord(answer), { undo: true }); };
	r.reopen = () => settle((id) => act.reopen(id), "Answer withdrawn. Choose a new answer.");
	r.ack = () => { const said = r.item.kind === "review" ? "No objections" : "Got it"; return settle((id) => act.ack(id), said, said); };
	r.object = (text) => { const i = r.item; const send = sending(i); return settle((id) => act.object(id, text, { send }), `Sent back to the agent${sentWord(i)}`, `Objection: ${text}`); };
	r.done = () => settle((id) => act.done(id), "Done");
	r.drop = () => settle((id) => act.drop(id), "Dropped");
	r.defer = (until) => settle((id) => act.defer(id, until), "Snoozed");
	r.giveBack = (text) => settle((id) => act.giveBack(id, text), "Given back to the agent");
	r.note = (text) => settle((id) => act.note(id, text));
	// continueAgent says how it went: sent while it runs, queued for when it ends, or carried on.
	r.tellAgent = (text) => { const i = r.item; const target = r.toAgent.get(i.id); return settle(async () => {
		const item = await continueAgent(i, text, target);
		r.toAgent.delete(i.id);
		return item;
	}); };

	async function create() {
		const d = r.draft;
		if (!d.title.trim()) { r.error("Add a title first."); return $("[data-rd-title]", host)?.focus(); }
		try {
			const { goal_id, ...rest } = d;
			const body = { ...rest, priority: Number(d.priority), options: d.kind === "decision" ? optionsOf(d) : [], ...(goal_id ? { goal_id: Number(goal_id) } : {}) };
			const { id } = await api("/api/items", { method: "POST", body: JSON.stringify(body) });
			touched(id);
			for (const p of r.pending) {
				try { await uploadImage(id, p.file, p.caption); } catch (e) { toast(`Couldn’t attach the image. ${e.message}`); }
			}
			r.pending = [];
			r.compose = false;
			await Promise.all([loadItems(), loadProjects()]);
			refreshReport();
			const made = state.items.find((x) => x.id === id);
			toast(made ? `Added wb-${made.ref}` : "Added");
			opts.created ? opts.created(id) : opts.close?.();
		} catch (e) { r.error(e.message); }
	}

	/* Pictures: the button, a paste or a drop. A new item holds them until it's created. */
	async function addImages(files) {
		files = [...files].filter((f) => RD_IMAGE_TYPES.includes(f.type));
		if (!files.length) return r.error("Choose a PNG, JPEG, WebP or GIF image.");
		r.err = "";
		if (r.compose) {
			r.pending.push(...files.map((file) => ({ file, url: URL.createObjectURL(file), caption: "" })));
			return r.render();
		}
		const id = r.item?.id;
		if (!id) return;
		const batch = files.map((file) => ({ file, url: URL.createObjectURL(file), caption: "", busy: true }));
		r.pending.push(...batch);
		r.render();
		toast(files.length > 1 ? `Adding ${files.length} pictures…` : "Adding the picture…");
		let last;
		for (const p of batch) {
			try {
				last = await uploadImage(id, p.file);
				const m = last.images.at(-1);
				if (p.caption.trim() && m) last = await api(`/api/images/${m.id}`, { method: "PATCH", body: JSON.stringify({ caption: p.caption }) });
			} catch (e) { r.err = e.message; }
		}
		batch.forEach((p) => URL.revokeObjectURL(p.url));
		if (r.item?.id !== id) return;
		r.pending = r.pending.filter((p) => !batch.includes(p));
		if (last) { r.picture = last.images.at(-1)?.id; r.manage = false; r.take(last); loadItems(); } else r.render();
	}

	/* The title and the brief, edited in place. */
	function saveTitle(t) {
		const v = t.value.replace(/\s*[\r\n]+\s*/g, " ").trim();
		if (r.compose) { r.draft.title = v; return; }
		if (!r.item?.id || !v || v === r.item.title || v === r.titleSent) { if (!v) t.value = r.item?.title ?? ""; return; }
		r.titleSent = v;
		r.set({ title: v }).finally(() => { r.titleSent = ""; });
	}
	function editBrief(on) {
		if (r.compose || !r.item?.id || r.item.body === undefined) return;
		r.briefEdit = on;
		r.render();
		if (on) { const t = $("[data-rd-brief]", host); t.focus(); t.setSelectionRange(t.value.length, t.value.length); }
	}
	function saveBrief(t) {
		if (r.compose) { r.draft.body = t.value; return; }
		if (!r.briefEdit) return;
		r.briefEdit = false;
		if (r.item?.id && t.value !== (r.item.body ?? "")) r.set({ body: t.value });
		else r.render();
	}
	// The reply box: Enter sends it as what the box says; Shift+Enter is a new line.
	function sendReply() {
		const t = $("[data-rd-reply]", host);
		const i = r.item;
		if (!t || !i?.id) return;
		const text = t.value.trim();
		const mode = r.mode || defaultMode(i);
		if (!text && mode !== "giveback") return t.focus();
		// The box empties only while it's still this item's: moved on meanwhile, the next one's words stay.
		const done = () => { r.drafts.delete(i.id); const n = r.item?.id === i.id && $("[data-rd-reply]", host); if (n) n.value = ""; };
		const call = mode === "answer" ? r.answer(text) : mode === "object" ? r.object(text) : mode === "giveback" ? r.giveBack(text) : toAgentIt(i) ? r.tellAgent(text) : r.note(text);
		return call.then((went) => { if (went !== false && !r.err) done(); });
	}
	function replyIn(mode) {
		r.mode = mode;
		r.render();
		const t = $("[data-rd-reply]", host);
		t?.focus();
		t?.scrollIntoView({ block: "nearest", behavior: "smooth" });
	}
	function quiet(what) {
		const i = r.item;
		if (!i?.id || !OPEN.includes(i.status)) return;
		if (what === "done" && !(askOpen(i) && i.kind === "decision")) return r.done();
		if (what === "drop") return r.drop();
		if (what === "later" && i.owner === "kostas") { r.later = true; return r.render(); }
		if (what === "giveback" && i.owner === "kostas" && !askExplicit(i)) return replyIn("giveback");
	}
	function choose(n) {
		const i = r.item;
		if (!i?.id || i.kind !== "decision" || !askOpen(i)) return;
		const o = optionsOf(i)[n];
		if (o === undefined) return;
		if (askMany(i)) { askTick(i, o, !askTicked(i).has(o)); return r.render(); }
		return r.answer(o);
	}

	/* Clicks, changes and keys, for the whole reader. */
	host.addEventListener("click", (e) => {
		const t = e.target;
		const q = (sel) => t.closest(sel);
		if (q("[data-rd-close]")) return opts.close?.();
		const nav = q("[data-rd-nav]");
		if (nav) return opts.nav?.(Number(nav.dataset.rdNav));
		if (q("[data-rd-props]")) { r.propsOpen = !r.propsOpen; return r.render(); }
		if (q("[data-rd-more]")) {
			const first = rdMoreEdit(r.item, r)[0];
			r.propsAll = true;
			r.render();
			return $(`[data-slot="props"] [data-field="${first === "choices" ? "options" : first}"]`, host)?.focus();
		}
		const choice = q("[data-rd-choice]");
		if (choice) { choice.classList.add("picked"); return choose(Number(choice.dataset.rdChoice)); }
		if (q("[data-rd-send-picks]")) return r.answer([...askTicked(r.item)]);
		if (q("[data-rd-own]")) return replyIn("answer");
		if (q("[data-rd-reopen]")) return r.reopen();
		if (q("[data-rd-ack]")) return r.ack();
		if (q("[data-rd-object]")) return replyIn("object");
		const a = q("[data-rd-act]");
		if (a) return quiet(a.dataset.rdAct);
		const later = q("[data-rd-later]");
		if (later) return r.defer(later.dataset.rdLater);
		if (q("[data-rd-later-off]")) { r.later = false; return r.render(); }
		const mode = q("[data-rd-mode]");
		if (mode) return replyIn(mode.dataset.rdMode);
		if (q("[data-rd-reply-send]")) return sendReply();
		if (q("[data-rd-manage]")) { r.manage = !r.manage; return r.render(); }
		const enlarge = q("[data-rd-enlarge]");
		if (enlarge && (!enlarge.href || !(e.ctrlKey || e.metaKey || e.shiftKey || e.altKey))) {
			e.preventDefault();
			return viewImages(r.item.images.map((m) => ({ src: `/api/images/${m.id}`, caption: m.caption })), Number(enlarge.dataset.rdEnlarge));
		}
		const step = q("[data-rd-step]");
		if (step || q("[data-rd-compare]")) {
			const pics = r.item.images;
			const at = Math.max(0, pics.findIndex((m) => m.id === r.picture));
			if (step) r.picture = pics[(at + Number(step.dataset.rdStep) + pics.length) % pics.length].id;
			else r.compare = !r.compare;
			r.render();
			return $(step ? `[data-rd-step="${step.dataset.rdStep}"]` : "[data-rd-compare]", host)?.focus({ preventScroll: true });
		}
		const mark = q("[data-rd-pin]");
		if (mark) {
			const m = r.item.images.find((x) => x.id === Number(mark.dataset.rdPin));
			if (m) rdMark(r, m, mark.dataset.x, mark.dataset.y);
			return;
		}
		if (q("[data-rd-edit-brief]")) return editBrief(true);
		if (q("[data-rd-add-image]")) return fileInput.click();
		if (q("[data-rd-earlier]")) { r.allNotes = true; return r.render(); }
		if (q("[data-rd-create]")) return create();
		if (q("[data-rd-cancel]")) return opts.close?.();
		const un = q("[data-rd-unpend]");
		if (un) { const [p] = r.pending.splice(Number(un.dataset.rdUnpend), 1); URL.revokeObjectURL(p.url); return r.render(); }
		const rm = q("[data-rd-unimage]");
		if (rm) confirmIn(rm, { text: "Remove this picture?", yes: "Remove", danger: true }).then((yes) => yes && api(`/api/images/${rm.dataset.rdUnimage}`, { method: "DELETE" }).then((it) => { if (r.item?.id === it.id) r.take(it); loadItems(); })).catch((err) => r.error(err.message));
	});
	host.addEventListener("change", (e) => {
		const t = e.target;
		if (t.matches("[data-rd-picture]")) {
			r.picture = Number(t.value);
			t.blur();
			r.render();
			return $("[data-rd-picture]", host)?.focus({ preventScroll: true });
		}
		if (t.matches("[data-rd-tick]")) { askTick(r.item, t.value, t.checked); return r.render(); }
		if (t.matches("[data-rd-to-agent]")) {
			const id = r.item?.id;
			if (t.checked && canContinueIt(r.item)) r.toAgent.set(id, runOf(r.item).id); else r.toAgent.delete(id);
			return r.render();
		}
		if (t.matches("[data-rd-resume]")) {
			const id = r.item?.id;
			if (t.checked) r.resume.add(id); else r.resume.delete(id);
			return r.render();
		}
		if (t.matches("[data-rd-later-date]") && t.value) return r.defer(t.value);
		if (t.matches("[data-cap]")) return api(`/api/images/${t.dataset.cap}`, { method: "PATCH", body: JSON.stringify({ caption: t.value }) }).then((it) => { if (r.item?.id === it.id) r.take(it); }).catch((err) => r.error(err.message));
		const field = t.dataset.field;
		if (!field || !t.closest('[data-slot="props"]') || t.closest(".rd-sec")?._sec?.wire) return;
		const v = field === "priority" ? Number(t.value) : field === "options" ? t.value.split("\n").map((o) => o.trim()).filter(Boolean) : t.value;
		r.set({ [field]: field === "options" && r.compose ? JSON.stringify(v) : v });
	});
	host.addEventListener("input", (e) => {
		const t = e.target;
		if (t.matches("[data-pending]")) r.pending[Number(t.dataset.pending)].caption = t.value;
		if (r.compose && t.matches("[data-rd-title]")) r.draft.title = t.value.replace(/\s*[\r\n]+\s*/g, " ");
		if (r.compose && t.matches("[data-rd-brief]")) r.draft.body = t.value;
	});
	host.addEventListener("focusout", (e) => {
		const t = e.target;
		if (t.matches("[data-rd-title]")) saveTitle(t);
		else if (t.matches("[data-rd-brief]") && !r.compose) {
			// Clicking Add image while editing keeps the editor open.
			if (e.relatedTarget?.matches?.("[data-rd-add-image]")) return;
			saveBrief(t);
		}
	});
	host.addEventListener("keydown", (e) => {
		const t = e.target, k = e.key, mod = e.ctrlKey || e.metaKey;
		if (k === "Escape") {
			e.preventDefault();
			e.stopPropagation();
			if (t.matches?.("[data-rd-brief]") && !r.compose) { r.briefEdit = false; return r.render(); }
			if (t.matches?.("[data-rd-title]") && !r.compose) { t.value = r.item?.title ?? ""; return t.blur(); }
			if (t.matches?.("[data-rd-reply]") && (t.value.trim() || r.mode)) { if (r.mode === "giveback") { r.mode = ""; r.render(); } return scroller.focus(); }
			if (r.later) { r.later = false; return r.render(); }
			if (rdTyping(t) && !r.compose) return scroller.focus();
			return opts.close?.();
		}
		if (r.compose && mod && k === "Enter") { e.preventDefault(); if (t.matches?.("[data-rd-title]")) r.draft.title = t.value.trim(); if (t.matches?.("[data-rd-brief]")) r.draft.body = t.value; return create(); }
		if (t.matches?.("[data-rd-title]") && k === "Enter" && !e.isComposing) { e.preventDefault(); if (!r.compose) { saveTitle(t); scroller.focus(); } else $("[data-rd-brief]", host)?.focus(); return; }
		if (t.matches?.("[data-rd-brief]") && mod && k === "Enter") { e.preventDefault(); return saveBrief(t); }
		if (t.matches?.("[data-rd-reply]") && k === "Enter" && !e.shiftKey && !e.isComposing) { e.preventDefault(); return sendReply(); }
		if (t.matches?.("input.cap") && k === "Enter") { e.preventDefault(); return t.blur(); }
		if (t.matches?.("input[data-field]") && k === "Enter") { e.preventDefault(); return t.blur(); }
		if (rdTyping(t) || mod || e.altKey || r.compose) return;
		// A held key repeats: only J and K may; and nothing else while an answer is on its way.
		if ((e.repeat || r.busy) && !/^[jk]$/i.test(k)) { e.preventDefault(); return; }
		const low = k.length === 1 ? k.toLowerCase() : k;
		const key = (fn) => { e.preventDefault(); fn(); };
		if (r.later) {
			if (low === "d" || k === "Enter") return key(() => r.defer("tomorrow"));
			if (k === "3") return key(() => r.defer("in 3 days"));
			if (low === "w") return key(() => r.defer("next week"));
			return;
		}
		if (low === "j") return key(() => opts.nav?.(1));
		if (low === "k") return key(() => opts.nav?.(-1));
		if (low === "e") return key(() => editBrief(true));
		if (/^[1-9]$/.test(k)) return key(() => choose(Number(k) - 1));
		const i = r.item;
		if (!i?.id) return;
		if (low === "r") return key(() => replyIn(r.mode));
		if (low === "o" && askOpen(i) && ASK_KINDS.includes(i.kind)) return key(() => replyIn(i.kind === "decision" ? "answer" : "object"));
		if (low === "a" && askOpen(i) && (i.kind === "review" || i.kind === "notice")) return key(() => r.ack());
		if (low === "m") return key(() => quiet("done"));
		if (low === "x") return key(() => quiet("drop"));
		if (low === "d") return key(() => quiet("later"));
		if (low === "g") return key(() => quiet("giveback"));
	});
	fileInput.addEventListener("change", () => { if (fileInput.files.length) addImages(fileInput.files); fileInput.value = ""; });
	host.addEventListener("paste", (e) => {
		const files = [...(e.clipboardData?.files || [])].filter((f) => RD_IMAGE_TYPES.includes(f.type));
		if (!files.length) return;
		e.preventDefault();
		addImages(files);
	});
	const dragsFiles = (e) => [...(e.dataTransfer?.types || [])].includes("Files");
	host.addEventListener("dragover", (e) => { if (dragsFiles(e)) { e.preventDefault(); host.classList.add("rd-dropping"); } });
	host.addEventListener("dragleave", (e) => { if (!host.contains(e.relatedTarget)) host.classList.remove("rd-dropping"); });
	host.addEventListener("drop", (e) => {
		host.classList.remove("rd-dropping");
		if (!dragsFiles(e)) return;
		e.preventDefault();
		addImages(e.dataTransfer.files);
	});
	r.focus = () => scroller.focus({ preventScroll: true });
	/**
	 * What the reader is collecting just now, for a list beside it that must not answer over it: "later" (the Later
	 * choices are showing), "reply" (Give back is open, or the reply box holds words), or "".
	 */
	r.collecting = () => {
		if (r.compose || !r.item?.id) return "";
		if (r.later) return "later";
		const t = $("[data-rd-reply]", host);
		return r.mode === "giveback" || t?.value.trim() ? "reply" : "";
	};
	/** Puts the cursor in the reply box (from a key pressed in the list). */
	r.focusReply = () => { const t = $("[data-rd-reply]", host); if (t) t.focus(); else scroller.focus({ preventScroll: true }); };
	/** The run box's "Tell the agent…": the reply box, with "send to the agent" ticked. */
	r.tellAgentBox = () => { const i = r.item; if (!i?.id || !canContinueIt(i)) return; r.toAgent.set(i.id, runOf(i).id); replyIn("note"); };
	return r;
}
const rdLocalDate = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;

/* ---------- The sheet: the reader over the board ---------- */

// A sheet from the right on a computer, full screen on a phone. Its address is #item/wb-xxxx, so a link or a reload
// opens it; closing it goes back to where you were. J and K go through the list it was opened from.
const sheetDlg = document.createElement("dialog");
sheetDlg.id = "reader";
sheetDlg.className = "rd-sheet";
sheetDlg.setAttribute("aria-label", "Item");
document.body.append(sheetDlg);
// Where the address was before the sheet opened, and whether opening it added a step to the history.
let sheetUnder = "", sheetPushed = false, routeSkip = null;
// The order it was opened from, for J and K (openItemById's `list`).
let sheetList = null;
const sheet = createReader(sheetDlg, {
	close: () => closeSheet(),
	nav: (dir) => sheetNav(dir),
});
const sheetBase = () => location.pathname + location.search;
const readerOpen = () => sheetDlg.open;

function sheetShow(item, fromRoute = false) {
	const was = sheetDlg.open;
	if (!was) {
		sheetUnder = fromRoute ? "" : location.hash;
		sheetPushed = false;
		sheetDlg.showModal();
	}
	const h = item.ref ? `#item/wb-${item.ref}` : "";
	if (h && !fromRoute && location.hash !== h) {
		if (was) history.replaceState(null, "", sheetBase() + h);
		else { history.pushState(null, "", sheetBase() + h); sheetPushed = true; }
	}
	sheet.show(item);
	if (!was) sheet.focus();
}
/**
 * Opens an item at once from what the board already has (state.items), then fills in what the list leaves out: the
 * history, the pictures, what it waits on, and a closed item's details. One the board doesn't list (another
 * project's, tidied away) waits for the server. `key` is an id or a ref (wb-k3f9, k3f9).
 * `list`: the order it was opened from, for J and K (the board's cards, the queue, Today's lines, search results):
 * an array of ids or refs, or a function that gives one when asked. Without it, J and K do nothing.
 * `route`: opened by the address (#item/wb-k3f9), which stays as it is.
 */
async function openItemById(key, { list = null, route = false } = {}) {
	const k = String(key).replace(/^wb-/i, "").toLowerCase();
	const known = state.items.find((i) => String(i.id) === k || i.ref === k);
	const item = known ? { ...known, loading: true } : await api(`/api/items/${encodeURIComponent(k)}`);
	sheetList = list;
	sheetDlg.classList.toggle("rd-nolist", !list);
	sheetShow(item, route);
}
function openNewItem() {
	if (!sheetDlg.open) { sheetUnder = location.hash; sheetPushed = false; sheetDlg.showModal(); }
	sheet.composeNew({
		kind: "task", owner: setting("owner.task") ?? "agent", priority: 2,
		project: state.project || state.report?.project || state.projects[0]?.slug || "",
	});
}
async function closeSheet({ nav = true } = {}) {
	if (!sheetDlg.open) return;
	// Asks only while a new item is being written; otherwise it closes at once, before this returns.
	if (sheet.composing() && !(await confirmIn("Discard this draft?", { yes: "Discard", no: "Keep writing" }))) return;
	if (!sheetDlg.open) return;
	document.activeElement?.blur?.();
	sheet.leave();
	sheetDlg.close();
	if (nav && /^#item\//.test(location.hash)) {
		if (sheetPushed) { routeSkip = sheetUnder; history.back(); }
		else { history.replaceState(null, "", sheetBase() + sheetUnder); route(); }
	}
	sheetPushed = false;
	hookRun(hooks.readerClosed);
}
// The heading leads, then the prompt and the numbered shortcuts follow. The choice targets stay still.
function rdStepIn(host, dir) {
	if (!motionAllowed()) return;
	for (const [part, distance, delay] of [["ctx", 10, 0], ["title", 18, 12], ["focus", 14, 35]]) {
		const el = $(`[data-part="${part}"]`, host);
		if (!el?.firstElementChild) continue;
		playMotion(el, [
			{ transform: `translateY(${dir * distance}px)`, opacity: .2 },
			{ transform: "none", opacity: 1 },
		], 195, delay);
	}
	cascade(host, ".rd-choice .rd-k", -12, 0, 35);
}
// J and K: the next or previous item in the order the reader was opened from; nothing when it wasn't from a list.
function sheetNav(dir) {
	if (!sheetList) return;
	const keys = [...new Set((typeof sheetList === "function" ? sheetList() : sheetList).map((k) => String(k).replace(/^wb-/i, "").toLowerCase()))];
	const at = keys.findIndex((k) => k === String(sheet.item?.id) || k === sheet.item?.ref);
	const next = at < 0 ? (dir > 0 ? keys[0] : undefined) : keys[at + dir];
	if (next !== undefined) openItemById(next, { list: sheetList }).then(() => rdStepIn(sheetDlg, dir)).catch((e) => toast(e.message));
}
/** route() asks this first (router.js): #item/wb-xxxx opens the reader over the view that's showing. */
function readerRoute() {
	const h = location.hash;
	if (routeSkip !== null) { const skip = routeSkip === h; routeSkip = null; if (skip) return true; }
	const m = h.match(/^#item\/(?:wb-)?([a-z0-9]+)$/i);
	if (m) {
		if (!sheetDlg.open || sheet.item?.ref !== m[1].toLowerCase()) openItemById(m[1], { route: true }).catch(() => { toast(`wb-${m[1]} isn't on the board.`); if (sheetDlg.open) closeSheet(); else history.replaceState(null, "", sheetBase()); });
		return true;
	}
	if (sheetDlg.open) {
		// Back (or a link inside it) while it's open: it closes, and the view under it stays as it was.
		const under = sheetUnder;
		closeSheet({ nav: false });
		if (h === under) return true;
	}
	return false;
}
/** Shows the reader's item again if it's `id` (after a change made elsewhere on the page). */
function readerRefresh(id) { if (sheetDlg.open && (id === undefined || sheet.item?.id === Number(id))) sheet.reload(); }
/** Draws the reader again from what the page knows (ui/dispatch.js, once it learns more of the item's runs). */
function readerRedraw(id) { if (sheetDlg.open && sheet.item?.id === Number(id)) sheet.render(); }
/** The run box's "Tell the agent…" (ui/dispatch.js): the reply box, set to send to the agent. */
function readerTellAgent(id) { if (sheetDlg.open && sheet.item?.id === Number(id)) sheet.tellAgentBox(); }

sheetDlg.addEventListener("cancel", (e) => { e.preventDefault(); closeSheet(); });
// A click on the dimmed board beside the sheet closes it; press and release must both land there, so a text
// selection dragged out of the sheet doesn't.
const outsideSheet = (e) => {
	const b = sheetDlg.getBoundingClientRect();
	return e.target === sheetDlg && (e.clientX < b.left || e.clientX > b.right || e.clientY < b.top || e.clientY > b.bottom);
};
let sheetPressedOut = false;
sheetDlg.addEventListener("pointerdown", (e) => { sheetPressedOut = outsideSheet(e); });
sheetDlg.addEventListener("click", (e) => { if (sheetPressedOut && outsideSheet(e)) closeSheet(); sheetPressedOut = false; });
// The board's poll goes on while it's open: the item is asked for again (a 304 when nothing changed) and drawn
// again where it changed, never in the box you're typing in.
hooks.refresh.push(() => { if (sheetDlg.open && !sheet.compose) sheet.reload(); });
$("#new").onclick = openNewItem;
