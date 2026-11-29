# Helmx

**English** · [简体中文](README.zh-CN.md)

Helmx runs coding agents on your own machines. A Hub keeps conversation history and task records in one place, while agents work in the repositories and environments you choose. You can follow their work in a browser or from the `helmx` CLI.

## Get started

With Node.js 24.12 or newer installed, run:

```bash
npm install -g @helmx/cli
helmx start
```

Leave this terminal open and visit <http://127.0.0.1:3202>. Prefer a background Hub that survives the terminal: `helmx start -d`, and `helmx stop` / `helmx restart` manage it. Register it as an OS login service with `helmx service install`. Create an admin password, add your provider credentials under **Models & Credentials Center**, and choose a default model. Open a conversation in your project directory and try asking where the tests start and how to run them. Use Git on any machine where agents will work in separate worktrees. [Installation and CLI setup (Chinese)](docs/getting-started/installation.md)

## Search everything from one box

Press ⌘K (Ctrl+K on Windows) in the Web UI. One query covers conversation text, pages, commands and plugin resources such as orchestrators and port-forward rules. Pick a result to jump there directly; where the page can point at the match, it is highlighted. The same index answers `helmx omnibox search` in the terminal. [CLI reference](docs/cli/reference.md)

## Plan first, then execute

Type `/plan` to switch a conversation to read-only planning. The agent investigates, asks when something is unclear and drafts a plan you can edit and approve; only after approval does it get its write tools back. To make the split automatic, create an orchestrator: a planning model paired with an execution model, listed at the top of the model picker. The planning model lays out the work and hands over when it is time to change code, and the status line under the input box shows which phase you are in. [Plan mode (Chinese)](docs/plugins/plan.md) · [Orchestrator (Chinese)](docs/plugins/orchestrator.md)

## Try Swarm

In a top-level conversation, send:

```text
/skill:swarm Find out how this project runs its tests. Have one agent read the CI configuration and another check the test scripts. Compare their findings and give me the commands to run locally. Leave the files as they are.
```

The conversation coordinates the work. Agents can hand findings to each other on a shared board, and you can open a member's conversation from the workbench to see how they arrived at a conclusion. For a coding task, give each writer a separate Git worktree and let a reviewer ask the writer for changes on the board. [Swarm walkthrough (Chinese)](docs/getting-started/orchestration-guide.md)

## Run work across machines

Install `@helmx/node` on a Windows, macOS, or Linux machine and connect it to a Hub. The node opens the connection, so it needs outbound access to the Hub. Set a conversation's node and working directory to run its file and shell tools there. To reach a web page or database the node can see, forward a Hub port to it as a persistent rule in the Port Forwarding page, or for the duration of one `helmx nodes forward` command. [Node setup (Chinese)](docs/getting-started/installation.md#接入远端节点) · [Port forwarding (Chinese)](docs/plugins/port-forward.md) · [EnvFabric reference (Chinese)](docs/architecture/envfabric.md)

## Save a workflow

If you run the same sequence often, write it as a JavaScript workflow. For example, have two agents review different parts of a change, then combine their findings. A coding step can run a test command in the agent's worktree before it counts as successful. When you resume a failed run, the engine can reuse completed steps that still match the recorded calls. [First workflow (Chinese)](docs/getting-started/first-workflow.md) · [Recovery rules (Chinese)](docs/workflows/journaling-recovery.md)

## Follow the work without interrupting it

While an agent works, its step checklist shows above the input box. It folds away when everything is done and stays if a step failed. The Changes panel on the right lists Git changes in the conversation's workspace or one of its managed worktrees; click a file to read the diff in place. Both views are read-only, so looking never stops the agent. [Steps (Chinese)](docs/plugins/steps.md) · [Changes (Chinese)](docs/plugins/changes.md)

## Try another model for one turn

Open the model picker and pick **Next turn only** to send one message with a different model; the conversation's own model returns when the turn ends. Save a model with its thinking level as a tier, and profiles, the global default and orchestrators can refer to it by name and follow later changes. [Model tiers (Chinese)](docs/plugins/tiers.md)

## Documentation

- For scheduled work and inbound events, see [Cron and Webhooks](docs/plugins/triggers.md).
- To turn a recurring task into a tool you can open from the browser (via Plugin Center), see [plugin development](docs/plugins/plugin-development.md).
- Start from the [documentation index](docs/README.md) for the [CLI reference](docs/cli/reference.md), [architecture](docs/architecture/overview.md) and every plugin manual. Detailed guides are in Chinese.

Helmx uses a single administrator account. Installed plugins and shell commands run with the privileges of the process that executes them. Interfaces and data formats can change between releases. [Deployment and credential details (Chinese)](docs/getting-started/installation.md) · [Plugin trust model (Chinese)](docs/plugins/overview.md)

[Contributing](AGENTS.md) · [MIT License](LICENSE) · [Third-party notices](THIRD_PARTY_NOTICES.md)
