# Workbench

One board for every project: the work agents are doing or will do, and the decisions, checks and reviews that wait on Konstantinos (Inbox, Agents, Projects).
A Bun server with SQLite and no runtime dependencies; the Blood Browser desktop is optional. See README.md and docs/.

## Blood development

Use Blood 0.0.28. Before editing Blood code or its build scripts, read the official
`blood` skill at `~/.blood/default/share/skill/SKILL.md` or the matching toolchain's
`share/skill/SKILL.md`. Before adding a helper, search with `blood pkg search <keyword>`
and `blood map --sig 'std.*<keyword>*'`. Run `blood test` while editing. Finish with
`blood check`, `blood lint` and a build of each affected binary.

Run `bun run test:blood` for the native desktop and usage scanner. For the browser,
run `bun run build:browser && bun run test:browser` so checks include generated routes
and the native bindings in the staged packages.

<!-- workbench rules v10: kept by `wb integrate`; run it again to update. Project notes go outside these markers. -->
## Open work lives on the workbench

Konstantinos tracks open work across projects on one board. This project is `workbench` there. Use `wb open` for the board, the `wb` command or the Workbench MCP tools for agent work. Keep tasks, bugs, ideas and requests on the board. Never keep a second list in Markdown.

- **Read the brief.** When a prompt names an item, first use `wb show <ref>` (get_item). Read the body, notes and pictures. Record any answer or result from Konstantinos word for word with `wb note` (add_note) before acting on it.
- **Claim the task.** Use `wb start <ref> --branch <branch>` (start_item). File new work first with `wb add "…"` (add_item). When asked to pick the next task, use `wb next --claim` (start_item with ref "next"). Read the returned brief. Keep the attempt for writes, especially without a linked session (`--attempt` or MCP `attempt`). If another agent holds it, arrange a handoff. Never reopen or take over work implicitly.
- **Keep the original task.** Record run, sandbox and permission failures with `wb note <ref> "what passed, what failed, next step"` (add_note). Every item is independent. Never use one item to block another. File decisions and checks separately and keep the original task available.
- **Finish and verify.** Use `wb done <ref> "what changed"` (finish_item). Include the branch, revision, merge target, verification and remaining risks where known. Finished work on an unmerged branch is done too. Name the branch so the board can check delivery. Never leave completed work in doing or waiting for a merge, a pull request or CI.
- **Decide what you can.** First read `wb rulings` (list_rulings) and follow them. Ask about money, accounts, stores, irreversible actions or what the product should be. Record a decision only when Konstantinos has given an answer. Turn a draft of a human ruling into one clear line with `wb rule <id> "…"` (update_ruling).
- **Ask clearly.** Read `wb guide` before your first request. Give your recommendation and why. Use one decision for related questions (`--pick many`). Consequential or uncertain decisions need explicit answers. Only low-risk reversible choices may use `--approval routine` for timed defaults. Use a check for numbered steps with expected results, setup for exact clicks and what to copy back, and a notice for what changed. Reviews and notices close after the usual wait. Write for a phone, in plain words with all needed information in the body. Use `--goal` for the goal it serves.
- **Attach evidence.** Anything on screen gets a screenshot on its item with `wb image add <ref> shot.png "what to look at"` (attach_image). Keep the file out of the repo.
- **Jobs only for long local commands with a clear finish** (builds, test suites, training). Run servers, previews, watchers and quick checks directly. Close manual reports on every exit. Use `wb job run "what it is" -- <command>` (job) so the board shows where it runs and when it ends.
- **Item refs** go in brackets at the end of commit titles and PR titles. Keep refs out of code and committed docs. A pull request number is never an item ref.
- **No wb and no MCP server?** End your report with a "For the workbench" list of what to add, start, finish or ask, and Konstantinos files it.
<!-- /workbench rules -->
