async function start() {
	if (solo) {
		document.body.classList.add("solo");
		$("#r-back").hidden = true;
		$("#r-home").hidden = false;
	}
	// The project the address names (#project/<slug>; none where the board opens), so the first load is for it.
	const named = location.hash.match(/^#project\/([^/]+)$/);
	if (named) state.project = decodeURIComponent(named[1]);
	else if (!location.hash || /^#item\//.test(location.hash)) state.project = "";
	await Promise.all([loadProjects(), loadSettings()]);
	await Promise.all([loadItems(), loadLinks(), loadReports(), loadSources(), loadTrackers()]);
	route();
	renderNotify();
	loadRepos();
	notifyCheck().catch(() => {});
	updLoad().catch(() => {});
	maybeWelcome();
	hookRun(hooks.start);
}
start();
// Agents write through the `wb` CLI, so the page polls; it pauses while a form dialog is open (not the reader, which
// takes what changed: ui/reader.js). With live updates on (live.js) the board says when something changed, so this
// look is the fallback: every 10 s while the socket is down, once a minute while it's up. It keeps its own time: live
// refreshes don't load everything it does (the repositories, the data sources, the setup guide, a Settings tab), and
// while agents work they come every few seconds, so counting them would put this look off for as long as they work.
let pollAt = Date.now();
setInterval(() => {
	if (document.visibilityState !== "visible" || linkDlg.open || projDlg.open) return;
	if (typeof liveUp === "function" && liveUp() && Date.now() - pollAt < 60e3) return;
	pollAt = Date.now();
	if (typeof live === "object") live.lastFull = Date.now();
	loadSettings();
	if (!$("#settings-view").hidden && !(currentTab().local && !OWNER) && !(currentTab().computer && CLOUD)) currentTab().poll?.();
	loadProjects();
	loadItems();
	loadLinks();
	loadRepos();
	loadReports();
	loadSources();
	loadTrackers();
	refreshReport();
	// The setup guide's checks, while something shows them (the guide polls faster by itself on the steps that wait).
	if (setupCardShown()) setupLoad();
	hookRun(hooks.refresh);
}, 10000);
