# Helmx

**English** · [简体中文](README.zh-CN.md)

Helmx is a durable microkernel personal assistant and deterministic multi-agent orchestration platform that runs on your own machines. A single Hub keeps conversation history, skills, memory, and task records in one place, while coding agents work in the repositories and remote hosts you choose via the Web console, `helmx` CLI, HTTP API, or external chat channels.

## Quick start and zero-touch operations

Requires Node.js 24.12+ (and Git on machines where agents use isolated worktrees):

```bash
npm install -g @helmx/cli
helmx start
```

Open <http://127.0.0.1:3202>, set your master password, add provider keys in **Models & Credentials Center**, and choose a default model.

- **Background & boot services**: Run `helmx start -d` for background mode (`helmx stop` / `helmx restart`), or `helmx service install` to register a supervised OS login service (`launchd` / `systemd --user` / `schtasks`, with Linux `linger` auto-enable).
- **Silent Hub updates & rollback**: npm-managed Hubs silently download, verify, and stage new releases in the background without interrupting active turns. Click **Switch now** in **Conversation overview** (`helmx update` in terminal) to restart onto the staged release, with automatic rollback on boot failure and an offline **Version & updates** changelog.

## What it looks like in practice

Each walkthrough gives the exact clicks and prompts, plus a result you can check. All 12 are in [Scenarios (Chinese)](docs/scenarios/README.md).

- **CI fails overnight; a verified fix is waiting for you in the morning**: on failure the agent reads the logs, fixes in an isolated worktree, runs the tests, and stops on a card for your approval before pushing. [Walkthrough (Chinese)](docs/scenarios/ci-autofix.md)
- **A two-hour debugging session, reusable next week in another repo**: `/capture` turns the thread into a note with a link back, and a one-line memory reminder means the agent finds it itself next time. [Walkthrough (Chinese)](docs/scenarios/notes-knowledge-loop.md)
- **Review the plan before letting go**: `Ctrl+.` enters read-only Plan mode so you can edit and approve the approach; writers and a reviewer work in separate worktrees, and you only review the diff and say where to merge. [Walkthrough (Chinese)](docs/scenarios/plan-swarm-merge.md)

## Daily conversation and workbench ergonomics

- **[Reply predictions](docs/plugins/follow-up.md).** The latest reply can show up to two messages you might send next. Select one to put it in your draft.
- **Revisit long conversations.** Scroll up to load earlier exchanges. Select a question or the opening line of a reply in **Outline** to jump directly there. Expand a run to fetch its steps.
- **Steer, queue, recall, and fork**: Press `Enter` while the agent is working to steer at the next step boundary, or `⌘/Ctrl+Enter` to queue a follow-up for after the turn. Press `↑` on an empty first line to withdraw a queued message or edit and resend history; fork a new thread from any message or turn.
- **In-place retry & structured input**: Failed turns show **Retry** to resume in place without losing completed work (`helmx conversations continue`). Agents can ask up to 4 structured questions via `ask_user` cards (`single_select` / `multi_select` / `text` / `confirm`) without breaking flow.
- **Edit by line range** with a version from `read` (`editable: true`). The agent can insert, delete, or replace several ranges in one file. If the file changes first, Helmx rejects the batch and shows the current context. [File editing (Chinese)](docs/architecture/envfabric.md#版本化文件编辑)
- **Inspection & navigation**: Jump through long conversations with **Outline**, preview cross-worktree files and diffs inline, zoom images and Mermaid diagrams in a fullscreen lightbox, choose **Copy final reply** or **Copy full response**, and browse folders across any node with **Browse** (`helmx nodes dirs`).
- **Quick previews**. Tools, files, artifacts and changes open in a centered dialog on desktop or a bottom sheet on mobile. Expand a reader to full screen and restore it in place. On mobile you can also collapse it briefly and resume reading. Files and artifacts offer **Open in workbench**.
- **[Main tabs and Workbench](docs/guides/daily-conversation.md#主标签与工作台)**. Use the Workbench to review changes, steps, artifacts, plans, Swarm and workflows. It opens on the right on wide screens and as an overlay on narrow screens. Pin multiple tabs, resize, maximize or collapse the Workbench, and move conversations and pages between it and the main tab bar. Each main tab remembers its own Workbench. Lock it to keep the source tab’s Workbench in view as you switch tabs. Unlock it to restore the current tab’s Workbench.
- **Activity and tabs**. Press `Alt+Shift+A` on desktop to preview tasks and mark several as read in the Omnibox’s **Activity** list. On mobile, switch between **Activity** and **Open**. Tabs are categorized automatically. Close a whole category at once, or press `Alt+Shift+T` to reopen the last closed main tab.
- **Model selection**. Press `Ctrl+L` to choose a **Session** model or a **Temp** override for the next message, or use a shared `tier/<id>` model tier.
- **New topic**. Each window has one unsent topic. Switching projects keeps your text in the same tab. Closing the tab or refreshing the page discards it. Helmx creates the conversation when you send the first message.
- **My assistant** opens the most recently updated eligible `@assistant` chat in Personal Space, or a new draft there. **Related → Global** shows progress and outstanding requests.
- **[Conversation collaboration](docs/plugins/collaboration.md)**. Select text or open **+** in the composer. **Quick question** sends your draft to a temporary conversation. **Discuss separately** opens a draft for review. Choose a new or existing conversation and bring conclusions back. To delegate work, ask in the current chat. The assistant includes the relevant context and acceptance criteria. Use **Related → History** to check results or hand work off.
- **[Projects](docs/plugins/projects.md)**. Every conversation belongs to one project. Start in Personal Space (`personal`) or choose another project with its own instructions, resources and optional workspaces. Moving a conversation brings its history into the destination’s search results and keeps its execution environment. **All conversations** spans projects.
- **Sidebar organization, Omnibox preview & mobile bottom bar**. Pin topics, rename inline (`F2`/double-click), locate the active topic, and open **Preferences** from the sidebar's **More tools** menu or under **Settings** on mobile to adjust theme, density, text size, language, and background notifications. In `⌘/Ctrl+K` Omnibox, match Chinese pinyin/initials, press `Alt+P` to preview files/threads inline, and trigger quick rename or undoable archive. On screens up to 860 px wide, tap **Tabs** to the left of **New** in the bottom bar (**Chats · Tabs · New · Apps · Settings**) to see **Open** in the compact tab switcher and switch or close tabs. Tap **New** to start a conversation or, with Notes enabled, create a note from any page. When the keyboard hides the bar, use the tab count at the top to open the same switcher. Tap **Chats** to open the drawer without leaving the current page. Select **Conversation overview** to manage all chats.
- **Long tasks & artifact search**: Shell commands support up to 30-minute timeouts (2 minutes default), with oversized output spilling to searchable artifacts (`read_artifact` keyword jump and 32 KiB pages).
- **Keyboard-first, no mouse**: `F6` / `Shift+F6` cycles focus between the sidebar, main area, and Workbench; lists and card grids rove with the arrow keys; `Esc` exits one layer at a time, and `F6` always gets you out of a terminal. Press `⌘/` for the shortcut catalog that follows the current page.

| Shortcut / Command | Action |
| --- | --- |
| `⌘K` / `Ctrl+K` (`helmx omnibox search`) | Global search across messages, workspace files, pages, commands, and `Alt+P` preview |
| `⌘⇧O` / `Ctrl+Shift+O` | Start new topic (press again on standby to switch profile) |
| `Alt+↑` / `Alt+↓` | Jump to the previous / next conversation with focus back in the composer |
| `F6` / `Shift+F6` | Cycle focus forward or backward between the sidebar, main area and Workbench |
| `Alt+[` / `Alt+]`, `Alt+W`, `Alt+Shift+T` | Switch tabs, close the focused tab, reopen the last closed main tab |
| `Ctrl+.` / `/plan` | Enter read-only Plan mode |
| `Ctrl+Shift+/` / `/btw <q>` | Open a temporary forked side thread in the Workbench without polluting history (promote or discard anytime) |
| `Ctrl+L` / `⌘J` (`Ctrl+J`) | Switch model or toggle the Workbench |
| `↑` (empty draft) / `Esc × 2` | Recall queued message or edit history / Abort running turn |
| `⌘/` / `Ctrl+/` | Open full keyboard shortcuts catalog |

[Daily conversation guide (Chinese)](docs/guides/daily-conversation.md) · [Keyboard-first guide (Chinese)](docs/guides/keyboard-first.md) · [Omnibox & navigation (Chinese)](docs/conventions/web-navigation.md)

## Plan first, then execute

Press `Ctrl+.` or type `/plan` to switch a top-level conversation into read-only exploration. The agent inspects files, runs read-only commands (including read-only `run_action` queries), asks clarifying questions, and drafts an editable plan in the **Plan** panel. Approving the plan archives `plan-v<N>.md`, restores write tools, and optionally restarts in a clean context or switches to a dedicated execution model. [Plan mode (Chinese)](docs/plugins/plan.md)

**Hand a thread to another role**: `/handoff [@<profileId>] <goal>` hands the current thread to a new top-level session of that role; the role defaults to the current profile. With an explicit goal the assistant drafts an editable opening around that goal, with entry citations back to this thread, and creates the session only after you confirm or edit it; an existing plan enters as a goal-filtered excerpt rather than being copied whole. Without a goal, the current plan or a neutral excerpt of recent turns passes straight through with no model call. The draft is a model-written summary of a bounded slice of the thread — review it before confirming.

## Multi-agent orchestration: Swarm and workflows

- **Swarm peer board (`/skill:swarm`)**: Split open-ended work across named peers on a shared `#seq` blackboard. Writers work in isolated Git worktrees while read-only verifiers inspect diffs and request fixes directly on the board (`wake: true/false`), waking the coordinator only on blockers or final handoffs. [Swarm guide (Chinese)](docs/getting-started/orchestration-guide.md) · [Swarm manual (Chinese)](docs/plugins/swarm.md)
- **Deterministic JavaScript workflows**: Capture repeatable pipelines with `parallel`, `phase`, `agent`, `goal`, and `gate` test verification. Every call is journaled so interrupted runs or Hub restarts resume cleanly without re-running completed non-idempotent steps. [First workflow (Chinese)](docs/getting-started/first-workflow.md) · [Workflow DSL (Chinese)](docs/workflows/dsl-guide.md)

| When you need to... | Use |
| --- | --- |
| Research safely and review an editable plan first | Plan mode (`Ctrl+.` / `/plan`) |
| Hand this thread to another role, with the goal reviewed before a session is created | `/handoff [@<profileId>] <goal>` ([Plan mode](docs/plugins/plan.md)) |
| Make an isolated code change right in this conversation (no subagent) | `worktree_attach_current` ([Managed worktrees](docs/plugins/worktree.md)) |
| Keep planning and review in this chat while one assistant implements the change | [`/skill:lead`](docs/plugins/workflow.md#lead) |
| Delegate one bounded task to an isolated assistant | `subagent` ([Workflow manual](docs/plugins/workflow.md)) |
| Coordinate peers with back-and-forth review & handoffs | Swarm (`/skill:swarm`) |
| Use external ACP coding CLIs (`claude-agent-acp`, `codex-acp`, `agy`, `grok`, custom) in chat, worktrees, or Swarm | `model: "acp/<id>/<modelId>"` ([External ACP Agents](docs/plugins/acp.md)) |
| Run a repeatable pipeline with test gates & resume | `@` workflow in chat or `helmx workflows run` ([Workflow manual](docs/plugins/workflow.md)) |
| Run a workflow preset or notify a conversation on a schedule or inbound HTTP event | Cron & Webhooks ([Triggers](docs/plugins/triggers.md)) |

## Cross-machine execution without inbound SSH

For [AI-assisted enrollment](docs/getting-started/installation.md#让-ai-办理接入), run `helmx-node prepare <nodeId> --hub <url> --json` on the target device and give the output to Helmx. The token stays on that device. Once registered, run `helmx-node service install`.

Install `@helmx/node` on any Linux, macOS, or Windows machine and enroll it with a one-time token (`helmx nodes issue <nodeId>`):

```bash
npm install -g @helmx/node
helmx-node service install --hub 'https://hub.example.com' --token '<nodeId>:<secret>'
```

Nodes open outbound connections to the Hub—no inbound SSH required. Bind conversations or project workspaces to any node, launch persistent interactive **Terminals** (isolated `tmux` on POSIX nodes or native `psmux` on Windows nodes for shells, `agy`, `claude`, `codex`, and custom CLI presets—surviving browser disconnects, Hub restarts, and node upgrades), expose remote services via persistent **Port Forwarding** rules or `helmx nodes forward`, and let nodes auto-upgrade with the Hub after stability dwell checks and bounded retries (`helmx nodes retry-upgrade <nodeId>`). [Installation & nodes (Chinese)](docs/getting-started/installation.md) · [Persistent terminals (Chinese)](docs/plugins/terminal.md) · [Remote nodes & ops (Chinese)](docs/guides/remote-nodes-and-ops.md)

## Profiles, Skills, and long-term Memory

- **Profiles** define instructions, model preferences, skills, starter prompts and access limits. Attach files and references to a profile. Switching profiles keeps the current project, node and working directory.
- **Cross-node Skills & unified `@` Context References**: Resolve skills in order from managed skills, to project skills (`.helmx/skills` and `.agents/skills` within the Git checkout), to the execution node and Hub; type `@` in any composer to pick cross-profile mentions, workspace files (`core:workspace`), or plugin-backed context references (`helmx.context-resolver`) as structured capsules (`helmx send --references`).
- **Memory & Dream**. With Memory enabled, top-level conversations share project memory, including in Personal Space. Save cross-project preferences explicitly in profile memory. Dream consolidates eligible inputs within their project.
- **History recall that re-checks before it repeats**: when the agent searches past conversations across profiles, the built-in `conversations` skill directs it to check whether a hit predates the last `/clear`, was later corrected or reversed, and whether a "tests pass" claim has a real tool result behind it before reporting it as current fact, and to mark anything it could not check as unverified.
- **Built-in Multi-Vault Notes & Knowledge Hub**: Capture thoughts with the managed `notes` assistant (`@notes` recallable across repos) or silently distill any conversation via `/capture` or **Capture to Notes** in the conversation menu into a note with a source link back (verification lines cite only tool results that actually ran), mount local or online remote-node folders (e.g. Obsidian vaults or project docs across POSIX/Windows nodes) on equal footing (`helmx notes add-vault --node-id <id>`), search across vaults with isolated SQLite FTS5 + standard Markdown backlinks (`⌘K` / `Ctrl+K`, `helmx notes search`), ask AI about selected passages uniformly across reading and editing modes (saving title/body before opening the split-screen `notes` standby composer without auto-sending), and inspect read-only Git history with CAS restore. Turn an answer into an editable note, annotate several passages and send the comments together. Inspect the agent's edits in the conversation. [Notes manual (Chinese)](docs/plugins/notes.md)

[Profiles, Skills & Memory (Chinese)](docs/guides/profiles-skills-memory.md)

## Interactive cards, micro-apps, triggers, and chat channels

- **[Try an HTML prototype on your phone](docs/guides/daily-conversation.md#html-preview).** Ask for an HTML file or a ZIP with `index.html` as a preview card in the reply. Switch designs, run trusted scripts on demand, or keep the page in the workbench while you ask for changes.
- **Illustrate a decision or try it in chat.** Ask for [responsive HTML cards and SVG illustrations](docs/plugins/visual.md), or use [OpenUI cards](docs/plugins/openui.md) to filter a table, change inputs and submit a form. The assistant can validate and deliver a card in one step. Check the layout at phone width or pin the card to the conversation's workbench.
- **Build a micro-app** with the `plugin-dev` skill for custom routes, workbench panels and full screens. Manage plugins in **Plugin Center**. Projects is the only required plugin.
- **Cron & Webhooks**: Run scheduled jobs and anti-replay signed webhooks (`x-helmx-timestamp` + `x-helmx-delivery-id`) in isolated or dedicated automated conversations.
- **External chat channels (`ctx.humanChannel`)**: Connect WeChat, Feishu, Telegram, or Discord plugins as first-class human channels—messages enter your human-owned sessions with provenance badges and support `/new`, `/clear`, `/compact`, `/retry`, `/stop`, `/fork`, and `ask_user` replies.

[Channels & micro-apps (Chinese)](docs/guides/channels-and-apps.md) · [Cron & Webhooks (Chinese)](docs/plugins/triggers.md) · [Plugin development (Chinese)](docs/plugins/plugin-development.md)

## CLI / API / Web parity and trust boundaries

Use a [local access policy](docs/guides/resource-access.md) to limit operations on conversations, nodes, projects, notes and workflows. Direct HTTP clients must [bind the action contract](docs/cli/reference.md#action-契约-v1) before calling Notes `read_text` or `save`. Check [data formats and upgrade order](docs/guides/remote-nodes-and-ops.md#4-数据基线与更新失败处理) before updating.

Enable [Privacy masking](docs/plugins/privacy.md) in Plugin Center to protect sensitive text, preview rules, and authorize specific file writes and commands. The plugin is off by default.

Every domain action defined via `ctx.action` exposes unified HTTP endpoints, `helmx` CLI subcommands (`--json`, `--current`, `helmx conversations get --view compact`), agent `run_action` calls (`discover: true` / `describe: true`), and Web UI controls (inspectable in **Plugin Center** under Core Capabilities).

Helmx uses a single administrator account. Installed plugins and shell tools run with the privileges of the executing process. `SecretStash` keeps registered credentials and managed tokens out of SQLite, model context, and SSE streams. The `ownedBy` field distinguishes foreground and automated conversations. It does not restrict access by project. Interfaces and storage formats may change between pre-1.0 releases.

- [Documentation Index](docs/README.md) · [Quick Start](docs/getting-started/index.md) · [CLI Reference](docs/cli/reference.md) · [Architecture](docs/architecture/overview.md) (detailed docs in Chinese)
- [Contributing](AGENTS.md) · [MIT License](LICENSE) · [Third-party notices](THIRD_PARTY_NOTICES.md)
