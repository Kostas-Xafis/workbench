# Using the board

What's on the board and how to work it. Settings are in [settings.md](settings.md), agents in [agents.md](agents.md).

## Getting started

- **Setup guide:** a new board opens it by itself (`#welcome`): your name, your first projects, Claude Code's MCP server (with a check that an agent reached the board), the prompt that sets each project up for agents, notifications and start on login. Every step can be skipped. Until each is done or skipped, "Finish setting up" sits at the top of the Inbox. Settings → About brings the guide back.
- **Projects:** add one in Settings → Projects, or `wb project <slug> <path> "Name"`. Items added from inside that path belong to it. The board shows each project's git state: uncommitted files, unpushed commits, unmerged branches, worktrees.
- **A project on another computer:** each computer has its own folder for a project ([Project folders per computer](#project-folders-per-computer)).
- **Logos** are found in the repo (`icon`, `logo`, `app-icon` or `favicon` files), else the initials. If the one found is wrong: `wb project <slug> --icon path/in/repo.svg` (`--icon ""` looks again).

## The frame

- **The nav**, down the left: **Inbox** (where the board opens; its count is the asks that need you to do something), **Agents** (how many run now), then **Projects**, one row each with its logo and how many asks wait on you there. A tracker that runs low shows as a chip under the projects. At the foot: **Settings**, **Usage**, **Vault** and **Notifications**. Under 1100 px wide the nav keeps only its icons.
- **Organizations** (Settings → Organizations, `wb org`): with any, the nav's projects are in groups, one per organization in their order, then **Personal**. A group's name folds it away (kept per browser); folded, it shows how many asks wait on you in it. The switch above the projects (**All**, each organization, **Personal**; kept per browser) narrows the board to one group: the nav, its counts, the Inbox, Agents, Jobs and the Pages sheet show only that group's projects (a job of no project shows under All only), and the tab's title takes the organization's name. A project opened from a link or a search shows whatever the switch says. On a phone the switch is at the top of the Projects sheet. With every project in one group there's nothing to switch, so it isn't there.
- **The top bar:** the place you're in, search and **New**. Search (Ctrl K or `/`) finds items with their notes, goals, reports and links: on a project's page in that project, elsewhere in every project.
- **It opens with what it showed last,** at once, and then asks what changed ([Settings → About → Opening](settings.md#about) says what's kept, and forgets it). While the board can't be reached, a line at the bottom says as of when it's shown ("Can't reach the board. Showing it as of 14:05."), and it catches up by itself. Answers and changes need the board.
- **On a phone:** a bar at the bottom in place of the nav: Inbox, Agents, **Projects** (a sheet of them), **Pages** (a sheet of every project's reports, project by project; a tap opens one) and **More** (Settings, Usage, Vault, notifications). Controls are at least 40 px, and nothing hides under the status bar or the home indicator.
- **Notifications:** the bell at the foot of the nav turns on desktop notifications for this browser; Settings → Notifications picks which. Before anything that can't be undone, the board asks in a small box beside the button.

## Inbox

`#inbox`, where the board opens (the T key from anywhere): what waits on you across every project, as a list beside the item you're reading. The old addresses `#board` and `#today` open it too.

- **Catch up**, at the top when agents finished something: how much and since when. It opens the walk through it ([Catch up](#catch-up)).
- **N ready to start:** one quiet line that unfolds to the first item of each project's Next up that an agent could start, as many as the limits leave room for. **Start these N** starts them one after another, each with its own model, effort and mode, and says how many started and why the rest didn't. Only where the board starts agents from (as Run); a project on autopilot is left out.
- Choose **All projects** or a project in the dropdown (`#inbox/<slug>`).
- **Three tabs**, each with its count:
  - **Decide** lists decisions.
  - **Do** lists checks, setup and other tasks for you, by where you do them: **On your phone**, **At the computer**, **With someone else**. A brief says it in its first lines (`**Where:** phone`, `**Takes:** 10 minutes`); without that, its words decide. Each group folds. What has waited over a month (not priority 1, and nobody waits on it) is one folded group at the end, and **Go through them** takes you through just those in focus mode: do it, put it off, give it back or drop it.
  - **Review** groups reviews and notices. Each row says when ("goes ahead on Thu", "closes tomorrow"), or "waits for you" with no default and no date.
- **The order:** first **Holds up agents** (what an agent's waiting item waits on: "unblocks N"). Then priority 1, what unblocks the most, the active goal's items, deadlines in the next three days, P2 before P3, the oldest, with similar asks together. Notices come last. Deferred items aren't listed; a quiet line says how many and until when.
- **A row:** the kind's glyph, the title, and one line: project · what the agent recommends · when it goes ahead · unblocks N. The row names the action and shows the age and picture count on the right. **new** marks what was filed since your last visit (an hour away starts a new one). Rows have no buttons: you answer in the item.
- **The reader beside it:** wider than 1100 px the selected item shows beside the list; narrower, a row opens it as a sheet. Whatever you do there, the selection moves on to the next item.
- **Keys:** J/K or ↓/↑ move; 1–9 pick a choice; Enter takes the recommended answer (or No objections, Got it) when you're not typing; D later, G give back, X drop, E edit the brief, R read, O your own words, M done; `/` searches. Settings → About lists them all.
- **Focus mode** (F or Q; `#queue`): the list goes and one item fills the width, with "12 cleared · 30 to go" and a thin bar. F again, or **Show the list**, brings the list back.
- **Accept N recommendations:** on Decide, when more than one decision in view has a recommended choice, one quiet button answers each with it, after listing them and asking once.
- **On a phone:** a row opens the item full screen. Swipe a row right to take the recommendation (or No objections, Got it), left for later (back tomorrow).

### Catch up

`#catchup`: what agents finished since you last looked, one piece at a time, pictures first.

- It opens on a wall of the pictures. Then each piece of work with pictures fills the page: the screenshot large, what was done in a sentence, and whether its branch still waits to be merged. What has no picture is one list per project. The end says what waits on you.
- **Next** (→, Enter, Space, or a swipe left) goes on, ← or a swipe right back; ↑ ↓ go through a piece's pictures, Z enlarges.
- **Ask for changes** (O) puts your words on the item and the item back on the agents' to-do. **Open** (R) shows the whole item.
- Reaching the end, or **Mark all as seen**, counts as caught up on every device you use. Leaving halfway doesn't: it opens where you left it. The first time it shows the last day, and never more than two weeks.

## Agents

`#agents` (`#agents/<project>`): what every project's agents are doing, in three lanes side by side (stacked on a phone) with a log under them. It looks again every 5 seconds and draws only what changed.

- **Running now:** every run the board started that's still going, and every agent that called the board about its item in the last few minutes ([Is it running?](agents.md#is-it-running)). A card has the title, project, ref, branch, how long it's been going, a live dot and the last thing it said or did. **Stop** asks first, then stops the agent and what it started. **Open in Claude Desktop** shows when the session can be opened there. **Open** shows the item with its agent session.
- **Waiting to be merged:** work that exists but isn't in the main branch yet, so nothing finished reads as not done. **One card per branch**, however many items were done on it: the newest finished item's title, the branch's other items as a list under it (each opens its item; more than three fold behind "and 2 more"), then the branch, its commits, changes and pull request once. The lane's count is branches. Two kinds of card:
  - **Left on a branch:** an agent's item that is still to-do, doing or waiting, with nobody on it (no live agent; a doing one stalled, or its run ended), whose branch has commits the main branch hasn't. The card says "3 commits not merged" and "still marked doing". **Mark finished** closes the item (all of the branch's open ones, after a list to confirm), and it becomes a card of the second kind. A branch that holds finished work too is one card: the open items are listed first, marked "still in to-do" or the like, with Mark finished beside Merge it, which waits until nothing on the branch is open and says so. When a commit in the main branch already names the item, the card says "in main already" with that commit, and **Mark done** closes it. An item whose run failed stays under Stuck, with "2 commits on <branch> aren't merged" added to its reason.
  - **Finished:** agents' work finished in the last 60 days (Lost, below, looks back 14) whose branch isn't merged into the project's main branch, nor into the branch the project's folder is on (an integration branch such as `overnight` counts as landed). A card has the branch, how many commits it's ahead, its pull request's state, and one line on what it changes: files, lines added and removed, the last commit (or, without that, what was done). A branch that wouldn't merge cleanly says "conflicts with main". **Merge it** starts an agent that merges the branch the way the project's rules say ([Merge it](agents.md#merge-it)); the card then moves to Running now. **See the note** opens the item, which lists every file the branch changes. **Land N clean**, at the top of the lane, starts a merge run for each branch that merges without conflicts (one per branch), after a list to confirm, as far as the limits allow; it says how many started, and the rest wait for a free slot.
  - **It settles by itself** ([The landing desk](agents.md#the-landing-desk)): work found in the main branch leaves the lane with a "Landed: found in main as …" line in its history, and a branch that's gone with nothing in main is **Lost**, a small group under the lane, with **Ask the agent** (a note asking where the work is, or to do it again, and back on its to-do) and **Drop**, both for every item that was on the branch.
- **Stuck:** what broke first (a run that failed or was stopped; a merge that did is one card for its branch), then what went quiet (doing with no sign of life for a day, or waiting a week). Each says why, with **Run again** (or **Merge it again**) when the board would start one, or why not. Work that waits on your answer isn't stuck: the asks are in the Inbox, so it's one line under the title, "5 more wait on your answers", that goes there.
- **Jobs:** long work running on your computers (a build, a training run), per computer: how long it's been going, how far it is, when it should end and its last line, then what finished in the last day. Agents report them with `wb job run` ([Jobs](agents.md#jobs)).
- **Finished**, under the lanes: what agents finished since your last visit, newest first: when, the project, the title, what was done in plain words (the note written as it finished, without the branch, commits and pull request it opens with), its pictures, and whether its branch is merged. A picture is a small thumbnail at the right, with how many there are when there's more than one: a click on it shows them, a click on the row opens the item.
- **Jobs**, between the lanes and Finished: long local work run with `wb job run`, one block per computer, each running job a row with how long it has run, when it should end, a progress bar and what it's at now, and what finished today folded under "Finished today". It follows the project chips, and says nothing when the board has no jobs route. After the computers, a GitHub block shows each project's CI and build runs the same way (running or queued ones with how long, a progress bar and when they should end; a failed run stays in view; finished ones folded), read-only.
- A lane shows its first six cards (three on a phone), with "Show N more". J/K go through the cards in the order shown. The chips at the top pick a project. When the board couldn't read something (on the cloud board, git as a computer last sent it), a quiet line says so.

## Projects

`#project/<slug>`: where you plan a project's work: write the next piece, put it in order, start agents on it.

- **The header:** the logo and name; a quiet line with the repository (branch, uncommitted files, unpushed commits, unmerged branches, worktrees; point at it for the list) and "N in your inbox"; the **Autopilot** switch, with one line on what it does now ([agents.md](agents.md#autopilot)); the active goal with its progress and target date; and, on a line of their own, its trackers and the global ones, a block each with a row per meter ([trackers.md](trackers.md)).
- **Tabs:** Work · Pages · Rulings · Done, with their counts. The page opens on the tab you used last.
- **Work:**
  - **The composer:** "Write what needs doing…". Enter files it as an agent's task in this project (the first line is the title, Shift+Enter starts the details). Ctrl+Enter files it and starts an agent on it, when the board starts agents (Settings → Agents); when it can't, it only files it and the line under the box says why. Task, Bug or Idea picks the kind; **More…** opens the full form (details, pictures, who acts, priority). On a phone, **File it**.
  - **In progress:** agents' items being worked on, with a pulsing dot while an agent is alive on one.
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
- For an ask with a default, the line above the actions says what happens if you say nothing. You can change or remove the date.
- what it asks of you:
  - a decision: its choices as big buttons numbered 1–9, the recommended one outlined; one click answers it. When several can be picked: ticks, then one **Answer**. **Or answer in your own words** goes to the reply box;
  - a review or notice: **No objections** / **Got it** (A) and **Request changes…** (O);
  - a check: its steps and **Start check** ([Checks on the phone](#checks-on-the-phone));
  - on a phone the choices stay docked at the bottom, under your thumb;
- **Done** (M), **Drop** (X), and for what's yours **Later** (D: tomorrow, in 3 days, next week or a day; out of the Inbox until then) and **Give back** (G: back to the agent with a line, or "You decide, with your recommendation" when empty);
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
- When the item waited on is answered, finished or dropped, whatever waited only on it goes back to **todo**, with a note in its history. One that waits on several carries on when all are dealt with. An item that leaves waiting any other way waits on nothing.
- The item lists "Waits on" and "Blocks" among its properties. A row for you says "unblocks N", and what unblocks the most comes first within a priority.
- `wb edit <ref> --on wb-xxxx` / `--not-on wb-xxxx` and `update_item`'s `waits_on` / `not_waiting_on` add and remove links. An item can't wait on itself, on something already dealt with, or round a circle.

## Asks that don't block

Agents ask faster than anyone answers, so most of what they leave for you doesn't stop their work.

- **Notices** (kind `notice`): "here's what changed, object if you want". They're yours by default but never count as waiting on you: not in the badges, the Inbox's count, the tray count, notifications or `wb ls --mine`. **Got it** closes one; **Request changes…** sends your line back to the agent as a to-do. `wb seen <ref>` and `wb object <ref> "why"` do the same from a terminal; a review has them too.
- **A default and a deadline** on decisions, reviews and notices: what happens if you say nothing (`--default`, MCP `default`; for a decision with options, one of them), and by when (`--decide-by 2026-11-14` or `"in 3 days"`). With a default and no date, Settings → Agents' wait applies (3 days). When the time passes, the default goes ahead as if you had clicked it: a decision is answered with it and handed back, a review closes with no objections, a notice closes as seen, and the history says so. The board checks every minute, and `wb` and the MCP server before they read anything, so it happens with the board off too. Without a default nothing goes ahead by itself.
- **Every ask from an agent has a way out.** A review filed without a default gets one (it closes with no objections at the usual wait), and so does a notice. A decision's recommendation becomes its default (pick many: the recommended list). A decision with neither is refused unless it's priority 1, and the agent is told to give a recommendation, or file it as priority 1 if it can't go ahead without you (money, accounts, something that can't be undone). The same holds when `update_item` or `wb edit` turns an item into one of these asks. Checks and setup don't change, nor do asks already on the board, nor anything you file yourself.
- **Pick several:** a decision with `--pick many` is answered with ticks and one Answer button; the agent's recommended options start ticked.
- **A cap:** a project takes at most 20 open asks (decisions, reviews, checks, setup) that agents filed for you. Past it, `add_item` and `wb add` are refused, with what to do instead: bundle into one pick-many decision, send a notice, decide with a default, or drop one. Notices, priority 1 and your own items always go on. Settings → Agents changes the number (0: no cap).

## Rulings

What you already decided, one line each ("Traditional is the default melisma style"), so agents read it instead of asking again. They sit in a project's Rulings tab: search, Edit, Retire (it no longer holds; Retired brings it back), Add a ruling. The item shows the ruling its answer made.

- **Drafts:** answering a decision drafts a ruling from its question and answer, marked "draft". The next agent that picks the item up rewrites it as one clear line.
- **Agents read them** in `project_overview`, the `work-on` prompt (the ones that bear on the item), `list_rulings` and `wb://rulings/{slug}`, and write them with `add_ruling` and `update_ruling` (which also retires).
- **Repeat questions:** when an agent files a decision or review that looks like one already ruled on, it's saved and the agent gets the ruling back: "Kostas already ruled: … If this is answered by that, drop the item." The match is by shared words (accents and case don't matter), tuned to fire rarely.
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

Open **Usage** at the foot of the navigation to see tokens and estimated cost for the current project or all projects. Choose **ChatGPT (Codex)** in **All apps** to isolate Codex work. Compare projects, models or apps on the chart, or break the figures down by session or day. The address keeps those choices.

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
