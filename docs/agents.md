# Agents

Agents work the board with the `wb` command or the workbench's MCP server. The rules they follow are a standard block in each project's AGENTS.md or CLAUDE.md. How to write an item is in the MCP server's instructions and `wb guide`.

## Setting a project up for agents

Settings → About has a short prompt to paste into a session in any project. The agent runs `wb integrate` (or the MCP tool `integration_guide`), which says what's set up and what's left: the project on the board, the board's rules in its AGENTS.md, and Claude Code's MCP server and permissions. It asks you before adding the project, changing settings or moving to-do lists into items.

- **Rules sit between markers** that carry a version (`<!-- workbench rules v4 … -->` … `<!-- /workbench rules -->`), so running it again replaces them. A project's own notes go outside the markers.
- **Settings → Projects** shows each project's rules as up to date, out of date, written by hand or missing, with a button that copies the prompt for that folder. When the rules change (`RULES_VERSION` in integrate.ts), every project shows as out of date until it's run there.
- **AGENTS.md is where they go,** with a CLAUDE.md that pulls it in (`@AGENTS.md`): Codex and most other agents never read CLAUDE.md. Where the rules are only in CLAUDE.md, the guide has the agent move them.
- `wb start` records the desktop-app session, and the item links back to it.

## Picking up work and handing it back

`wb next` previews the next eligible task in the current project. Use `wb next --claim --json` for one atomic pickup, or `wb start <ref> --branch <branch>` for a named task. The MCP equivalent is `start_item` with a reference or the word `next`. The response includes the objective, acceptance checks, relevant project rulings, recent notes, evidence, and a suggested next step. Use `wb show` or `get_item` for the full history.

Keep the returned attempt identifier. A sessionless client needs `--attempt <id>` or the MCP `attempt` field to write to claimed work. A linked session can retry a claim and get the same assignment. Send `--version <number>` or MCP `version` with an edit to reject changes based on old information. Read the updated item before retrying. Codex, Claude and DeepSeek Harness have distinct session identities. Recording an external session does not install a launcher.

If the run cannot finish because of a sandbox restriction, missing tool or denied permission, record the error, saved work and next step on the original task with `add_note` or `wb note`. If the board is unreachable, put those details in the final report. Leave the task unfinished. Workbench returns it to To Do when the run ends and pauses automatic retries. No separate setup request is needed.

Every item is independent. File decisions and checks separately. An answer, a change of status or a failed check never pauses, resumes or launches another item. Use **Run** on the task after a confirmed launch failure. If a launch or stop is unconfirmed, wait for the computer to report its state.

Use `--acceptance` to describe success when filing. When pausing or finishing, supply `--verification` and `--remaining` for checks and risks, plus `--branch`, `--revision` and `--merge-target` for code. The corresponding MCP fields use underscores. Finish work when it is complete. Delivery is checked separately. If an external session has ended without returning its assignment, arrange a handoff before using **Release assignment** or `wb take <ref> --over`. A live board run must stop first.

## Who is writing

`wb` signs what it writes as you or as an agent, and it matters: agents take what you wrote as your word, while an agent's ask gets the filing checks, a default, a deadline and the cap ([Asks that don't block](board.md#asks-that-dont-block)). It decides in this order (`src/author.ts`):

1. **`WB_AUTHOR`**, when set: `agent`, or `kostas` for you.
2. **An agent's environment.** Agents mark the shell they run commands in: Claude Code (`CLAUDECODE`), Codex (`CODEX_THREAD_ID`, `CODEX_CI` and its sandbox's variables), DeepSeek Harness (`DSH_SHELL`), Cursor (`CURSOR_AGENT`), Gemini CLI (`GEMINI_CLI`), Qwen Code (`QWEN_CODE`), Copilot CLI (`COPILOT_CLI`), opencode (`OPENCODE`), goose (`GOOSE_TERMINAL`) and Crush (`CRUSH`), or the names they share (`AI_AGENT`, `AGENT`). A run the board started has `WB_RUN`. An agent's settings (`CODEX_HOME`, say) don't count: you may export those yourself.
3. **No terminal** on input, output or errors: an agent. A job started through `systemd-run` or cron has lost its environment, and you type in a terminal. `wb ls | grep x` still has one.
4. Else it's you.

- **A script of your own** that runs without a terminal (cron, a timer, a program that reads `wb`'s output) signs as an agent unless it sets `WB_AUTHOR=kostas`. An agent the board or `wb dsh` starts doesn't inherit it.
- **Agents don't start agents:** `wb run`, `wb continue` and `wb land` refuse when the environment says an agent is calling (step 2), also with `WB_AUTHOR=kostas`. Having no terminal is not enough to be refused, so your own scripts can start them.
- **Through the MCP server** it's always an agent: over stdio, over HTTP, and relayed to the cloud board.
- **Which agent it was** is kept on jobs (`by`, in `/api/jobs`: "Codex"). Notes say "agent".
- **History from before `wb` knew any agent but Claude Code** may have an agent's work under your name: `wb tidy --authors` ([Your data](board.md#your-data)).

## MCP server

The workbench is an MCP server, so agents work the board with tools instead of shelling out to `wb`. It runs two ways, with the same tools:

```bash
claude mcp add -s user wb -- wb mcp                               # stdio: Claude Code starts `wb mcp` itself
claude mcp add -s user --transport http wb http://localhost:4321/mcp   # or through the running board
```

- **stdio** (`wb mcp`) works without the board running. Its default project is the one whose folder the client starts it in (`WB_PROJECT=slug` pins one). While this computer syncs with the [cloud board](cloud.md), `wb mcp` relays every call to it.
- **HTTP** (`POST /mcp`) is for this computer only: it refuses other addresses (so not the phone under `--lan`), a Host other than localhost, and any web page's Origin. `?project=slug` sets the default project.
- **Tools:** `list_projects`, `project_overview` (open items, rulings, trackers, git state, reports, links and data sources of a project), `search`, `list_items`, `get_item`, `add_item`, `update_item`, `attach_image`, `start_item`, `wait_item` (with `on`: the items it waits on), `finish_item`, `drop_item`, `add_note`, `answer_decision` (only with an answer you gave in the conversation), `list_rulings`, `add_ruling`, `update_ruling` (also moves a ruling, or retires it), `add_link`, `vault_list`, `vault_get` ([the vault](vault.md)), and four that take an `action`: `goal` (list, add, update), `report` (list, read, publish, icon), `tracker` (list, get, record, refresh, define, remove, presets), `image` (get, remove) and `job` (start, update, finish: [Jobs](#jobs)). A run the board started also has `permission`, which Claude Code calls for its permission prompts ([While it runs](#while-it-runs)). Every tool's definition is loaded into every agent session, so they are kept few and short: about 21.1 KB with the instructions, and a test fails past 21.6 KB. Read-only tools are marked as such, so a client can let them run without asking.
- **Resources:** `wb://projects`, `wb://project/{slug}`, `wb://item/{wb-xxxx}`, `wb://report/{id}`, `wb://rulings/{slug}`, `wb://trackers`, `wb://trackers/{slug}`. `@` in Claude Code can attach an open item or a report.
- **Prompts** (slash commands in Claude Code): `/mcp__wb__work-on wb-k3f9` (the item's brief and how to track it), `/mcp__wb__next` (pick the next agent task), `/mcp__wb__status` (a short status of the project) and `/mcp__wb__today` (what waits on you, what finished and what's stuck, since a time you give or the last 24 hours).
- **Not on MCP:** reading the vault without you, data sources' secrets, deleting items, reports or links, and starting agents (agents don't start agents). `image` with `remove` is there so an agent can replace a picture it got wrong; the item's history keeps a line.
- **Protocol:** MCP 2026-07-28 (stateless) and the earlier revisions down to 2024-11-05, on both transports.

### Renamed tools

Up to 0.5.0 these were tools of their own. The old names still work, unlisted and with the same arguments, for one release (0.6.0); use the new ones.

| Old | Now |
| --- | --- |
| `list_goals`, `add_goal`, `update_goal` | `goal` with `action` list, add, update |
| `list_reports`, `read_report`, `publish_report`, `set_report_icon` | `report` with `action` list, read, publish, icon |
| `list_trackers`, `get_tracker`, `record_tracker`, `refresh_trackers`, `define_tracker`, `remove_tracker` | `tracker` with `action` list, get, record, refresh, define, remove (`presets` lists the preset kinds) |
| `get_image`, `remove_image` | `image` with `action` get, remove |
| `retire_ruling` | `update_ruling` with `retire: true` |

## Is it running?

Open **Agents** or follow **Agent activity** from a project. A running card means the board started the process and is still tracking it. **Stop requested** means the board is waiting for the computer to confirm that the process ended.

An external agent can report progress through the command line or MCP. **Recent activity** means the board received a signal within five minutes. It can be a write on the task or a call from the linked session. An unrelated reader opening the task does not refresh its activity. After five minutes without a new signal, **Quiet** keeps the assignment visible with its last update. A day without a call, note or live run moves it to **Needs attention**. A quiet task remains assigned.

**Needs attention** also shows paused tasks, failed runs and runs that ended without completing the task. For a failed or incomplete run, check the last report before retrying.

## Jobs

**More → Jobs** groups builds, tests and other long commands by computer. It shows elapsed time, progress, the latest report, an estimated finish and recent results. The count on More stays visible while jobs run. Use `--item <ref>` to link a command to its task. The task's properties then link to its running and recent jobs, including failed checks. **All jobs** removes that filter.

Only track long local commands with a clear finish. Run live servers, previews, watchers and quick checks directly. Close manual reports even on failure or cancellation.

Three ways to report one:

- **`wb job run "what it is" -- <command>`**, the usual one. It runs the command here as it would run anyway (its output on the terminal, its exit code `wb`'s), and reports its start, a heartbeat every 30 seconds with the last line it printed (and the progress in that line: `37%`, or `12/40`), and its end: done with exit code 0, failed otherwise, stopped on Ctrl-C or a SIGTERM (passed on to the command). `--project`, `--item wb-xxxx` (the item it serves) and `--eta 40m` (`2h`, `90s`, `1h30m`) are optional; without `--project` it's the project of the folder it runs in. If the board can't be reached the command runs all the same, and `wb` says so once.
- **`wb job start "what it is"`** (prints its id), **`wb job update <id> --progress 40 --note "…"`** and **`wb job done <id>`** (`--failed "why"`, `--stopped`), for work started some other way. Progress is a fraction from 0 to 1, or a percentage above 1.
- **The MCP tool `job`** (start, update, finish), and the API (`POST /api/jobs`, `PATCH /api/jobs/<id>`, `POST /api/jobs/<id>/end`).

`wb jobs` lists them per computer (`--all`: the last 100 that finished).

- **Which computer:** the one it runs on, by its name. On the cloud board it's the name of the device whose token reported it (`wb`, `wb mcp`'s relay and the app all use this computer's).
- **When it should end:** what the reporter said (`--eta`); else from its progress (the time so far divided by how far it is, once it's past 2%); else from the last three times the same job (title, computer and project) finished done, the middle one of their times; else the board doesn't say.
- **No word for 10 minutes:** a job says it's alive with every report. One that's still running with nothing from it for 10 minutes shows "no word for 12 min". After 24 hours of silence it leaves the running list. A new report brings it back. Only the reporter knows how it ended.
- **Kept:** finished jobs go after 14 days, with the board's daily tidy. They travel with the board: to the cloud board and back, and in an export.

### GitHub runs

The Jobs page also lists each project's GitHub Actions runs, including which project has a CI run, a build or a release going on GitHub, how far it is and when it should end, then what finished in the last day (✓ done, ✗ failed). Nobody reports them: the board reads them itself, and only reads (it never starts, cancels or reruns one). `wb jobs` lists them after the computers.

- **Which projects:** those whose folder's `origin` is on GitHub. It needs `gh`, signed in (`gh auth login`), on a computer that has the folder. On the cloud board that's a computer whose helper is online. Without `gh`, signed out, or with a repository `gh` can't read, the project shows no runs and the page says why in one quiet line.
- **How often:** a project is read again 30 seconds after its last read while one of its runs is queued or going, and 5 minutes after it otherwise, so an idle board doesn't keep asking GitHub. The page shows the last read while a new one goes behind it.
- **How far:** for a running run, the steps its jobs have done out of all their steps, and the step it's on (the 6 newest running runs of a project).
- **When it should end:** its start plus the middle time of the last five runs of the same workflow that finished done; with none of those, from how far it is (once past 5 %); else the board doesn't say.
- **Its item:** a run whose title or branch names an item (`wb-xxxx`) shows it.

## Agents the board starts

Answering a decision hands it back to the agent, but nothing runs until someone opens a session and types "Do wb-xxxx". The board knows the project's folder and the item, so it can start the agent itself. **It's off until you turn it on** in Settings → Agents, which also picks **the agent the board starts**: Codex (the default), Claude Code or DeepSeek Harness. A Claude Code run is a session on your account: **it uses your plan's limits (or API credits) as any session does.** The cost the board shows for a Claude Code run ("$0.42 at API prices") is what its tokens come to at Claude API list prices, as the Usage page counts. On a subscription you don't pay it: it measures how much the run took.

### DeepSeek Harness

Run, Run with an agent, Answer & send, Explain this, Merge it, autopilot and Continue all use the agent picked in Settings → Agents. With **DeepSeek Harness**, a run is a `dsh --profile headless` session started through the workbench's `wb dsh` runner. The limits and the board's side (the item, its history, what the agent is told) are the same. Everything below about the model, effort, mode, permission prompts on the board, messages while it runs and Claude Desktop is Claude Code's. For DeepSeek Harness:

- **Sign-in and model:** `wb dsh` signs in with the DeepSeek account saved in DSH (headless mode ignores saved credentials by default; the runner restores them for that run). The model and effort come from DSH's own settings (DSH's Models page); the board's model, effort and mode don't go into a DSH run.
- **The board's tools:** it adds the workbench MCP server to that run, as `wb`, so the agent has the same `mcp__wb__…` tools.
- **What it may do:** DSH's workspace-write sandbox lets it change files under the folder it runs in (the project, or its worktree with `-w`). The runner grants it the repository's git folder so it can commit, and the main checkout for a merge run. Calls that need your approval can't be answered on the board: the board's permission prompts are Claude Code's.
- **Watching it:** the board shows what it says and each tool call as DSH reports them, and records the real DSH session, so Continue starts `wb dsh --resume …` in the same folder. A message to a running DSH run waits until it ends, then continues it; it doesn't reach it mid-run.
- **Cost:** a DSH run doesn't report a dollar cost. It counts towards the limits at once and per day, not the day's usage cap.
- **Claude Desktop:** Open in Claude Desktop, Move to Claude Desktop and the resume command are Claude Code's; a DSH session isn't one. Its continue command for a terminal is `wb continue <run> "…"`.
- **The command:** `wb dsh --session-id new -w`, editable in Settings → Agents, with Test the command. `--session-id new` is only a placeholder the board turns into `--resume "$WB_RESUME"` for Continue; DSH makes its own session, which the board records when it reports it. It needs DeepSeek Harness installed and signed in on that computer. From a terminal: `wb dsh "fix the tests"`, `wb dsh --resume <session> "carry on"`, and `-w` for a worktree.

### Starting one

- **Run**, on an agent's to-do (on its card and in the item): the board starts `claude -p` headless in the project's folder, told to read the item with `get_item`, `start_item` it, do it by the project's own rules, and `finish_item` it or file what it needs from you and wait. Nobody watches it, so it puts questions on the board.
- **Run with an agent**, in one of your own tasks, bugs or ideas (and an agent's idea): the item becomes the agent's to-do (an idea becomes a task), with "Handed to an agent to work on" in its history, and Run starts on it. When the agent can't start, it stays yours. A check or a setup step is yours alone, and gets no such button. From a terminal: `wb run <ref> --take`.
- **Explain**, in every open item, yours or an agent's, whatever its state: an agent reads the item and the code it names, changes nothing, and writes what it is, where it stands and what it asks of you. What it writes goes on the item as a note, so it's there on the phone too. The item keeps its owner and status, and a failed explanation doesn't count as the item's work failing. Ask more with **Message Codex** or **Message agent**: the answer is a note as well. Not while an agent runs on the item (tell that one instead). It runs in the project's folder with the start command minus `-w`: it only reads, so it gets no worktree and leaves none behind. It counts towards the limits like any run. From a terminal: `wb run <ref> --explain`.
- **Codex** starts with GPT-6.3-Astra. Choose GPT-6.2-Sol for everyday coding or GPT-6-Luna for smaller tasks under Settings → Agents → Model, effort and access. An item can override all three. Sign in with `codex login` and keep `wb` on your PATH. The default `wb codex -w` uses a Git worktree in repositories, the project folder elsewhere, and read-only access for explanations. Codex uses your own plan and is outside the Claude spending cap. Messages resume the thread after the current turn ends.
  New runs use the local Codex app server. Look in recent chats on the computer running the agent, under the task title. A matching Codex project root is used when available. When the agent files a review, starts its reply with “Review needed” or reports a failed turn, Workbench prefixes the title with “Review ·” and requests an unread marker. Open the chat to inspect the result.
- **Which agent:** for Claude Code runs, the item's agent box has one line, "Which agent: board defaults (Opus · Auto)", that opens the model, the effort and the mode for that item's runs ([Model, effort and mode](#model-effort-and-mode)). It's there on every open item, before the first run too. With DeepSeek Harness picked, the line says so and there's nothing to choose: DSH's own settings decide.
- **Answer & send:** in an item that asks you something, tick **resume the agent** next to the answer (or the objection). Your answer, by a choice, ticks or your own words, then also starts the agent. When the agent can't start (off, a limit, no folder) nothing is answered, and you get the reason.
- **Merge it** is below.
- **Limits:** at most 1 at once and 5 a day unless changed, and optionally a day's usage: no new agent once today's runs come to that much at API prices, counted from their sessions as the Usage page does. A run already going isn't stopped. A day starts at the hour set in Settings → About.
- **Autopilot**, per project: below.
- **A paired phone starts agents too**, as this computer does, unless "From a paired phone too" is turned off in Settings → Agents; then it can only answer. Agents never start agents: there's no MCP tool for it, and `wb run` and `wb continue` refuse inside one.

### Autopilot

A switch in each project's header, off until you turn it on. While it's on, whenever a slot is free, the board starts an agent on the first item of the project's **Next up** that an agent can run: an agent's to-do (not an idea), waiting on nothing, with no run on it. It starts with the item's own model, effort and mode, and its history says "Agent started by autopilot (run #n)". One at a time per project: any run on the project (yours too) is its one. With one slot and several projects on, the project it started least lately goes first.

- **Within the limits:** at once, per day and a day's usage, as every run. And its own, in Settings → Agents → Limits: **Autopilot starts agents** any time (the default) or only in hours you pick (at night, 22:00–08:00, so the queue moves while you sleep), at your device's clock; and **Autopilot pauses when a tracker is** bad (the default), warn or bad, or never. The trackers that count are the project's own and the board-wide ones, such as your plan's usage; one that couldn't read doesn't.
- **It says why it waits**, in one line under the switch: "Paused: Storage · System at 90%", "Waits for its hours: 22:00–08:00", "Paused: 1 agent started today, the most per day", "Nothing in Next up an agent can run". The Agents place has one line, "Autopilot: Isokratis, Workbench", for the projects it's on for.
- **Retries are deliberate.** Autopilot skips a task after a stopped or failed run, including one you started yourself. If a command exits successfully but leaves the task open, the board marks the run **unfinished** and moves on to the next eligible task. Editing the task or explaining it leaves the pause in place. Start a fresh run, continue the session, or assign the task again.
- **Where it runs:** the board looks every 2 s, and the cloud board checks when its computer helper ticks (every minute while autopilot is on), and at once when you turn it on. Turning it on is allowed where starting agents is (this computer, a paired phone when Settings allows); `PUT /api/projects/<slug>/autopilot {"on": true}`.

### The agent session in the reader

While a run goes, its card says "agent running · 4 min", and the item's agent session (at the top of the reader while it runs, below the brief after) shows what it does as it comes:

- what it says, and each tool call in a line (with a small sign for edit, run, read, search and the board's tools); errors in red with what was refused; the result at the end. The last 12 show, with Show all. It follows the bottom unless you scrolled up.
- The header shows the run's state, duration, cost at API prices and worktree. Use the run selector to inspect an earlier run or trace which session it continued.
- the item's history gets a line when it starts and when it ends.

Above its buttons, one quiet line says what the item's runs start with ("Which agent: Opus · high · Auto", or "Which agent: board defaults (Auto)"): see [Model, effort and mode](#model-effort-and-mode).

Its buttons:

- **Stop** asks the computer to end the agent's process group. **Stop requested** means the board is still waiting for that computer to confirm the exit. It keeps the slot reserved and refuses new runs and permission requests in the meantime. If the computer is offline, reconnect Workbench there. The stop request survives a restart.
- **Move to Claude Desktop** (while it runs, once its session is known): the agent stops here and carries on in Claude Desktop. See below.
- **Open in Claude Desktop:** see below.
- **Copy resume command:** `cd <folder> && claude --resume <session>`.
- **Continue:** carry on in the same session with your message. See below.
- **Restart:** a fresh session.

Choose a run in **Run history**, then **Message Codex** or **Message agent**. The reply box shows the selected run number. If another run is active, select that run to message it. **Start new session** starts fresh.

A follow-up asks for just what you wrote. For example, asking for before and after pictures leaves the task open. The agent should attach the pictures to the task and say if it could not. Workbench saves the reply in History. Ask explicitly to resume work when you want the agent to continue the task.

- Continue uses the original provider, computer and worktree, even after you change the default agent. For an older hidden Codex exec session, the first follow-up copies its history into an interactive chat. Continue from that new run to stay in the visible chat. If the checkout is missing, restore it on the original computer or start a fresh run. The item must still belong to the same project.
- You can follow up on a finished item. Wait for any live or stopping run on the session or task to end, and check the latest notes first. The new run's first event is your message. You can also use `wb continue <run> "message"`.
- **The command** for it is made from the start command below, word by word as the shell splits it and never inside quotes: `--session-id <id>` becomes `--resume "$WB_RESUME"` (before `-p`), and `-w` / `--worktree` with its name (and `--tmux`) go, since the session has its worktree. A command with more than one plain command in it (a pipe, `&&`, `;`, a redirection, `$(…)`) gets none made. Then the setting `agents.continue-command` has to be set, and when set it's used anyway.
- On the cloud board, a computer whose app is older than 0.5.0 can't continue a session: it says "Update the Workbench app on <computer> to continue sessions from the board."
- While the run still goes, the same box sends the message to it at once ([While it runs](#while-it-runs)).

### While it runs

Two things reach a Claude Code run before it ends (a DeepSeek Harness run has neither; its messages wait for it to end, see [DeepSeek Harness](#deepseek-harness)). Each is a flag the board puts at the end of the run's command, word by word as for the [model, effort and mode](#model-effort-and-mode), only when the command can take it; the run's line in the API says which (`live`: `ask`, `tell`).

**Permissions on the board** (Settings → Agents → "Ask me on the board when an agent needs a permission", on by default). A tool call its mode would refuse (Auto's checks blocking it, Accept edits on a command, Don't ask on anything not allowed) asks you instead:

- In its agent box, at the top of the Inbox ("wb-k3f9 wants to run Bash" with the command in full) and as a notification, with **Allow**, **Allow Bash for this run** (that tool, for the rest of the run) and **Deny**. A paired phone can answer: that's the point of it. It never allows a new command on a computer.
- **Nobody answering within 10 minutes is a no**, which is what the mode would have said anyway, and the run's later asks are a no at once: a run nobody watches waits once at most. Nothing is filed as an item. Your answer is a line in the item's history ("Allowed Bash: npm publish (run #12)").
- **How:** `--permission-prompt-tool mcp__wb__permission`. Claude Code calls the board's MCP tool `permission` with the tool's name and input, which waits for the answer and says allow (with the input as it came) or deny (with why). The tool is listed only to a run the board started (its `wb mcp` has `$WB_RUN`), so other sessions' tool lists stay the same size. Through `wb mcp`'s relay, it's asked on the cloud board and waited for in short polls.
- **The command takes it** in print mode (`-p`), with the board's server named `wb` in it (`--allowedTools mcp__wb`, as the default has), and no prompt tool or Bypass permissions of its own.

**Messages to a running agent.** "Tell the agent…" (the reply box's send to the agent tick) on a run that's going writes your message to its stdin: it's in the run's events as yours as soon as Claude Code reads it (after the tool call it's in), and in the history. Once the run has ended, the same box continues its session as above, so you needn't know which.

- **How:** `--input-format stream-json --replay-user-messages`. The run's stdin is a named pipe next to its log, read by a small feeder in the run's own shell, so it outlives the board (a restarted board opens it again) and nobody writing never holds the run up. Its prompt is the first line. When the agent's turn has ended and it has written nothing for 15 s, the board closes it, and Claude Code finishes as before (so a quick follow-up still lands live). Only Claude Code's own user message goes in, made from your words.
- **Queued messages** wait on the run if the command cannot accept input or the computer is offline. When the run finishes, the board continues its session with the queued messages combined. If it fails, stops or moves to Claude Desktop, the history keeps the messages and says they did not reach the agent. Once you request a stop, wait for confirmation before sending another message.
- **The command takes it** in print mode with `--output-format stream-json` and no `--input-format` of its own. Not on Windows (no named pipes there): a message waits for the run to end, as before. `agents.tell` false turns it off.
- On the cloud board it goes to the computer that runs it (the helper job `tell`). A computer with an older app runs its agents as before, and says "Update the Workbench app on <computer> …" when asked for more.

**Restart** starts a fresh session after a failed, stopped or unfinished run. If a separate agent holds an assignment, arrange a handoff and choose **Release assignment** in the item before starting again. A quiet session keeps its assignment until it finishes, waits or releases the task.

**Open in Claude Desktop:** a run is a headless Claude Code session, which Claude Desktop doesn't list by itself. Once a run has ended, its `claude://resume?session=<id>` link, opened on any computer with Claude Desktop (the cloud board's too), imports the session under the item's title and opens it, to read or carry on. An item whose `session` is a Claude Code session (a UUID) or a Desktop one (`local_<uuid>`, which `start_item` records) has the link too.

**Move to Claude Desktop** requests a stop and opens the session on this device once the computer confirms it has ended. If confirmation is delayed, select **Open in Claude Desktop** after the run stops. The board keeps the item's current status and records the move in its history. Desktop uses its own default mode.

### Model, effort and mode

Choose **Model**, **Effort** and **Access** under **Next Codex run** in a task. Changes apply to future runs, including replies, and **Use board defaults** removes those overrides. Astra supports Ultra and Persistent effort, Sol supports Ultra, and Luna supports levels through Max. The picker hides unsupported choices.

Codex starts with Workspace access. Read only restricts file changes. Full access lets unattended commands change files outside the project and requires a separate computer approval for a new cloud command. Explanations always use Read only. From the terminal use `--mode read-only`, `--mode workspace-write` or `--mode danger-full-access` on `wb run`.

A DeepSeek Harness run takes its model and effort from DSH's settings and its permissions from the flags in its command (see [DeepSeek Harness](#deepseek-harness)).

What a run starts with: Claude Code's `--model` (Fable, Opus, Sonnet, Haiku), `--effort` (low, medium, high, extra high, max) and `--permission-mode` (Auto, Accept edits, Plan only, Don't ask, Bypass permissions; no Manual, since nobody is there to answer).

- **Where it comes from**, first that says: `wb run <ref> --model opus --effort high --mode plan` (that run only), the item's own choice, Settings → Agents → **Agents start with**, else the command as it is. An untouched board runs its command unchanged.
- **The item's choice:** the line in its agent box opens three small selects; a change is saved at once and holds for every run on it from then on (Run, Answer & send, a restart, Continue and Merge it). "Board default" puts one back; "Claude Code's default" leaves the model or effort out. Bypass permissions is chosen only on the board on this computer.
- **How it gets in the command:** word by word as the shell splits it, never inside quotes: the flag's value is replaced where the command has it, or the flag goes in right after the program. A command with more than one plain command in it (a pipe, `&&`, `;`, …) can't take them: the run is refused, saying to set them in the command itself.
- **What a run used** shows on its line ("#12 · 5 min ago from this computer · Opus · high · Auto"), in `wb runs`, and the history's "Agent started" line when it differs from the command.
- **On the cloud board** the computer runs a command with a model, an effort or a mode other than Bypass permissions put in the command it allowed, without a new OK. Bypass permissions is a command of its own there, which waits for a yes on the computer.

**Tools it was refused:** a run counts the tool calls its permissions refused ("Edit ×4, Bash ×6"). The item and the run's end line in the history say so, and its card shows "agent refused tools" for two days.

**Nothing left parked:** an item a run leaves doing, or waiting on nothing, goes back to to-do with a line saying so. One waiting on an item (a check, a decision for you) stays waiting and comes back when that's dealt with.

### The start command

A setting: `claude -p "$WB_PROMPT" --output-format stream-json --verbose --permission-mode auto --allowedTools mcp__wb -w --session-id "$WB_SESSION" --name "$WB_TITLE"`, run with bash and your shell's PATH.

- `auto` lets the agent edit files and run commands, with Claude Code's own checks refusing what looks risky (nothing is asked: nobody watches). The board's tools are always allowed. A model, effort or other mode from Settings or the item goes into it as above.
- `-w` puts it in a git worktree of its own on a new branch (`.claude/worktrees/` in the project), so your checkout isn't touched. The prompt tells it to commit there, name the branch when it finishes, and merge only if the project's rules say so.
- For less, `--permission-mode dontAsk` allows only what your Claude Code settings already allow (`permissions.allow` in `~/.claude/settings.json` and the project's `.claude/settings.json`). `--max-budget-usd 5` caps one run.
- The cloud board's computer helper asks for an OK on the computer before it runs a new command ([cloud.md](cloud.md)).
- **Test the command** asks the program for its version and its flags only: no agent starts. Settings → Agents shows what the agent is told.

**With DeepSeek Harness picked**, the setting is `wb dsh --session-id new -w` instead (Settings → Agents shows it when that agent is picked). It runs the same way from bash, with the same variables and the board's tools; `wb dsh` handles the DSH command line, the saved sign-in, the worktree and the translation of DSH's events. `--session-id new` is only what makes the Continue command (`--resume "$WB_RESUME"`); DSH reports its own session, which the board records.

**It outlives the board:** a run is its own process, writing to a log the board reads every 2 s. A restarted board picks the run up again. A run whose process is gone (the computer restarted, it was killed) is closed as failed.

**From a terminal:** `wb run <ref>` (`--model`, `--effort`, `--mode` for that run; `default` for Claude Code's own model or effort), `wb land <ref>` (Merge it), `wb runs` (also closes runs that ended while the board was off), `wb continue <run> "message"`, `wb stop <run>`. `wb show` and `get_item` show the item's latest run.

## The landing desk

Finish the task when the work is complete, including on an unmerged branch. Record the branch, commit, intended target, checks and remaining risks. The [handoff fields](#picking-up-work-and-handing-it-back) let the board check delivery independently. When a merge or CI is the only thing left, use **Done**. A failed check that needs further work can still block a task.

**Delivery** groups items by project and branch. For the last 60 days of finished work it checks the project's default branch, independently of the current checkout. A different recorded merge target stays unverified. For a retained branch, Git can confirm ancestry, or confirm that every patch is covered when a commit names the task. A recorded revision must belong to that branch.

A merged pull request can confirm a squash merge when the source branch, target, head revision and merge time match. A new commit on the branch invalidates an older pull request as proof. A deleted branch needs a recorded revision that Git can trace into the target or match to the merged pull request. A mention, a previous landing note or another task on the same deleted branch cannot confirm delivery.

**Delivery unconfirmed** lists missing branches from the last 14 days. Check the history and ask the agent where the work went. A missing branch can also mean the computer has yet to fetch it. For available branches, inspect the commits, file changes and potential conflicts before starting a merge. The conflict check uses a temporary object directory.

On the cloud board, an online computer reads Git from the project folder. Agents shows when the computer checked Git and flags stale or missing results. An offline snapshot cannot confirm delivery. The board also checks finished work once a day and records verified commits in the item's history.

## Merge it

**Merge it**, on a finished item under Waiting to be merged (`wb land <ref>`), starts a board run whose job is to land that item's branch. It's a run like Run's, with the same limits, command and computer helper, recorded on the item as a run of kind `land`, and the history says "Agent merging <branch> into <main> (run #n, from …)".

- Start a merge on finished work with a branch and no active run. Refresh stale Git status first. Check that the recorded target matches the default branch.
- One merge per branch: refused while an agent is merging that branch for another item on it. Refused too while another agent item on the branch is still open or has an agent on it, since a merge would land half-done work: the board says which ('"…" on this branch is still in to-do: finish it first').
- The agent is told to read the item and the branch's other finished items, name them all in the merge commit or the pull request, merge the branch into the main branch the way the project's own rules say (its CLAUDE.md or AGENTS.md: some projects merge locally, some open a pull request), run the project's checks, never force-push, add a note saying what landed where, and, when it can't, file what it needs from you as its own item.
- The item stays done. A failed or stopped merge run appears in **Needs attention** with a retry action.
- **Git state** is read per project (unmerged branches, worktrees, commits and pull requests that name items), at most every 30 s (90 s for the ones that ask `gh`). On the cloud board it's what the computer helper last sent, and the Agents place says when that's old or missing.
