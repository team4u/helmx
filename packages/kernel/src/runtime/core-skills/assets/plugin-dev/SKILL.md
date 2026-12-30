---
name: plugin-dev
description: "Use when building reusable full-stack micro-apps (screen-bearing plugins) or developing external Helmx plugins (actions, tools, hooks, UI panels/slots, client.tsx); covers L1 cards vs L2 apps, init/types/doctor/install SOP, SDK references, and UI HIG."
managedByPlugin: core:plugins
---

# Helmx Plugin & Micro-App Development

Use this skill when developing external Helmx plugins or building reusable full-stack micro-apps (standard external plugins declaring at least one `ctx.ui.screen`). Installed screen-bearing micro-apps are launched directly from **Plugin Center** (under **With views** / **应用视图**, with one-click **Open view** and **Open in split**).

## 1. Choose the delivery form first

- **L1 ephemeral card**: one-off interactive tables, metrics, or confirmation forms inside the current conversation; no persistent state or backend logic. Check `<available_skills>` when an inline interactive UI card skill is available.
- **L2 full-stack micro-app**: tool desks the user wants to "save/install/open again later", or needing cross-conversation persistent state, custom backend actions, or a standalone view. Built as a standard external plugin with at least one `ctx.ui.screen` (omit `ctx.ui.sidebarItem` by default unless the user asks for a permanent sidebar entry, preventing sidebar bloat).
- **General external plugin**: backend-only (`minimal`) or panel/hook/tool/slot extension (`full`).

When unsure between L1 and L2, ask the user one question; do not guess for them.

## 2. Four-step delivery SOP (no skipping)

### Step 1 — Scaffold first (do not hand-copy boilerplate)

```bash
helmx plugins init <plugin-id> --dir <parentDir> --template app|full|minimal --json
```

- `--template app` scaffolds a full-stack micro-app (`plugin.json`, `index.ts`, `client/index.tsx`, `tsconfig.json`, and offline `.helmx/types/`). Use `full` for workbench-panel plugins or `minimal` for backend-only plugins.
- Run `helmx plugins types [dir]` anytime to write or refresh `.helmx/types/` for offline `tsc --noEmit` without overwriting an existing `tsconfig.json`.
- `<plugin-id>` must use kebab-case (e.g. `bill-desk`); `builtin:` prefix, colons (`:`), and collisions with registered plugins are forbidden.
- Keep `"sdk": { "min": 1, "max": 1 }` in the manifest alongside `main`. The host rejects missing or incompatible SDK ranges before executing the entry.
- **`clientRoot` is required**: whenever frontend files live under `client/`, declare `clientRoot: './client'` in both `plugin.json` and `index.ts` (otherwise the default root is the plugin root itself and `doctor` fails missing `index.tsx`).
- **Zero Emoji iron rule**: never put Emoji in UI copy, titles, or icons; use lucide icon names (e.g. `layout-grid`, `list-checks`, `wallet`).

### Step 2 — Code within host boundaries & UI HIG gate

- **Mandatory UI HIG gate (read BEFORE writing any `client/*.tsx`)**:
  ```
  load_skill({ skillId: "plugin-dev", path: "references/ui-hig.md" })
  ```
  Follow the single Helmx UI HIG (Quiet Surface principles, `32 / 28 / 22px` control scale, 5-variant `Button` with `secondary` default and **zero `variant="default"`**, selector rules, 5 stage/list archetypes, unified `<Screen toolbar>` shell, density limits, and CSS hygiene).
- **Backend (`index.ts`)**: export default `PluginDefinition`; persist global state via `ctx.doc` or per-conversation state via `ctx.sessionDoc` (**`await doc.flush()` after writes**); declare both `inputSchema` and `outputSchema` on `ctx.action` (`idempotent: true` for read-only actions; maps uniformly to HTTP / CLI / Tool / Workflow / Web); never import another plugin's code directly (use `dependencies` + `ctx.host.invokeAction` / `ctx.provide` / `emitEvent` / `ctx.ui.slot`).
- **Frontend (`client/*.tsx`)**: import only host-shared modules (`react`, `react-dom`, `lucide-react`, `@helmx/ui`, `@helmx/plugin-client`; type-only `@helmx/protocol` / `@helmx/protocol/browser`; never import `/pure`). Read `<pluginDir>/.helmx/types/{ui,plugin-client,protocol}/index.d.ts` directly for exact Props and hook signatures. Declare third-party bare packages in `plugin.json.clientDependencies` (or `package.json.helmx.clientDependencies`) + `package.json.dependencies`. Persist client view state via `usePersistedState` (or collapsible `<ScreenSection persistKey>`) from `@helmx/ui` instead of raw `window.localStorage`/`sessionStorage`. Default to zero private CSS; if a scoped `client/styles.css` is needed, gate every `:hover` inside `@media (hover: hover)` and never edit host `styles.css`. Export only components and types in `.tsx` (Fast Refresh).

### Step 3 — Mandatory static self-check (Zero-Broken-App)

```bash
helmx plugins doctor <absDir> --json
```

- Verify `ok === true` across all stages (`manifest` -> `backend` -> `register` -> `client`).
- For L2 micro-apps, also verify `screens` is non-empty (e.g. `["main"]`).
- Fix every error on the spot and re-run `doctor` until passing. Never skip `doctor` or fabricate check output.

### Step 4 — Install, hot-update, or deliver as draft

- **Install or hot-update** with `run_action({ actionId: "core:plugins.install", input: { source: absDir, enable: true } })`. Check `summary.enabled` and `enableError` since activation can fail after installation. Reusing the same canonical local source directory hot-updates the managed copy and preserves `ctx.doc` data. A different directory with the same ID returns `409 plugin_package_already_installed`. Use `core:plugins.update` with `{ id, source? }` to refresh a managed plugin or change its source.
- **Hand-managed directory workflow**: place in `<dataDir>/installed-plugins/<dir>`, run `helmx plugins rescan`, `helmx plugins enable <id>`, and after code edits run `helmx plugins reload <id>` (runs `doctor` first; keeps old instance intact on failure). Disabling/uninstalling with in-flight tasks is rejected (`409 plugin_has_live_tasks`).
- **Draft mode (review first)**: when asked to inspect code before installing, stop after `doctor` passes and summarize docs, actions, screens, and source path.
- For terminal scripts use `helmx plugins install <absDir> --enable --json` or `helmx plugins update <id> --json`.
- **Uninstall** with `run_action({ actionId: "core:plugins.remove", input: { id } })`. This deletes the managed Hub copy and leaves the workspace source untouched.
- **L2 delivery**: after successful install, provide clear navigation steps (Plugin Center -> **With views** -> **Open view**, or use an inline UI card skill if present in `<available_skills>` linking to `screen:<appId>/main` and `plugins:<appId>`).

## 3. Boundary facts (state honestly)

- **No sandbox**: installed plugins run as trusted in-process code inside the Hub with full host privileges; install only trusted sources.
- **Hub host paths** for doctor, install and update must resolve on the Hub filesystem. Installation copies files into `<dataDir>/installed-plugins/<id>`. Repeat install or update to sync workspace edits.
- **Never restart the Hub mid-turn**: finish delivering results first, then schedule any process restart.

## 4. Topic references on demand (all inside `plugin-dev`)

Load the matching reference before acting:

- `references/backend-api.md` — build/runtime modes (`pnpm build` vs `helmx plugins build`), dependencies, cross-plugin calls/events/capabilities, backend hooks, `ctx.action`/`ctx.tool` three-channel separation, `ctx.doc`/`ctx.sessionDoc`/`ctx.kv`/`ctx.route`/`ctx.service`/`ensureSkill`, and host APIs (`execEnv`, `forkConversation`, `openTunnel`).
- `references/frontend-sdk.md` — `client.tsx` compilation, `clientDependencies`, CSS scoping, all 10 `ctx.ui.*` methods, `CounterScreen` example, and complete categorized export tables for `@helmx/ui` and `@helmx/plugin-client`.
- `references/ui-hig.md` — mandatory Quiet Surface UI Human Interface Guidelines (scale, 5-variant `Button`, stage archetypes, `<Screen toolbar>`, `ModalDialog`, CSS hygiene, pre-delivery checklist).
- `references/ui-patterns.md` — 6 canonical copy-pasteable JSX recipes (`List`, `CardGrid`, `ModalDialog` form, narrow panels, `ModalDialog`/`DropdownMenu`, `Popover`/`MasterDetail`/`BatchBar`).
- `references/code-splitting.md` — dynamic `import()`, async chunk performance, verification commands, and failure handling for heavy client dependencies.
