# Using the board

What's on the board and how to work it. Settings are in [settings.md](settings.md), agents in [agents.md](agents.md).

## Getting started

- **Setup guide:** a new board opens it by itself (`#welcome`): your name, your first projects, Claude Code's MCP server (with a check that an agent reached the board), the prompt that sets each project up for agents, notifications and start on login. Every step can be skipped. Until each is done or skipped, "Finish setting up" sits at the top of the Inbox. Settings → About brings the guide back.
- **Projects:** add one in Settings → Projects, or `wb project <slug> <path> "Name"`. Items added from inside that path belong to it. The board shows each project's git state: uncommitted files, unpushed commits, unmerged branches, worktrees.
- **A project on another computer:** each computer has its own folder for a project ([Project folders per computer](#project-folders-per-computer)).
- **Logos** are found in the repo (`icon`, `logo`, `app-icon` or `favicon` files), else the initials. If the one found is wrong: `wb project <slug> --icon path/in/repo.svg` (`--icon ""` looks again).

## The frame

- Use **Inbox** for decisions and checks, **Agents** for assignments and delivery, and **Projects** to set goals and priorities. Project counts show how many requests need you. The sidebar folds to icons on smaller windows. **Settings** stays at the bottom. **More** groups Jobs, Usage, Analytics, Vault and desktop notifications. Its badge counts running jobs even when the group is closed.
- **Organizations** (Settings → Organizations, `wb org`): with any, the nav's projects are in groups, one per organization in their order, then **Personal**. A group's name folds it away (kept per browser); folded, it shows how many asks wait on you in it. The switch above the projects (**All**, each organization, **Personal**; kept per browser) narrows the board to one group: the nav, its counts, the Inbox, Agents, Jobs and the Pages sheet show only that group's projects (a job of no project shows under All only), and the tab's title takes the organization's name. A project opened from a link or a search shows whatever the switch says. On a phone the switch is at the top of the Projects sheet. With every project in one group there's nothing to switch, so it isn't there.
- **The top bar:** the place you're in, search and **New**. Search (Ctrl K or `/`) finds items with their notes, goals, reports and links: on a project's page in that project, elsewhere in every project.
- **It opens with what it showed last,** at once, and then asks what changed ([Settings → About → Opening](settings.md#about) says what's kept, and forgets it). While the board can't be reached, a line at the bottom says as of when it's shown ("Can't reach the board. Showing it as of 14:05."), and it catches up by itself. Answers and changes need the board.
- The phone bar has **Inbox**, **Agents**, **Projects** and **More**. Open **More → Pages** for reports across projects, or **Projects** to open one project. Settings and optional tools are in **More**. Some tools are available only on the owner's computer.
- Turn on desktop notifications from **More**. Choose what to receive in **Settings → Notifications**.

## Inbox

`#inbox`, where the board opens (the T key from anywhere): what waits on you across every project, as a list beside the item you're reading. The old addresses `#board` and `#today` open it too.

- Open **Catch up** at the bottom of the list for project updates and recently finished work.
- **N ready to start:** one quiet line that unfolds to the first item of each project's Next up that an agent could start, as many as the limits leave room for. **Start these N** starts them one after another, each with its own model, effort and mode, and says how many started and why the rest didn't. Only where the board starts agents from (as Run); a project on autopilot is left out.
- Choose **All projects** or a project in the dropdown (`#inbox/<slug>`).
- **All** opens first and shows every action. Use **Decide**, **Do** or **Review** to narrow the list.
  - **Decide** lists decisions.
  - **Do** lists checks, setup and other tasks for you, by where you do them: **On your phone**, **At the computer**, **With someone else**. A brief says it in its first lines (`**Where:** phone`, `**Takes:** 10 minutes`); without that, its words decide. Each group folds. What has waited over a month (not priority 1, and nobody waits on it) is one folded group at the end, and **Go through them** takes you through just those in focus mode: do it, put it off, give it back or drop it.
  - **Review** shows work that needs your judgment. Informational notices appear in Catch up.
- The biggest blocker comes first. The list sorts by the number of tasks unblocked, priority, near deadlines, the active goal and age. Deferred items return on their chosen day.
- **A row:** the kind's glyph, the title, and one line: project · what the agent recommends · when it goes ahead · unblocks N. The row names the action and shows the age and picture count on the right. **new** marks what was filed since your last visit (an hour away starts a new one). Rows have no buttons: you answer in the item.
- **The reader beside it:** wider than 1100 px the selected item shows beside the list; narrower, a row opens it as a sheet. Whatever you do there, the selection moves on to the next item.
- **J/K** or ↓/↑ move through the Inbox. Press 1–9 to choose an option. Enter accepts a routine recommendation, No objections or Got it when you are outside a text box. D defers, G gives back, X drops, E edits, R opens the reader, O opens the reply box and M marks work done. Press `/` to search.
- **Focus mode** (F or Q; `#queue`): the list goes and one item fills the width, with "12 cleared · 30 to go" and a thin bar. F again, or **Show the list**, brings the list back.
- **Accept N recommendations** appears when at least two routine decisions in view have recommendations. You can check the list before accepting. Questions requiring explicit answers stay out of this list.
- **On a phone**, tap a row to read it. Swipe left to return to it tomorrow. Swipe right accepts a routine recommendation, No objections or Got it. To answer a decision requiring explicit approval, open it and choose an option or type a reply.

### Catch up

**Project updates** (`#catchup/updates`) groups open notices by project. Open any update to read its history, see screenshots, acknowledge it or ask for changes. Closed updates stay searchable.

**Finished work** (`#catchup`) shows what agents completed since you last looked, one piece at a time, pictures first.

- It opens on a wall of the pictures. Then each piece of work with pictures fills the page: the screenshot large, what was done in a sentence, and whether its branch still waits to be merged. What has no picture is one list per project. The end says what waits on you.
- **Next** (→, Enter, Space, or a swipe left) goes on, ← or a swipe right back; ↑ ↓ go through a piece's pictures, Z enlarges.
- **Ask for changes** (O) puts your words on the item and the item back on the agents' to-do. **Open** (R) shows the whole item.
- Reaching the end, or **Mark all as seen**, counts as caught up on every device you use. Leaving halfway doesn't: it opens where you left it. The first time it shows the last day, and never more than two weeks.

## Agents

Open `#agents` for the board or `#agents/<project>` for one project. Pick a project from the menu. The view refreshes every five seconds while open. If a refresh fails, the last successful view stays on screen with its age and a retry button.

- **Activity** separates runs the board started, recent external activity and quiet assignments. Each card shows the latest evidence, provider and computer when available. Stop requests remain visible while the computer confirms the outcome.
- **Needs attention** links directly to the decision or check blocking work. It also shows dependencies, withdrawn answers and reasons a run needs recovery. Open a task to review the last update or retry an eligible run.
- **Delivery** groups finished work by project and branch. Open a branch to inspect changes and checks. Mark unfinished items complete only after checking the work. **Merge it** starts a merge run under the project's rules. **Land N clean** asks you to confirm a batch of conflict-free branches. Missing branches without [delivery evidence](agents.md#the-landing-desk) stay separate.
- **Finished** lists outcomes, checks, outstanding risks, pictures and merge status. It covers the period since the previous visit, starting with the last day. Pictures open in a viewer and the row opens the task.

These sections stack on phones. Use the expansion controls to see more entries and J or K to move between tasks in the reader. **More → Jobs** shows computer jobs and GitHub runs. When a job names its task, each links to the other. See [Jobs](agents.md#jobs).

## Projects

`#project/<slug>`: where you plan a project's work: write the next piece, put it in order, start agents on it.

- The header links to the project's pending requests and **Agent activity**. It shows the repository, active goal, target date, [Autopilot](agents.md#autopilot) and [trackers](trackers.md) when configured.
- **Tabs:** Work · Pages · Rulings · Done, with their counts. The page opens on the tab you used last.
- **Work:**
  - **The composer:** "Write what needs doing…". Enter files it as an agent's task in this project (the first line is the title, Shift+Enter starts the details). Ctrl+Enter files it and starts an agent on it, when the board starts agents (Settings → Agents); when it can't, it only files it and the line under the box says why. Task, Bug or Idea picks the kind; **More…** opens the full form (details, pictures, who acts, priority). On a phone, **File it**.
  - **In progress** shows whether a run is active, an agent checked in recently, the assignment went quiet or work needs review.
  - **Next up:** the open agent to-dos, in your order. Drag one by its handle, or Alt+↑/↓ on a row; it's saved at once. Agents pick work in that order. **Run** starts an agent on it, when the board can.
  - **Waiting:** agents' items that wait, with why (their newest note), what they wait on, and for how long.
  - **Ideas**, folded, each with **Make it a task**.
  - Your own asks aren't listed here: they're in the Inbox, and one line says how many.
- **Pages:** the project's reports in their groups, day pages under "Days" and older ones under "Archived days" ([reports.md](reports.md)), then its links and data sources.
- **Rulings:** this project's rulings ([Rulings](#rulings)).
- **Done:** what agents finished here, newest first, each with what was done and its pictures, as in Finished on Agents; "Show more" goes further back.

### Project folders per computer

A project has one folder on the board: the one Settings → Projects and `wb projects` show, the same for everyone. Another computer may keep the project somewhere else (a laptop whose home is `/home/me-laptop` rather than `/home/me`, a folder in another letter case). Each computer uses its own folder for everything that touches files there: starting agents, git state, commits and pull requests, the landing desk, GitHub runs, trackers, logos, Usage, jobs, and working out which project a folder belongs to for `wb` and `wb mcp`.

A computer finds its folder by itself, in this order:

1. the folder set by hand for that computer (below);
2. the board's folder, when the computer has it;
3. the same path under its own home: `/home/me/Projects/app` is `~/Projects/app` there, letter case aside when only one folder matches (`ByzantineDocs` for `byzantinedocs`);
4. a git repository under `~/Projects` (three folders deep) whose `origin` is the project's. The board learns a project's origin from a computer that has its folder.

To set one by hand, on the computer: `wb project folder <slug> <path>` (a path relative to where you run it is made whole); `wb project folder <slug> --clear` lets it find its own again. `wb project folder` lists where each project is on this computer, and `wb project folder <slug>` adds the other computers'. In Settings → Projects, a project's pencil has a field per computer ("On this computer" on a board on a computer; on the cloud board, one per computer that syncs: [cloud.md](cloud.md#the-computer-helper)), with what it found in grey.

The board keeps its own folders in what it records (a run's folder, a worktree, the folder `wb` runs in): each computer turns them into its own where it uses them, and back where it tells the board one.

**Order of agent work:** from a terminal, `wb order <ref> [--before R | --after R | --top | --bottom]`. A new agent item goes to the end; closing an item or giving it to Kostas takes it out. Unordered items follow the ordered ones, by priority and age. `list_items`, `project_overview`, `wb ls` and the `next` prompt all follow the order.

**Links** (Pages tab): "+" adds one (for one project or every project, optionally in a group), the pencil then a click edits or deletes. The server fetches each site's favicon once; paste an icon address in the dialog when the site's own is wrong. From a terminal: `wb links`, `wb link "Label" <url> [--project P | --all] [--group G] [--icon <url>]`, `wb relink <id> …`, `wb unlink <id>`.

## Items and the reader

An item is named `wb-xxxx` (e.g. `wb-k3f9`). Click the ref to copy it into a prompt ("Do wb-k3f9"). Commands also take the bare `k3f9`.

**The reader:** a click on a row, a search result or a ref opens the item as a document, in a sheet from the right with the board dimmed behind it (full screen on a phone; beside the list in the Inbox in a wide window). Its address is `#item/wb-k3f9`. Closing it (Esc, ×, a click on the board) goes back to where you were. J/K open the next and previous item in the list you came from. From the top:

- one line of context: the ref, the kind, the project, who filed it and when, its status when it isn't to do; then the title, which you click to change;
- The highlighted request shows what to decide, review or try. A review can start with `**What to judge**` followed by the exact question on the same line. Older items can show the opening of the brief.
- Browse the captioned pictures, then open **Full brief** for longer instructions. **Edit** (E) always opens the complete markdown. Ctrl+Enter or clicking away saves it. Esc cancels the edit.
- An explicit decision waits for your answer at every priority. A routine decision with a timer shows what will happen and when. You can change or remove the date.
- what it asks of you:
  - For a decision, choose one of the numbered options, or tick several and press **Answer**. **Or answer in your own words** opens the reply box. An explicit decision shows recommendations with no boxes preselected.
  - a review or notice: **No objections** / **Got it** (A) and **Request changes…** (O);
  - a check: its steps and **Start check** ([Checks on the phone](#checks-on-the-phone));
  - on a phone the choices stay docked at the bottom, under your thumb;
- Use **Later** (D) to defer an item or **Drop** (X) to cancel it. **Done** (M) and **Give back** (G) are unavailable on a decision that needs an explicit answer.
- the agent session, when there is one ([agents.md](agents.md#agents-the-board-starts));
- the history as a thread, oldest first: agents' notes, and yours set apart. Field changes are small grey lines, folded together. Long threads show the last few, with "Show N earlier";
- one reply box: on an ask, Enter answers in your words (a decision) or objects (a review or notice); otherwise it adds a note. Shift+Enter is a new line. When the board starts agents and one can start now, **resume the agent** sends your answer and starts the agent in one go.

**Properties**, beside it (under it on a phone, folded), each changed in place and saved at once: status, who acts, kind, priority, project, area, goal, branch, session, a decision's choices, what happens if you say nothing and when, what it waits on and what waits on it, its code, and the ruling its answer made. While the reader is open the item updates as agents write, never in a box you're typing in.

**A new item** (New): the same page with the title and brief open, and kind, project, who acts (it follows the kind until you pick) and priority beside them. A decision also takes its choices. **Create** (or Ctrl+Enter) files it.

**Pictures:** agents attach screenshots (`attach_image`, `wb image add <ref> shot.png "What to look at"`). You add yours with **Add image** under the brief, by pasting one, or by dropping files on the item. Choose **Edit images** to update captions or remove pictures. Click a picture for full size or choose **Compare** to see it alongside the next one. PNG, JPEG, WebP and GIF only, checked by their contents, at most 20 MB; over 500 KB is shrunk to 2000 px on the longer side. An agent reads one with the `image` tool or `wb image save <id> <file>`.

**Mark a spot** opens a picture for feedback. Tap the control you mean, or focus the picture and use the arrow keys. Type your feedback and choose **Add note** to keep reviewing. On an open review or notice, **Request changes** sends it back to the agent. **View marked spot** in the history reopens that picture at the marked position. Agents see the image number and the position in the note.

**Items you can follow:** every item for you has to make sense without opening anything else (the rules are in the MCP server's instructions and `wb guide`). An empty brief is refused. An item that points at a .md file or PLAN section, uses internal codes or source paths, or talks about something on screen with no picture is saved, and the agent is told what to fix. Items you file yourself are never checked.

**Decisions with choices:** `wb add "Sync strategy" --option "CRDT" --option "Last write wins"`. `wb answer <ref> "choice"` (or its number) answers from a terminal; `--pick many` allows several (`wb answer <ref> 1 3`, or `none`); `wb show` prints the answer.

**Code on items:** commits whose message mentions `wb-xxxx`, and pull requests whose title, body or branch name does, show among the properties, with review and checks (pull requests come from `gh`).

**Stale work:** an agent's item is flagged when it's doing with no sign of life for a day ("stalled": no note, and no MCP or `wb` call about it; never while a run the board started is on it), or waiting for 7 days. Your own items never are. A row says "stalled 3 d" in amber, Agents lists them under Stuck, and `wb ls` marks them ⚠.

### Taking an item

On a board with more than one person, **I'll take it** (under "Taken by" in the reader, or `wb take <ref>`) puts your name on an open item, so nobody starts the same thing. Starting an agent on it takes it for you.

- Rows say who has it ("Maria has it"), and `wb ls` too.
- Someone else has it: an agent can't be started on it ("Maria has wb-xxxx: ask them, or take it over first"). **Take it over** (`wb take <ref> --over`) makes it yours after one confirm, and its history says so.
- **Let go** (`wb take <ref> --let-go`): whoever has it, or the owner. It also lets go by itself when the item is done or dropped, or after 3 days with no change, note or agent call on it.

### Waiting on another item

An item that's blocked says what it waits on, so answering that item lets the work carry on by itself.

- `wb wait <ref> "why" --on wb-xxxx` (repeat `--on` for more; `wait_item` takes `on`) marks it waiting and links it. When an agent needs something from you, `wb add "…" --kind decision --blocks <its item>` (or `add_item` with `blocks`) files your item and makes its own wait on it in one go.
- An answer closes a linked decision and returns the original work to **todo** after all its dependencies are resolved. **Answer and send** can then start an agent on a ready task in the same project. An unlinked decision goes to the agent to act on. **Undo** restores the dependency and cancels pending starts. If work has already started, the board flags it for review until you answer again.
- The item lists "Waits on" and "Blocks" among its properties. A row for you says "unblocks N", and the biggest blocker comes first.
- `wb edit <ref> --on wb-xxxx` / `--not-on wb-xxxx` and `update_item`'s `waits_on` / `not_waiting_on` add and remove links. An item can't wait on itself, on something already dealt with, or round a circle.

## Asks that don't block

Agents ask faster than anyone answers, so most of what they leave for you doesn't stop their work.

- **Notices** (kind `notice`): "here's what changed, object if you want". They're yours by default but never count as waiting on you: not in the badges, the Inbox's count, the tray count, notifications or `wb ls --mine`. **Got it** closes one; **Request changes…** sends your line back to the agent as a to-do. `wb seen <ref>` and `wb object <ref> "why"` do the same from a terminal; a review has them too.
- **Decisions require an explicit answer by default.** Use this for money, accounts, store publishing, irreversible changes and anything with unclear risk. Priority only affects urgency. Recommendations remain visible. Deadlines, Enter, swiping and bulk acceptance cannot grant approval. Pending questions from earlier versions wait for review.
- **Routine decisions** are reversible, low-risk choices. Set `--approval routine` (MCP `approval` = `routine`) to allow a timer. The agent supplies a recommendation or `--default`. Set `--decide-by "in 3 days"` to choose a deadline or use the wait in Settings → Agents. On expiry the board records that the default was used. Reviews from agents close with no objections and notices close as seen after the usual wait.
- With **Pick several** (`--pick many`), only routine decisions start with the recommended options ticked.
- **A cap:** a project takes at most 20 open asks (decisions, reviews, checks, setup) that agents filed for you. Past it, `add_item` and `wb add` are refused, with what to do instead: bundle into one pick-many decision, send a notice, decide with a default, or drop one. Notices, priority 1 and your own items always go on. Settings → Agents changes the number (0: no cap).

## Rulings

What you already decided, one line each ("Traditional is the default melisma style"), so agents read it instead of asking again. They sit in a project's Rulings tab: search, Edit, Retire (it no longer holds; Retired brings it back), Add a ruling. The item shows the ruling its answer made.

- **Drafts** come from a direct human answer. Agents can record an answer given in conversation. The board labels that as reported. Neither reported answers nor timed defaults create a ruling. The next agent that picks up a human draft rewrites it as one clear line.
- **Agents read them** in `project_overview`, the `work-on` prompt (the ones that bear on the item), `list_rulings` and `wb://rulings/{slug}`, and write them with `add_ruling` and `update_ruling` (which also retires).
- **Repeat questions** may already have a ruling. When an agent files a similar decision or review, the board saves the question and returns the ruling so the agent can check whether it applies.
- **From a terminal:** `wb rulings`, `wb rule "text" [--item <ref>]`, `wb rule <id> "text"`, `wb unrule <id>`.

## Goals

A goal says what a project's work is for (a release, a launch): a title, a description, an optional target date, and the items that serve it. A project's header shows its active goal with progress (done of all) and the target date; a click shows only its work (`#project/<slug>/goal/<id>`), a click again everything. The pencil on a goal, or "+", opens a dialog: title, date, description, "The active goal" (agents pick its work first; with none marked, the first goal is), Earlier/Later to reorder, Mark done, Drop. An item has a Goal picker among its properties.

Agents have the `goal` tool (list, add, update) and a `goal` on `add_item`, `update_item` and `list_items` (its number or exact title). `project_overview` lists goals with progress and blockers, and the `next` prompt prefers work on the active goal. Agents don't create goals for you: they propose one as a decision. From a terminal: `wb goals`, `wb goal add "First release" --due 2026-12-01`, `wb goal 3 --done` (or `--drop`, `--active`, `--title`, `--due`), `wb add "…" --goal 3`, `wb edit <ref> --goal none`, `wb ls --goal 3`.

## Checks on the phone

A check is something you try on a device, so it runs one step at a time. **Start check** in the item opens `#check/<ref>`. A picture caption starting with “Step 2” shows the picture on step 2. Open **Reference pictures** for other screenshots from the brief.

- **Steps:** the brief's numbered list (nested bullets stay with their step; several lists such as "Setup" and "What to check" are all of them, under their headings; no list is one step, the whole brief). "What right looks like" and "What wrong looks like" show above the steps.
- **Each step** has big **Pass** / **Fail** buttons, a few words (needed on Fail unless there's a photo), and **Add photo** (the phone's camera or gallery; shrunk, captioned with the step and your words, and kept on the item).
- Every answer is saved as you give it, so you can start on the phone and finish at the desk. **Start over** clears the run and its photos.
- **Finish** when every step has an answer. All passed: the check is done, with a note ("All 6 steps passed on Safari on iPhone"). Any failed: a **bug** for an agent per failed step in the same project ("<check>: step 2 fails", with the step, what should happen, your words and the photos), and the check **waits on those bugs**. It comes back to your to-do by itself when they're finished, to run again.
- `get_item` and `wb show` give agents the latest run's results per step.

## Usage

Open **More → Usage** to see tokens and estimated cost for the current project or all projects. Choose **ChatGPT (Codex)** in **All apps** to isolate Codex work. Compare projects, models or apps on the chart, or break the figures down by session or day. The address keeps those choices.

The board reads Claude Code transcripts in `~/.claude/projects` and Codex session files in `~/.codex/sessions` and `~/.codex/archived_sessions`. It respects `CLAUDE_CONFIG_DIR` and `CODEX_HOME`. Codex session names come from `session_index.jsonl`. Ordinary ChatGPT web and mobile chats are outside this report. On a cloud board, a connected computer supplies the report, including session titles and project labels. Members cannot open Usage.

Costs estimate the API value of the work using list prices, including [OpenAI's standard token rates](https://developers.openai.com/api/docs/pricing/). Subscription charges and remaining plan limits are separate. Sessions that only report a token total count toward tokens. Their request count and cost are unknown. Models without a known price also contribute tokens only.

## From the phone

`wb serve --lan` (or the app's tray item Phone access) listens on your network too, and only phones you pair get in.

- **Pairing:** Settings → People → **Pair a phone** shows a QR code and a code (`XXXX-XXXX`) that work once, for 10 minutes. Scan it, or open the board's address on the phone and type the code. Name the phone and it stays paired.
- **Whose phone:** beside Pair a phone, pick whose it is: yours, or someone else's (on the board already, or new by name). What a phone writes (answers, notes, new items, runs it starts) is recorded under its person, so history reads "Maria: …". Removing a person removes their phones. `wb people` lists everyone with their devices.
- **Who sees what:** you see everything. Someone else (a member) sees only the projects of the organizations you give them, picked when their phone is added or later in Settings → Organizations or Settings → People; never Personal projects, settings, the vault or anything board-wide; and on the cloud board they start agents only on their own computers, within their own limits ([cloud.md](cloud.md)); nothing starts one by itself on what they wrote until you say **OK for agents** on it.
- **Who an ask is for:** an ask (a decision, check, review, setup or notice) waits on you unless it names someone else: a person on the board, or **anyone** (whoever looks first; one answer closes it for everyone). Each person's Inbox, counts and notifications are what waits on them and on anyone; the Inbox's **Mine / Everyone's** switch (once the board has more than one person) shows the whole board's. Change it on the item (**For**), with `wb add|edit --for Maria` (or `--for anyone`), or an agent's add_item `for`. `wb ls --mine` lists yours. Removing a person hands what waited on them back to you.
- **Links' icons** are fetched only from addresses outside this computer and its network (no localhost, no private or link-local address, each redirect checked), whoever added the link. With none they see an empty board that says so. Everything else is refused to them on the board itself, not only hidden on the page.
- **The token:** the phone keeps a random token in an HttpOnly cookie (400 days, renewed on each visit); the board keeps only its hash. Anything else on the network gets the pairing page and the icons. After 5 wrong codes from one address it waits 10 minutes; after 10 in all, the code stops working.
- **What a phone can do:** use the board like this computer does (answers, notes, new items, pictures), except what answers only this computer: the vault, data sources, changing settings, shares, usage and MCP.
- **Paired phones** are listed in Settings → People, under whose they are; **Remove** shuts one out at once. `wb devices` and `wb unpair <id|all>` do the same (on the cloud board, `all` leaves the computer that runs it).
- **Plain http:** the token and everything the phone reads and sends cross the network unencrypted, so use `--lan` only on a network you trust. That's also why the vault never opens from the phone.
- **As an app:** "Add to Home Screen" gives the board its own icon. Over plain http there's no offline use and no notifications. An iPhone's home-screen app keeps its own cookies: if it opens on the pairing page, pair it once more.
- **Other web pages can't change the board:** every write must be JSON, which a browser won't send from another site. Anything else gets 415.

## Your data

`workbench.db` next to the README (gitignored). The board copies it to `backups/` once a day and keeps the newest 14. `wb backup` makes one now, `wb backups` lists them. To restore, Settings → Data → Restore gives the exact commands for this computer. Vault secrets stay encrypted in backups.

- **Export:** `wb export > workbench-export.jsonl` writes everything on the board to one file, however big, a row at a time (Settings → Data → Export downloads the same file). While this computer syncs it's the cloud board's, streamed from it: the cloud board has no backup files, so this is the way to keep a copy of it. `wb` says so, and exits with an error, if the connection drops before the end.
- **What's in it:** every table a move to the cloud board carries, row for row with its ids: projects, items, notes, pictures, links and their icons, what waits on what, reports with every version, saved report inputs, trackers and their history, goals, rulings, settings, data sources, runs, jobs, checks and the vault (encrypted: only your password opens it). Data sources' header values stay sealed with the key of the board that exported them. The people on the board are in it; their paired devices are not.
- **Import:** `wb import workbench-export.jsonl` puts an export in place of an empty board, the one `wb` talks to (this computer's, or the cloud board while it syncs), reading it line by line. A board with items or reports refuses unless `--replace`, which empties it first. It checks every table's count against the file's last line, so a cut-off file is refused; on this computer nothing changes then. It also reads the old one-JSON export (format 1, what 0.6.0 and earlier wrote) of a board small enough to be one string; that never had the vault, data sources' headers, link icons or runs.
- **Day pages' history:** `wb tidy --day-pages` removes day pages' older versions now and says how many it removed and kept (the newest 3 of each). Each day page trims itself as it's written; the board on this computer also trims the rest after its startup backup. The cloud board never does it by itself: `wb export` first, then `wb tidy --day-pages`.
- **Who wrote the history:** until `wb` knew agents other than Claude Code, it signed what they wrote with your name. `wb tidy --authors` lists those lines and changes nothing; `wb tidy --authors --yes` signs them "agent", on the board `wb` talks to. There is no way back, so take a `wb backup` first (on the cloud board, a `wb export`).
  - **What it takes for an agent's:** lines only `wb` writes (an item created, a status or branch changed, the note with `wb done`, a picture with its caption) on an item an agent had started, or within 30 minutes of one starting; and notes of 80 characters or more that name a commit within 30 minutes of such a line, name a branch or a pull request within 2 minutes of one, or were written within 2 seconds of another on another item.
  - **What it leaves:** answers and everything else the page writes in your name, always. Any other note, and `wb` lines with no agent at work near them, are listed under "Left as they are" for you to read.
  - An item re-signed this way counts towards the agents' cap from then on; it gets no default or deadline it didn't have.

**The export's format** (`src/export.ts`) is JSON Lines, one JSON value per line:

```
{"workbench":"export","format":2,"app":"0.6.0","exported_at":"2026-11-25T01:00:00.000Z","tables":[{"name":"projects","columns":["slug","name",…]},…]}
{"t":"projects","r":["demo","Demo",…]}      a row: its table, and its values in the header's columns
{"t":"images","r":[1,7,…,{"b64":"iVBOR…"},…]}  a BLOB as base64
{"end":{"rows":{"projects":3,"items":1200,…}}}   last: each table's row count
```

Tables come parents first (by their foreign keys), rows in rowid order. A page longer than a million characters is its `report_versions` row and the rest in `report_parts`, as the database keeps it. On this computer the file is the board at one moment; the cloud board can be written to while it exports, and a row whose parent went meanwhile is left out on import, which says so.

## Start on login

Optional: a user service. Settings → About → Health says whether it's set up and gives the commands with this computer's paths filled in.

```ini
# ~/.config/systemd/user/workbench.service
[Unit]
Description=Workbench board

[Service]
ExecStart=/home/kostas/.bun/bin/bun /home/kostas/Projects/workbench/src/server.ts
Restart=on-failure

[Install]
WantedBy=default.target
```

Then `systemctl --user enable --now workbench`.
