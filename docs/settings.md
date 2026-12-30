# Settings

Open **Settings** in the sidebar, or **More → Settings** on a phone. Choose a page from the directory. On smaller screens, tap a category to see its pages. **All settings** takes you back to the directory. **Board** returns you to the screen you came from.

Press **/** or use **Search settings** to find a control. You can change it in the results or open its page by selecting the heading. Changes save automatically. **Reset** restores the default.

Each page has its own address. You can bookmark `#settings/agents/limits` for run limits or `#settings/notify/quiet` for quiet hours. Old links such as `#settings/appearance`, `#settings/updates` and `#settings/health` still work.

**Appearance** and **Notifications** apply to the current browser or app. A paired phone on the local network has these two categories. Cloud members can also open **Workspace → People** to manage their own devices.

## Workspace

**Profile and workday** lets the owner set the name that the board, agents and `wb` use for them. The account ID stays the same. **Start of workday** sets the hour when daily run and usage limits reset. The default is 05:00.

**People** lists everyone on the board and their devices. The owner can invite someone by link, choose which organizations they can see and give them member or guest access. An invite works for one device and expires after seven days. Use **New link** if it expires.

Use **Pair a phone** on a local board or **Add a device** on a cloud board. Choose whose device it is, then scan the QR code or use the pairing link. On a cloud board, **This device** identifies the current connection. You can remove other devices without signing yourself out. See [From the phone](board.md#from-the-phone) and [cloud boards](cloud.md).

## Appearance

Choose **Classic**, **Tide**, **Dune** or **Iris**. The preview updates immediately. **Color mode** lets you choose Light or Dark for any theme, or follow your device with System. Workbench remembers both choices and updates other tabs in the same browser. Reports opened on the board receive the theme colors.

**Show key hints** displays shortcuts next to buttons. Shortcuts work even when hidden. Open **Keyboard shortcuts** for the full list. The desktop app also has a **Zoom** control.

Under **Startup**, choose **Forget it** to clear the local copy of your board. Workbench uses this copy to open faster and refreshes it when it connects. The copy expires after 14 days and excludes the vault, usage and data sources.

## Projects

**Workspace → Projects** lists projects in sidebar order, grouped by organization. Personal projects come last.

- **Add project:** a folder, a name and a slug. Git repositories next to your projects (and in `~/Projects`) that aren't on the board yet are offered with one click. The folder must exist.
- **Edit** (the pencil): name, folder (when a repo moves) and logo (a file in the repo; empty looks for one). The slug can't change, because items, reports and links point at it. Under the folder, where the project is on each computer when that's somewhere else: empty, the computer finds its own, shown in grey ([Project folders per computer](board.md#project-folders-per-computer)).
- **Order:** the arrows on each row, within its group.
- **Archive:** a finished project leaves the nav and "All" (its items, reports, links and repository), and its trackers stop reading by themselves. Search still finds its items and reports, and its secrets stay in the vault. It waits under "Archived", where Unarchive brings it back. So does any new open item for it, so new work never goes somewhere nobody looks. From a terminal: `wb project <slug> --archive` / `--unarchive`.
- **Remove:** only for a project nothing points at (no items, reports, links, secrets, trackers or data sources). Its folder isn't touched.
- **Agent rules:** each project's rules as up to date, out of date, by hand or missing, with a button that copies the prompt ([agents.md](agents.md#setting-a-project-up-for-agents)).

Project changes are accepted only from the board's own page on this computer: a project's folder decides where git and tracker commands run.

## Organizations

On this computer only, like Projects. Your own projects and the organizations you work for, on one board, as on GitHub. A project is in one organization or in none (**Personal**).

- **New organization:** a name (up to 60 characters). Its slug comes from the name (Acme Press: `acme-press`) and never changes.
- **A card per organization:** its name with **Rename**, its projects each with **Move to…** (another organization, or Personal), **Add projects…** (from Personal), the arrows that order the organizations, and **Remove**, which asks first: its projects go back to Personal, nothing else changes.
- **People,** in each card: the members who see it, each with their devices; **Add a member…** gives it to one, **×** takes it away. You (the owner) see every organization; a member sees only the ones they're given, and never Personal, whose card says only you see it.
- **Personal:** the projects in no organization, each with **Move to…**.
- From a terminal: `wb org`, `wb org add "Name"`, `wb org rename <org> "Name"`, `wb org remove <org>`, `wb org move <project> <org|personal>`.

Boards made before organizations had one name for the whole board (Settings → About → You → Organization). The update makes that name an organization, with no projects in it yet, and the field is gone.

## Agents

**Requests and deadlines** controls how many requests agents can send and how long they wait for you.

- **Open requests per project:** how many open decisions, reviews, checks and setup steps from agents a project takes (default 20; 0: no cap). See [Asks that don't block](board.md#asks-that-dont-block).
- **Apply defaults after:** how many days an ask with a default waits when the agent gives no date (default 3; 0: only on a date the agent gives).
- **Agents may ask for secrets** (on by default): through the vault's password window. Off, every request is refused.
- **Default assignments**: for each kind, whether a new item goes to you or to an agent when nobody says (on New, from `add_item`, from `wb add` and `wb import`). By default decisions, setup, checks, reviews and notices go to you; bugs, tasks and ideas to agents. Items already on the board stay with whoever has them.
- **Starting agents** lets you choose Codex, Claude Code or DeepSeek Harness, enable runs and allow phone access.
- **Model, effort and access** sets the board defaults. Each task has its own overrides. Codex uses Workspace by default. Read only allows inspection. Full access allows unattended commands and changes outside the project. A new Full access command from the cloud board needs approval on the computer that runs it. Explanations stay read-only. DeepSeek Harness uses its own settings.
- **Run limits** caps simultaneous runs, daily starts and daily usage. The defaults are one run at a time, five per day and no spending cap.
- **Autopilot** sets the hours when agents can start automatically and which tracker warnings pause them.
- **Launch command** lets you edit and test the command and read the agent instructions. See [Agents the board starts](agents.md#agents-the-board-starts) and [DeepSeek Harness](agents.md#deepseek-harness).

## Notifications

**Delivery** shows whether your browser allows notifications. Use the bell in the sidebar to turn them on or off. Browsers block notifications over plain HTTP on your local network.

- **Activity alerts:** a switch each for something new that needs you, an agent finished, an agent got stuck, an agent can carry on, reports added or updated, and trackers that start to warn, turn bad or stop reading. "Everything" and "Needs attention" (needs you and stuck agents) set them in one click.
- **Quiet hours:** from and until (22:00 to 08:00 by default; an end earlier than the start means the next morning), and optionally all weekend. Nothing pops up meanwhile. When quiet hours end, one notification sums up what happened ("While you were away: 3 things need you · 1 finished by an agent"), unless you're already looking at the board.
- **Send a test notification** shows one right away.

## Data

Local boards save backup files. On a cloud board, Cloudflare keeps 30 days of changes and the database compacts itself. Use **Export** to keep a separate copy.

- **Backups:** every backup, newest first, with its date, age and size, the total and the folder, and how many to keep (1–90, default 14: the nightly backup, "Back up now" and `wb backup` all keep that many). **Download** saves one. The board can't swap its own database while it runs, so **Restore** shows the commands for this computer: stop the board, keep the current database next to it, copy the backup over it, remove the WAL files, start it again. Anything changed since that backup is lost.
- **Export everything:** one file, the same as `wb export`, a row per line: everything on the board, the vault still encrypted ([board.md](board.md#your-data) has what's in it and how to import it).
- **Database:** its size, the counts behind it, and **Compact**, which gives back the room removed things left behind.
- **Retention:** report versions kept per report (0 = all, the default; the latest always stays), readings kept per tracker (100–10000, default 2000), and done or dropped items removed with their notes N days after they close (0 = never, the default; else 30–3650). Each row says what it would remove right now. Workbench checks these limits daily. If a change would delete anything immediately, it asks you first.

## Privacy and access

- **Board access** shows who can reach the board and what they can do.
- **Vault:** whether it's set up, how many secrets it holds, when the password was last set. **Change password** unlocks the vault, then asks for the new password and encrypts every secret again. **Lock the vault after** (1–60 idle minutes, default 5) and **Hide revealed secrets after** (5–120 seconds, default 20) apply at the vault's next timer. For a forgotten password, `wb vault reset --yes` deletes the vault and every secret in it.
- **Report sharing** (local boards only): **Maximum link duration** (1, 2, 4, 8, 12 or 24 hours, counting extensions; default 8) and **Default link duration** (default 1, never more than the longest). Lowering the longest doesn't cut a running link short; it just can't be extended past it. **Live links** lists every report shared right now with its link (Copy, Open), when it ends, **Extend by 1 hour** and **Stop**, plus **Stop all**.
- **Shared board** (a board on this computer only): **Join a shared board** takes the pairing link a device on a cloud board shows, and this computer uses that board from its next start ([cloud.md](cloud.md)).
- **Data sources:** every project's sources (name, project, base URL, read-only or read and write, header names but never values) and whether the key file exists. Remove one with `wb unsource <name> --project <slug>`.

## About

- **Setup guide** (local boards only): the guide's steps, each with what its check finds right now, a button into the guide at that step, and whether "Finish setting up" shows on the Inbox.
  - Each step is checked, not assumed: agents count once an MCP client has called the board, not merely when Claude Code has the server. It opens by itself once, on a board with no projects or fewer than 10 items.
- **Updates** shows your installed version. On a local board you can check for releases.
  - **In the app:** its version and how it's installed, **Check now**, **Check automatically** (at launch and every 6 hours), the skipped version with **Stop skipping**, and the board server's version, with how to update it when it differs from the app's.
  - **In a browser:** this board's version, **Check now**, and **Check for new releases once a day** (off by default: the board doesn't go online by itself). A newer release shows next to New with its notes, **Later**, **Skip this version**, and the update commands: `git pull` and a restart, or the new standalone server.
- **Health** checks the tools on this computer when you open About. Choose **Check again** to refresh the results. Each line says what the board uses it for, whether it works, and the command that fixes it when it doesn't.
  - **Tools:** **git** (repository state, commits on items), **GitHub CLI** (pull requests on items; signed in, with the `user` scope for a GitHub Actions tracker), **cloudflared** (sharing a report), **EAS CLI** (only with an EAS builds tracker). They're looked up on your shell's PATH, so the board finds what your terminal finds even as a service.
  - **Backups** (the newest one's age), **trackers** that can't read, **project folders** that are gone or aren't git repositories, and the **data sources key**.
  - **Agents (MCP):** whether Claude Code has the workbench's MCP server, and both `claude mcp add` commands to copy.
  - **Phone:** whether the board listens on the network, its addresses, how many phones are paired. When it doesn't, how to turn it on (for the user service: add `--lan` to its `ExecStart`).
  - **Start on login:** whether the user service is installed, enabled and running, with the unit and commands to install it, or to restart it.
  - **This board:** port, how long it's been running, Bun's version, where the database and backups are.
