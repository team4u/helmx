/**
 * Kernel-owned `plugin-dev` managed skill (`managedByPlugin: core:plugins`).
 *
 * Self-contained manual for both reusable full-stack micro-apps (L2 screen-bearing plugins)
 * and general external Helmx plugins:
 * - Layer 1 (`SKILL.md`): L1 vs L2 choice, `init`/`types`/`doctor`/`install` SOP, boundaries, and reference index.
 * - Layer 2 (`references/*.md`): backend APIs, frontend SDK exports, UI HIG (compiled from `.helmx/skills/helmx-ui`),
 *   canonical JSX patterns, and `client.tsx` code splitting — all strictly `< 32 KiB` per file.
 *
 * Stored as compiled TypeScript modules inside `@helmx/kernel` so `tsc -b`, incremental
 * `pruneDist`, and `@helmx/payload` (`kernel.tgz`) ship the assets uniformly across dev and dist.
 */
import {
  PLUGIN_HOOK_NAMES,
  PLUGIN_UI_METHOD_NAMES,
  RESERVED_SLASH_COMMANDS,
  type SkillBundleAsset,
} from '@helmx/protocol'
import { renderSkillTemplate } from './template.js'
import { HELMX_UI_HIG_BODY_MD, HELMX_UI_HIG_PATTERNS_MD } from './ui-hig.generated.js'

export const PLUGIN_DEV_SKILL_ID = 'plugin-dev'
export const PLUGIN_DEV_SKILL_OWNER = 'core:plugins'

const PLUGIN_DEV_SKILL_TEMPLATE = `---
name: {{SKILL_ID}}
description: "Use when building reusable full-stack micro-apps (screen-bearing plugins) or developing external Helmx plugins (actions, tools, hooks, UI panels/slots, client.tsx); covers L1 cards vs L2 apps, init/types/doctor/install SOP, SDK references, and UI HIG."
managedByPlugin: {{MANAGED_BY}}
---

# Helmx Plugin & Micro-App Development

Use this skill when developing external Helmx plugins or building reusable full-stack micro-apps (standard external plugins declaring at least one \`ctx.ui.screen\`). Installed screen-bearing micro-apps are launched directly from **Plugin Center** (under **With views** / **应用视图**, with one-click **Open view** and **Open in split**).

## 1. Choose the delivery form first

- **L1 ephemeral card**: one-off interactive tables, metrics, or confirmation forms inside the current conversation; no persistent state or backend logic. Check \`<available_skills>\` when an inline interactive UI card skill is available.
- **L2 full-stack micro-app**: tool desks the user wants to "save/install/open again later", or needing cross-conversation persistent state, custom backend actions, or a standalone view. Built as a standard external plugin with at least one \`ctx.ui.screen\` (omit \`ctx.ui.sidebarItem\` by default unless the user asks for a permanent sidebar entry, preventing sidebar bloat).
- **General external plugin**: backend-only (\`minimal\`) or panel/hook/tool/slot extension (\`full\`).

When unsure between L1 and L2, ask the user one question; do not guess for them.

## 2. Four-step delivery SOP (no skipping)

### Step 1 — Scaffold first (do not hand-copy boilerplate)

\`\`\`bash
helmx plugins init <plugin-id> --dir <parentDir> --template app|full|minimal --json
\`\`\`

- \`--template app\` scaffolds a full-stack micro-app (\`plugin.json\`, \`index.ts\`, \`client/index.tsx\`, \`tsconfig.json\`, and offline \`.helmx/types/\`). Use \`full\` for workbench-panel plugins or \`minimal\` for backend-only plugins.
- Run \`helmx plugins types [dir]\` anytime to write or refresh \`.helmx/types/\` for offline \`tsc --noEmit\` without overwriting an existing \`tsconfig.json\`.
- \`<plugin-id>\` must use kebab-case (e.g. \`bill-desk\`); \`builtin:\` prefix, colons (\`:\`), and collisions with registered plugins are forbidden.
- **\`clientRoot\` is required**: whenever frontend files live under \`client/\`, declare \`clientRoot: './client'\` in both \`plugin.json\` and \`index.ts\` (otherwise the default root is the plugin root itself and \`doctor\` fails missing \`index.tsx\`).
- **Zero Emoji iron rule**: never put Emoji in UI copy, titles, or icons; use lucide icon names (e.g. \`layout-grid\`, \`list-checks\`, \`wallet\`).

### Step 2 — Code within host boundaries & UI HIG gate

- **Mandatory UI HIG gate (read BEFORE writing any \`client/*.tsx\`)**:
  \`\`\`
  load_skill({ skillId: "plugin-dev", path: "references/ui-hig.md" })
  \`\`\`
  Follow the single Helmx UI HIG (Quiet Surface principles, \`32 / 28 / 22px\` control scale, 5-variant \`Button\` with \`secondary\` default and **zero \`variant="default"\`**, selector rules, 5 stage/list archetypes, unified \`<Screen toolbar>\` shell, density limits, and CSS hygiene).
- **Backend (\`index.ts\`)**: export default \`PluginDefinition\`; persist global state via \`ctx.doc\` or per-conversation state via \`ctx.sessionDoc\` (**\`await doc.flush()\` after writes**); declare both \`inputSchema\` and \`outputSchema\` on \`ctx.action\` (\`idempotent: true\` for read-only actions; maps uniformly to HTTP / CLI / Tool / Workflow / Web); never import another plugin's code directly (use \`dependencies\` + \`ctx.host.invokeAction\` / \`ctx.provide\` / \`emitEvent\` / \`ctx.ui.slot\`).
- **Frontend (\`client/*.tsx\`)**: import only host-shared modules (\`react\`, \`react-dom\`, \`lucide-react\`, \`@helmx/ui\`, \`@helmx/plugin-client\`; type-only \`@helmx/protocol\` / \`@helmx/protocol/browser\`; never import \`/pure\`). Read \`<pluginDir>/.helmx/types/{ui,plugin-client,protocol}/index.d.ts\` directly for exact Props and hook signatures. Declare third-party bare packages in \`plugin.json.clientDependencies\` (or \`package.json.helmx.clientDependencies\`) + \`package.json.dependencies\`. Persist client view state via \`usePersistedState\` (or collapsible \`<ScreenSection persistKey>\`) from \`@helmx/ui\` instead of raw \`window.localStorage\`/\`sessionStorage\`. Default to zero private CSS; if a scoped \`client/styles.css\` is needed, gate every \`:hover\` inside \`@media (hover: hover)\` and never edit host \`styles.css\`. Export only components and types in \`.tsx\` (Fast Refresh).

### Step 3 — Mandatory static self-check (Zero-Broken-App)

\`\`\`bash
helmx plugins doctor <absDir> --json
\`\`\`

- Verify \`ok === true\` across all stages (\`manifest\` -> \`backend\` -> \`register\` -> \`client\`).
- For L2 micro-apps, also verify \`screens\` is non-empty (e.g. \`["main"]\`).
- Fix every error on the spot and re-run \`doctor\` until passing. Never skip \`doctor\` or fabricate check output.

### Step 4 — Install, hot-update, or deliver as draft

- **Install or idempotent local hot-update** (recommended):
  \`\`\`bash
  helmx plugins install <absDir> --enable --json
  \`\`\`
  First install copies into \`<dataDir>/installed-plugins/<id>\`, registers, and enables. Re-running from the **same canonical local source directory** atomically hot-updates in place, **preserves \`ctx.doc\` data**, and ensures \`enabled: true\` with no \`enableError\` (a different local directory reusing the same ID rejects honestly with \`409 plugin_package_already_installed\`).
- **Hand-managed directory workflow**: place in \`<dataDir>/installed-plugins/<dir>\`, run \`helmx plugins rescan\`, \`helmx plugins enable <id>\`, and after code edits run \`helmx plugins reload <id>\` (runs \`doctor\` first; keeps old instance intact on failure). Disabling/uninstalling with in-flight tasks is rejected (\`409 plugin_has_live_tasks\`).
- **Draft mode (review first)**: when asked to inspect code before installing, stop after \`doctor\` passes and summarize docs, actions, screens, and source path.
- **Uninstall**: \`helmx plugins remove <id> --yes\` (deletes Hub copy and persisted docs; workspace source is untouched).
- **L2 delivery**: after successful install, provide clear navigation steps (Plugin Center -> **With views** -> **Open view**, or use an inline UI card skill if present in \`<available_skills>\` linking to \`screen:<appId>/main\` and \`plugins:<appId>\`).

## 3. Boundary facts (state honestly)

- **No sandbox**: installed plugins run as trusted in-process code inside the Hub with full host privileges; install only trusted sources.
- **Hub host path boundary**: \`helmx plugins doctor <absDir>\` and \`helmx plugins install <absDir>\` read local paths on the **Hub host filesystem** (local node), not on a remote node; state this boundary honestly rather than guessing a Hub path.
- **Managed copy, not symlink**: \`install\` copies source files into \`<dataDir>/installed-plugins/<id>\`; re-run \`helmx plugins install <absDir> --enable\` (or \`helmx plugins update <id>\`) to sync workspace edits.
- **Never restart the Hub mid-turn**: finish delivering results first, then schedule any process restart.

## 4. Topic references on demand (all inside \`plugin-dev\`)

Load the matching reference before acting:

- \`references/backend-api.md\` — build/runtime modes (\`pnpm build\` vs \`helmx plugins build\`), dependencies, cross-plugin calls/events/capabilities, backend hooks, \`ctx.action\`/\`ctx.tool\` three-channel separation, \`ctx.doc\`/\`ctx.sessionDoc\`/\`ctx.kv\`/\`ctx.route\`/\`ctx.service\`/\`ensureSkill\`, and host APIs (\`execEnv\`, \`forkConversation\`, \`openTunnel\`).
- \`references/frontend-sdk.md\` — \`client.tsx\` compilation, \`clientDependencies\`, CSS scoping, all {{UI_METHOD_COUNT}} \`ctx.ui.*\` methods, \`CounterScreen\` example, and complete categorized export tables for \`@helmx/ui\` and \`@helmx/plugin-client\`.
- \`references/ui-hig.md\` — mandatory Quiet Surface UI Human Interface Guidelines (scale, 5-variant \`Button\`, stage archetypes, \`<Screen toolbar>\`, \`DetailDrawer\`, CSS hygiene, pre-delivery checklist).
- \`references/ui-patterns.md\` — 6 canonical copy-pasteable JSX recipes (\`List\`, \`CardGrid\`, \`DetailDrawer\` form, narrow panels, \`ModalDialog\`/\`DropdownMenu\`, \`Popover\`/\`MasterDetail\`/\`BatchBar\`).
- \`references/code-splitting.md\` — dynamic \`import()\`, async chunk performance, verification commands, and failure handling for heavy client dependencies.
`

const PLUGIN_DEV_BACKEND_API_TEMPLATE = `# Plugin Backend API, Lifecycle & Build Reference

## Plugin source and build modes

Do not treat "development" and "build" as plugin enablement states. They describe where plugin code and frontend assets come from; a plugin can be enabled or disabled in either mode.

### Built-in plugins in the Helmx repository

- \`pnpm dev\` launches the Hub from TypeScript sources through \`tsx\` (\`scripts/run-hub.mjs\`); workspace mappings resolve \`@helmx/plugins\` to \`packages/plugins/src\`. Built-in UI clients therefore use their source \`client/\` directories and the host's runtime compiler.
- \`pnpm build\` builds package \`dist/\` output. The \`@helmx/plugins\` build also copies built-in \`client/\` assets and precompiles declared UI modules into \`packages/plugins/dist/<plugin>/dist-client/\`. The built-in asset resolver supports both source and built package locations.
- This is the repository's built-in plugin pipeline. \`helmx plugins build\` is not the command for building \`@helmx/plugins\` or the Hub.

### External plugins

External plugin backend entries remain plugin source files: TypeScript is transpiled and loaded by the Hub at runtime. \`helmx plugins build\` does **not** compile, package, or deploy that backend code.

The frontend has two modes:

| Mode | Source / artifact | When to use it |
| :--- | :--- | :--- |
| Runtime compilation | \`clientRoot\` source, compiled by the Hub's injected esbuild provider and cached by the host | Normal local development; edit source, run \`doctor\`, then \`reload\` the registered plugin as needed |
| Prebuilt client | Static \`dist-client/\` bundle with manifest and hashed modules, produced by \`helmx plugins build\` | Prepare a deployable frontend when the target host should not need runtime esbuild or frontend npm dependency installation |
| Standalone bundle | Dependency-free UTF-8 artifact (\`plugin.json\` + single-file \`index.mjs\` + optional plaintext \`dist-client/\` without \`.gz\`), produced by \`helmx plugins build <dir> --bundle <outDir>\` | Package a local plugin (with pure-JS npm deps) for zero-\`npm\` \`helmx plugins install\` or companion Skill Kit sharing |

Build and verify a prebuilt frontend or standalone bundle locally:

\`\`\`bash
helmx plugins doctor /absolute/path/to/my-plugin
helmx plugins build /absolute/path/to/my-plugin
helmx plugins build /absolute/path/to/my-plugin --bundle /absolute/path/to/my-plugin-bundle
\`\`\`

- By default, \`build\` writes \`<plugin dir>/dist-client/\`; \`--out <dir>\` selects another output location, which must be declared with \`clientDist\` in \`plugin.json\` or \`package.json.helmx\` if not the conventional \`dist-client/\` directory.
- \`--bundle <outDir>\` (mutually exclusive with \`--out\` and \`--module\`) bundles the backend entry and pure-JS ESM/CJS dependencies into \`index.mjs\`, compiles frontend modules as plaintext \`dist-client/\` without \`.gz\`, strips \`package.json\`/\`node_modules\`, and runs full 4-stage \`doctor\` in a staging directory before swapping into place (rejects native \`.node\` addons or private \`@helmx/*\` imports with \`422 plugin_bundle_unsupported\`, and refuses to overwrite non-bundle files in \`<outDir>\`).
- The Hub uses a valid conventional or declared prebuilt bundle instead of runtime compilation, and does not silently fall back to \`clientRoot\` when that prebuilt bundle is invalid or stale.
- \`build\` is local and does not contact or update the Hub. \`doctor\` validates source and runs real client compilation; it does not verify that a separate prebuilt directory is up to date. Keep \`clientRoot\` as source of truth and rebuild after editing frontend files.

## Plugin layout, lifecycle & managed installs

Prefer \`helmx plugins init <name>\` to scaffold \`plugin.json\`, \`index.ts\`, \`client/index.tsx\`, \`tsconfig.json\`, and offline \`.helmx/types/\`; or hand-place \`plugin.json\` (\`{ "id": "my-plugin", "main": "index.ts", "clientRoot": "./client" }\`) or a conventional entry (\`index.ts\` / \`index.mjs\` / \`index.js\`). Runtime data lives separately in \`ctx.dataDir\` (\`<dataDir>/plugins/<id>/\`).

Minimal backend entry (\`index.ts\`; host transpiles TS along its dependency closure):

\`\`\`ts
// ~/.helmx/installed-plugins/my-plugin/index.ts
export default {
  id: 'my-plugin',
  name: 'My Plugin',
  version: '0.1.0',
  clientRoot: './client', // required when frontend components live in client/ (default is plugin root)
  definePlugin(ctx) {
    const state = ctx.doc('state', { count: 0 }, { public: true })
    ctx.action({
      id: 'increment',
      description: 'Increment the counter by one',
      inputSchema: { type: 'object', additionalProperties: false },
      outputSchema: {
        type: 'object',
        properties: { count: { type: 'number' } },
        required: ['count'],
        additionalProperties: false,
      },
      handler() {
        state.update((current) => ({ count: current.count + 1 }))
        return state.get()
      },
    })
    ctx.ui.screen({
      id: 'main',
      label: 'Counter',
      client: { module: 'index.tsx', export: 'CounterScreen' },
    })
  },
}
\`\`\`

Lifecycle & distribution rules:

- External plugin IDs forbid the \`builtin:\` prefix and collisions with registered plugins; manually placed directories are discovered via \`helmx plugins rescan\` (or Hub restart), registered disabled by default.
- Managed installs: \`helmx plugins install <source>\` accepts \`npm:<spec>\`, \`git:<repo>@<ref>\`, HTTPS Git URLs, and Hub-local paths (reinstalling the same canonical local directory atomically hot-updates while preserving \`ctx.doc\` data and ensuring enabled unless \`--enable=false\`). \`helmx plugins update <id>\` updates; \`helmx plugins remove <id> [--yes]\` uninstalls. Install records (\`PluginPackageRecord\`) are persisted by the installer, and \`PluginSummary\` exposes optional managed metadata.
- \`helmx plugins enable my-plugin\` starts lifecycle; after editing code use \`helmx plugins reload my-plugin\` (static precheck first; keeps old instance untouched on failure; no Hub restart needed). Disable/enable only rebuilds existing definitions. Disabling or uninstalling with active \`liveTasks\` fails explicitly with \`409 plugin_has_live_tasks\`.
- Do not restart the Hub inside your own turn; finish delivering results first.

## Inter-plugin dependencies & communication

- **Dependencies**: declare plugin IDs (not npm semver ranges) in \`plugin.json.dependencies\`, \`package.json.helmx.dependencies\`, or the entry export's \`dependencies\` field (merged and deduplicated). Depended-on plugins must be registered and enabled first; cycles are rejected; disabling or uninstalling a dependency in use fails with \`409 plugin_in_use\`.
- **Never import another plugin's code directly**: plugins are isolated module graphs supporting generational hot reload; direct imports weld lifecycles together. Always use interface channels (\`invokeAction\`, \`ctx.provide\`/\`ctx.consume\`, host events, or UI \`slot\`s).
- **Cross-plugin action invocation**: use \`ctx.host.invokeAction(pluginId, actionId, input)\`:

\`\`\`ts
export default {
  id: 'my-plugin',
  dependencies: ['base-plugin'],
  definePlugin(ctx) {
    ctx.service({
      id: 'worker',
      async start() {
        // Target must be enabled; input & output are schema-validated and uniformly redacted.
        const result = await ctx.host.invokeAction(
          'base-plugin', 'analyze', { text: 'hello' },
        ) as { score: number }
      },
      async stop() {},
    })
  },
}
\`\`\`

- **Dynamic discovery & precheck**: \`ctx.host.listActions()\` returns all enabled plugins' action catalogs (\`pluginId\` / \`id\` / \`inputSchema\` / \`outputSchema\` / \`idempotent\`); \`ctx.host.prepareAction(pluginId, actionId, input)\` performs a side-effect-free precheck.
- **Event bus**: publish with \`await ctx.host.emitEvent('my-plugin:done', payload)\`; subscribe via \`ctx.host.onEvent\` (built-in events in \`HostEventMap\` carry typed overloads, with a \`string\` fallback for custom events). \`onEvent\` returns an unsubscribe function and auto-unsubscribes on plugin disable.
- **Typed capability registry**: \`ctx.provide<T>(capabilityId, impl)\`, \`ctx.consume<T>(capabilityId)\`, and \`ctx.onCapabilityChanged(capabilityId, listener)\`:
  - \`capabilityId\` must match \`^[a-z0-9][a-z0-9._-]{0,63}$\`.
  - \`provide\` returns an idempotent release callback and auto-releases on disable/stop/rollback/uninstall; \`consume\` returns active providers (\`ReadonlyArray<{ pluginId: string; impl: T }>\`); \`onCapabilityChanged\` notifies on active provider changes and auto-unsubscribes on teardown.
  - Well-known contracts: \`helmx.dispatch-tools\` (collaboration dispatch \`toolNames\`), \`helmx.model-tiers\` (live model-tier resolution consumed by kernel \`ModelRegistry\`), \`helmx.search\` (Omnibox search providers aggregated by \`GET /api/omnibox/search\`), and \`helmx.conversation-action-guard\` (conversation-scoped \`run_action\` guard checked by kernel tool dispatch).

## Backend hooks ({{HOOK_COUNT}})

Supported mount points: {{HOOK_NAMES}}. Each hook's \`continue\` / \`transform\` / \`handled\` / \`block\` result follows the protocol contract (only \`input\` allows \`block\`).

## Actions & Tools

### \`ctx.action\` (five-end single-point contract)

\`ctx.action({ id, description, inputSchema, outputSchema, visibility?, cli?, exposeAsTool?, presentationMetaSchema?, projectPresentationMeta?, idempotent?, scope?, promptSnippet?, promptGuidelines?, handler })\` maps one Schema-validated action across HTTP, CLI, Workflow \`action()\`, Web \`callAction\`, and the conversation catalog:

- **Catalog & discovery**: enabled \`public\` actions matching the conversation's \`scope\` (and not \`exposeAsTool\`) appear automatically in \`<available_actions>\` (built-in and external plugins are treated identically; no \`SYSTEM.md\` edits needed). Models call them via \`run_action({ actionId, input })\` and inspect full nested schemas via \`run_action({ actionId, describe: true })\`.
- **\`visibility\`** (default \`'public'\`):
  - \`'public'\`: exposed to all five surfaces.
  - \`'ui'\`: keeps HTTP / Web \`callAction\` (\`GET /api/actions\` manifest for UI validation) and \`ctx.host.invokeAction\`; hidden from CLI and \`<available_actions>\`; rejects \`run_action\` (execute & describe), Workflow DSL, and \`exposeAsTool\`.
  - \`'internal'\`: strictly plugin-to-plugin \`ctx.host.invokeAction\` (omitted from \`GET /api/actions\`; rejects HTTP, \`run_action\`, Workflow DSL, \`exposeAsTool\`, and \`composer.completer\`). The kernel stamps an unforgeable \`context.callerPluginId\` on \`PluginActionContext\` (caller-supplied \`context\` fields are ignored).
- **\`exposeAsTool: true | { name?, description?, replay?, formatOutput? }\`**: derives a standalone model tool from the same \`ctx.action\` (omitted from \`<available_actions>\` to avoid duplication):
  - \`name\` sets an explicit provider-safe tool name; \`description\` overrides model copy; \`replay: 'safe' | 'unsafe'\` sets cross-restart replay safety; \`formatOutput(input, output)\` formats concise model text while \`handler\` still returns the raw \`outputSchema\`-validated value (propagated as \`structuredOutputSchema\` on the derived tool); \`context.callId\` carries the SDK tool call ID.
  - Optional \`presentationMetaSchema\` + pure \`projectPresentationMeta(input, output)\` project bounded UI replay metadata onto derived tools (registration rejects them when \`exposeAsTool\` is not enabled, or \`projectPresentationMeta\` without \`presentationMetaSchema\`).
- **\`idempotent: true\`**: marks read-only or idempotent actions so Workflows can safely replay them across interruptions.
- **\`promptSnippet\` / \`promptGuidelines\`**: paragraph / bullet guidance injected only while active and reachable (cleaned automatically on disable or out-of-scope).
- **Global uniqueness**: tool names and public CLI command paths are enforced unique at registration/enable commit against \`KERNEL_TOOL_NAMES\`, \`CORE_CLI_COMMAND_PATHS\`, and active plugins (\`409 duplicate_tool_name\` / \`409 duplicate_cli_command\`).

### \`ctx.tool\` & three-channel separation (\`output\` / \`structuredOutput\` / \`presentationMeta\`)

\`ctx.tool({ name, description, inputSchema, structuredOutputSchema?, presentationMetaSchema?, scope?, promptSnippet?, promptGuidelines?, execute })\` is reserved for model-only tools outside the five-end action mapping:

- Returning a plain string goes to \`output\`. Otherwise return an explicit \`PluginToolResultEnvelope\` (\`{ output?, structuredOutput?, presentationMeta?, isError? }\`; bare \`details\` keys in envelopes are rejected).
- **\`output\`**: \`string\` or \`Array<{ type: 'text', text: string }>\` delivered to the model (32 KiB spill boundary).
- **\`structuredOutput\`**: programmatic machine-readable data for nested callers; requires declaring \`structuredOutputSchema\`; SecretStash-redacted and schema-validated synchronously; never auto-mirrored to persisted \`details\` or model prompts.
- **\`presentationMeta\`**: bounded plain JSON object persisted to \`pi.tool-result.model[0].details\` for UI/timeline replay (\`ToolViewProps.presentationMeta\` and \`TimelineToolCallSummary.presentationMeta\`; never enters model prompts or token context). Requires declaring \`presentationMetaSchema\`; validated synchronously against schema + SecretStash redaction + hard limits: **64 KiB UTF-8**, **depth 12**, **2000 nodes** (rejects prototype keys, non-enumerable/Symbol own keys, circular refs, sparse arrays, \`undefined\`, non-finite numbers, functions, and BigInt).

## State, Storage & HTTP Routes

### \`ctx.doc\` & \`ctx.configSchema\`

- \`ctx.doc(name, initial, { public: true, durable? })\` exposes global plugin state (included in global SSE first frame; full updates broadcast; pass \`durable: false\` for in-memory transient state cleared on disable/restart). Frontend subscribes via \`usePluginDoc(name)\`. Call \`await doc.flush()\` after mutations you report as persisted.
- Declare config as a closed JSON Schema object with \`ctx.configSchema(s.object({ ... }))\`. Use \`s.optional(...)\` for optional properties, \`s.integer(...)\` for integers, and \`x-helmx\` for localized display text and widget hints. The host renders that Schema as the config form with shared \`SchemaForm\` controls (\`x-helmx.widget\`: \`textarea\`, \`month\`, \`date-range\`, \`time-range\`, \`date-time-range\`, \`timezone\`, \`duration\`, \`tags\`, \`json\`); build on them instead of custom config UI. Conditional required fields use standard \`if\`/\`then\`/\`else\` on one boolean or enum property of the same object (\`const\` match, listed in \`if.required\`; \`then\`/\`else\` declare \`required\`); the host keeps the other branch's saved values.
- Declare \`x-helmx: { secret: true }\` on a top-level string without a default. That field lives in credential storage and is masked on config reads and omitted from \`PluginSummary.publicConfig\`.
- \`ctx.getConfig()\` resolves defaults and stored values. Fixed objects accept recursive patches. Send \`null\` to reset a leaf, or replace an array or a scalar-valued dictionary as a whole. Use \`format: 'model' | 'node' | 'profile' | 'directory' | 'file'\` on string fields for host pickers.

### \`ctx.sessionDoc\`

- \`ctx.sessionDoc(name, initial, { public: true, durable? })\` shards state per \`conversationId\` (\`get/set/update/delete(conversationId, ...)\`; \`durable: false\` keeps state in process memory and clears on disable, deletion, or restart).
- Never enters global first frame or broadcasts; when \`public: true\`, a dedicated SSE (\`GET /api/plugins/:id/docs/:name/events?conversationId=N\`) pushes only to subscribers of that conversation. Deleting a conversation cascades cleanup and rejects subsequent writes.
- Use \`sessionDoc\` instead of \`doc\` for per-conversation task lists or run details to prevent global write amplification. \`doc\` and \`sessionDoc\` cannot share a name.

### \`ctx.kv<T>(namespace)\`

- Lightweight per-plugin keyed storage in \`state.sqlite\` (\`helmx_plugin_kv\`) with \`get(key)\`, \`set(key, value)\`, \`delete(key)\`, \`list({ prefix?, limit?, cursor? })\`, \`clear()\`, and \`flush()\` (avoids whole-doc JSON rewrites).
- \`namespace\` (\`^[A-Za-z0-9._-]{1,64}$\`) and \`key\` (1..256 printable chars) are validated; values are SecretStash-redacted and capped at 256 KiB UTF-8 (\`413 plugin_kv_too_large\`). Handles are epoch-guarded (with controlled \`stopWindow\` flush during \`stop()\`), survive disable/enable, and purge on uninstall.

### \`ctx.route\`

- \`ctx.route({ method, path, public?, handler })\` mounts Web Standard HTTP routes under \`/api/plugins/<encodeURIComponent(pluginId)>/routes<path>\` (\`GET | POST | PUT | PATCH | DELETE | HEAD\`).
- Extracts percent-decoded \`:param\` segments into \`handler(req, { params })\` (static routes take precedence; colliding routes reject at registration with \`400 validation_error\`), tracks open streaming response bodies in \`liveTasks\`, and automatically redacts \`text/*\` (incl. \`text/event-stream\`), \`application/x-ndjson\`, and \`application/json\` / \`*+json\` (JSON-aware <= 4 MiB, streaming fallback > 4 MiB) via \`SecretStash\` while passing binary streams untouched. Frontend views call routes via \`usePluginContext().fetchRoute(path, init?)\`.

## Background services, managed skills & Host APIs

### \`ctx.service\` & managed skill bootstrapping

\`ctx.service({ id, start, stop })\` manages background tasks (declare \`liveTasks\` so in-flight work blocks premature disable). Bootstrap plugin-owned manuals inside \`start()\` via \`ctx.host.skills.ensureSkill({ id, skillMd, references })\` rather than stuffing manuals into \`promptGuidelines\`:

\`\`\`ts
const SKILL_MD = \`---
name: deploy-guide
description: Deployment playbook (the model decides when to load by this sentence)
managedByPlugin: my-plugin
---

# Deployment
Read references/rollback.md first for rollback scenarios.
\`

ctx.service({
  id: 'skill-bootstrap',
  async start() {
    await ctx.host.skills.ensureSkill({
      id: 'deploy-guide',
      skillMd: SKILL_MD,
      references: { 'rollback.md': '# Rollback\\n...' },
    })
  },
  async stop() {},
})
\`\`\`

- \`managedByPlugin\` must equal this plugin's ID (validated by the host). The skill automatically disappears from \`<available_skills>\` on plugin disable and returns on enable, while respecting \`Profile.skills\` allowlists (core skills with \`managedByPlugin: core:*\` such as \`plugin-dev\` / \`helmx-cli\` are always active at the host level while still respecting allowlists).

### Host execution, conversation fork & tunnels

- \`ctx.host.execEnv(req, opts?)\`: runs commands across compute nodes through kernel EnvFabric (with \`SecretStash\` redaction and \`liveTasks\` tracking).
- \`ctx.host.forkConversation(id, { entryId?, title? })\`: hot-forks from a specified visible entry or the latest clean anchor (skipping trailing unclosed \`toolCall\`s; mirrors \`POST /api/conversations/:id/fork\`; missing source/entry throws 404, invalid \`entryId\` 400, empty completed non-system history \`409 fork_empty_history\`). For sub-conversations derived through \`agent_spawn\`, pass \`ctx.host.spawnAgent({ ..., fork: true })\`.
- \`ctx.host.openTunnel(nodeId, target, signal?)\`: opens TCP (\`{ host?, port }\`, node defaults host to \`127.0.0.1\`) duplex streams via EnvFabric, tracked as in-flight; requires no node-side plugin code. \`ctx.host.nodeIpc.listNodes()\` returns read-only \`NodeInfo[]\` without credentials/tokens (also allowed during \`stopWindow\`).
- **Navigable resource actions (\`target\`)**: actions that create, update, read, or search UI-navigable plugin resources should return a server-built declarative \`target\` string (e.g. \`screen:<pluginId>/<screenId>?...\`) so chat Markdown replies, Omnibox hits, and \`ContextReference\` chips all share one canonical link source without callers hand-encoding URLs.
- **Conversation ownership & honest origin**: \`ownedBy: 'human' | 'helmx'\` classifies UI foreground vs background/automated conversations (and protects background GC loops via \`*Guarded\` APIs), rather than blocking plugins. Both built-in and external plugins may call \`ctx.host.createConversation\`, \`ctx.host.forkConversation\`, \`ctx.host.updateConversation\`, \`ctx.host.setConversationRuntimeModel\`, \`ctx.host.deliverAgentReport\` (requires \`requestId\` and \`meta.renderer\`, locks \`origin: 'agent'\`), \`ctx.host.markConversationOwnership\`, and \`ctx.host.invokeAction\` across \`core:*\` actions; interactive external chat adapters use \`ctx.humanChannel(spec)\` to stamp \`origin: 'human'\` + unforgeable \`input.channel\`.

### Profile guardrails (host context)

- \`Profile.starters\`: static blank-conversation prompts (not a UI extension point; max 6 per Profile, label <= 24 code points, prompt <= 4000 code points; shown only in genuinely empty loaded conversations; clicking fills draft without sending or overwriting). CLI: \`helmx profiles update <id> --starters '<json>' --json\` (\`[]\` clears).
- \`Profile.restrictToCwd\`: model-facing guardrail (not an OS sandbox) restricting \`read\`/\`write\`/\`edit\`/\`register_artifact\` and explicit \`agent_spawn\` \`cwd\` to the conversation cwd (\`path_outside_workspace\`). CLI: \`helmx profiles update <id> --restrict-to-cwd[=false]\`.
`

const PLUGIN_DEV_FRONTEND_SDK_TEMPLATE = `# Plugin Frontend SDK & Extension Surfaces Reference

> **Before writing or modifying any \`client/*.tsx\`**, read \`references/ui-hig.md\` (design rules) and \`references/ui-patterns.md\` (canonical JSX recipes). For exact TypeScript prop/hook signatures, read the offline declarations generated by \`helmx plugins types [dir]\` at \`<pluginDir>/.helmx/types/{ui,plugin-client,protocol}/index.d.ts\`.

## Client compilation, imports & CSS boundary

- Host compiles \`clientRoot\` modules dynamically with esbuild and shares single host instances of \`react\`, \`react-dom\`, \`lucide-react\`, \`@helmx/ui\`, and \`@helmx/plugin-client\`. Never bundle a second React, and never import \`@helmx/ui/pure\` or \`@helmx/plugin-client/pure\`.
- **Third-party frontend npm dependencies**: undeclared bare imports are rejected explicitly by \`doctor\` and the compiler. Declare each exact bare specifier (including subpaths like \`lodash/map\`) in \`plugin.json.clientDependencies\` or \`package.json.helmx.clientDependencies\`, plus its semver range in \`package.json.dependencies\` (external plugins resolve from their own directory; \`npmDependencies\` custom roots are not permitted for external plugins):

\`\`\`json
{
  "dependencies": { "dayjs": "^1.11.0" },
  "helmx": { "clientDependencies": ["dayjs", "katex"] }
}
\`\`\`

- **Plugin CSS**: default to zero private stylesheets by composing \`@helmx/ui\` primitives and host tokens (\`--space-*\`, \`--bg-*\`, \`--border\`, ...). When custom CSS is needed, import a local \`./styles.css\` inside \`clientRoot\` — esbuild bundles it into \`__helmxClientCss\`, scoped by the host via zero-specificity \`:where([data-plugin-id="<pluginId>"])\` (propagated through \`<PluginScope>\` and SDK portals) and reclaimed on disable/reload. Every \`:hover\` MUST sit inside \`@media (hover: hover)\`. Never write host \`packages/web/src/styles.css\`.
- **Client UI state**: never read or write raw \`window.localStorage\` / \`window.sessionStorage\`; use \`usePersistedState\` (and optional \`<UiStateScope scopeKey="...">\`) from \`@helmx/ui\` so automatic \`plugin:<id>\` sandboxing, logout \`clearAll()\`, and \`conv:<id>\` deletion GC apply automatically.
- **Zero Emoji & Fast Refresh**: no Emoji anywhere in UI copy or icons (use lucide names via \`<HelmxIcon>\`); \`.tsx\` files may export only React components and TS types.

Minimal HIG-compliant \`client/index.tsx\` example:

\`\`\`tsx
import { useState, type ReactNode } from 'react'
import { Button, Card, Screen, Stack } from '@helmx/ui'
import { usePluginContext, usePluginDoc } from '@helmx/plugin-client'

export function CounterScreen(): ReactNode {
  const { callAction } = usePluginContext()
  const state = usePluginDoc<{ count: number }>('state')
  const [pending, setPending] = useState(false)

  const handleIncrement = async (): Promise<void> => {
    setPending(true)
    try {
      await callAction('increment', {})
    } finally {
      setPending(false)
    }
  }

  return (
    <Screen layout="contained" title="Counter">
      <Card title="Counter">
        <Stack direction="horizontal" align="center" justify="between" gap="md">
          <span className="tabular-nums">Count: {state?.count ?? 0}</span>
          <Button variant="primary" size="sm" icon="plus" pending={pending} onClick={() => void handleIncrement()}>
            Increment
          </Button>
        </Stack>
      </Card>
    </Screen>
  )
}
\`\`\`

## Frontend {{UI_METHOD_COUNT}} ctx.ui registration methods

\`ctx.ui\` exposes {{UI_METHOD_COUNT}} single-track React contribution methods:
\`sidebarItem\`, \`screen\`, \`timelineRenderer\`, \`markdownCodeBlock\`, \`toolView\`, \`workbenchPanel\`, \`command\`, \`settingsPanel\`, \`slot\`, and \`composerCompleter\`.

- **Priority & multi-panel rules**: \`timelineRenderer\`, \`markdownCodeBlock\`, \`toolView\`, and \`composerCompleter\` adjudicate by descending \`priority\` (default \`0\`; ties keep registration order). A plugin may declare multiple \`settingsPanel\` blocks ordered by \`order\`. \`markdownCodeBlock\` claims Markdown fences by \`languages\` and falls back to plain code blocks when unmatched.
- **\`toolView\` & \`ToolViewProps\`**: bounded UI replay metadata arrives on \`props.presentationMeta\` (\`undefined\` when absent; no \`structuredOutput\` or \`siblingCalls\`). Read \`props.presentationMeta\` directly and fall back to \`ToolCallDetails\` or plain error \`props.result\` instead of parsing model text as JSON. Subscribe via \`useTimelineToolCalls(toolName)\` (returns \`TimelineToolCallSummary[]\`) when sibling calls are needed for folding or deduplication.
- **Single-line timeline cards use \`TimelineRow\`**: every \`toolView\` (with or without \`replaceRow\`) and every \`timelineRenderer\` header renders \`<TimelineRow>\` from \`@helmx/ui\`. Never hand-assemble the row with \`.trace-row*\`, \`trace-group-summary\`, or private chevron / icon / badge CSS — the shared row owns a single-line four-zone layout (Leading / Content / Result / Actions) and all geometry across desktop, narrow panes and touch. Slots only supply semantic content: the tool name (\`title\`), \`status\` and elapsed time (\`trailing\`) never shrink or hide, \`summary\` ellipsizes on the same line, and \`secondary\` hides in \`<= 450px\` containers to preserve a single line. Info-dense rows opt in with \`stacked\` to keep \`secondary\` and stack title / \`secondary\` / summary lines in \`<= 450px\` containers. Jump targets go through \`navigation\` (never a bare external-link button in \`actions\`); copy and slot-injected actions are named buttons each wrapped in \`<TimelineRowAction>\` inside \`actions\`. With \`replaceRow: true\`, pass the host-owned \`props.disclosure\` straight through (\`disclosure={props.disclosure}\`): it is the only way the host input/output panel opens, and the host still owns the raw input, output, truncation and running diagnostics. With \`replaceRow\` omitted, the host draws its own default row above your inline view; do not draw a second one.

Minimal \`toolView\` registration and row (real \`builtin:steps\` shape):

\`\`\`ts
ctx.ui.toolView({
  id: 'steps-tool-row',
  toolNames: ['update_steps'],
  replaceRow: true,
  client: { module: 'index.tsx', export: 'StepsToolRow' },
})
\`\`\`

\`\`\`tsx
import type { ReactNode } from 'react'
import type { ToolViewProps } from '@helmx/protocol/browser'
import { Badge, StatusLight, TimelineRow, formatDurationMs } from '@helmx/ui'

export function StepsToolRow(props: ToolViewProps): ReactNode {
  const running = props.status === 'running'
  const failed = props.status === 'error' || props.isError === true
  const failedLabel = failed ? 'Failed' : undefined
  return (
    <TimelineRow
      title="Update steps"
      icon={running ? 'loader' : failed ? 'x' : 'check-square'}
      spinning={running}
      error={failed}
      errorLabel={failedLabel}
      summary={failed ? String(props.result ?? '').split(/\r?\n/, 1)[0] : '2 of 3 done'}
      disclosure={props.disclosure}
      status={failed ? undefined : <Badge tone="accent" mono>2/3</Badge>}
      statusLight={failed ? undefined : <StatusLight tone={running ? 'working' : 'done'} label={running ? 'Running' : 'Done'} />}
      trailing={props.durationMs !== undefined ? formatDurationMs(props.durationMs) : undefined}
    />
  )
}
\`\`\`

Real \`timelineRenderer\` row with its own expansion plus an independent action (real \`builtin:swarm\` board receipt shape):

\`\`\`tsx
import { useId, useState, type ReactNode } from 'react'
import type { TimelineRendererProps } from '@helmx/protocol/browser'
import { Badge, CopyButton, TimelineRow, TimelineRowAction } from '@helmx/ui'

export function BoardReceiptCard(props: TimelineRendererProps): ReactNode {
  const ctx = usePluginContext()
  const [open, setOpen] = useState(false)
  const bodyId = useId()
  const disclosure = { open, controls: bodyId, label: 'Toggle board message', onToggle: () => setOpen((v) => !v) }
  // Jump targets are navigation (sibling of disclosure), never a bare external-link button in actions.
  const navigation = { label: 'Board message — open swarm workbench', onClick: () => ctx.openWorkbench('groups') }
  return (
    <div>
      <TimelineRow
        title="Board message"
        icon="network"
        badges={<Badge tone="ok">Delivered</Badge>}
        summary="Ready for review"
        disclosure={disclosure}
        navigation={navigation}
        actions={(
          <TimelineRowAction><CopyButton text={String(props.entry.data.text ?? '')} /></TimelineRowAction>
        )}
      />
      <div id={bodyId} hidden={!open}>{open ? <PostBody entry={props.entry} /> : null}</div>
    </div>
  )
}
\`\`\`

\`TimelineRow\` props map to five zones: **Leading** \`icon\` (HelmxIcon name, \`12px\`, muted by default) + \`spinning\` (the chevron is owned by the row); **Content** \`title\` (required, primary identifier, single-line and non-shrinking), \`badges\` (next to the title), \`secondary\` (context such as \`#id\` or \`@profile\`; inline on desktop, hidden in \`<= 450px\` panes), \`stacked\` (opt-in stacked layout for info-dense rows in narrow panes: keeps \`secondary\` and stacks title / \`secondary\` / summary lines), \`summary\` (single line, the ellipsis zone); **Result** \`trailing\` (fact data such as elapsed time, never hidden or capped) and \`status\` (outcome badges / progress / diff stats, always complete, left of \`navigation\` / \`actions\`); **Actions** \`actions\` (independent named controls — copy, open, \`PluginSlot\` — each wrapped in \`<TimelineRowAction>\` so they share one size, hit area and focus ring); **Rightmost StatusLight** \`statusLight\` (6px \`<StatusLight>\`, pinned at the far right edge after \`actions\` so every row's light aligns on one vertical rail). \`error\` tints only the leading icon \`--err\` through a row-level attribute; pair it with \`errorLabel\` so the red \`x\` carries a tooltip and joins the accessible name—never add a failure badge or a failed \`statusLight\` for a failed call, and never propagate \`data-error\` to parent groups. Pass \`disclosure\` for expansion, \`navigation\` for a jump target; passing both renders two sibling buttons (disclosure owns chevron + icon, navigation owns the title onwards) — never nest buttons yourself. The accessible name is composed from the real title, summary, status, statusLight, and elapsed nodes (so a \`StatusLight label\` or badge text is read out); \`disclosure.label\` / \`navigation.label\` become the hover \`title\` of their own button, and \`aria-describedby\` is left free for \`tooltip\`. \`timelineRenderer\` cards own their expansion state and pass a local \`disclosure\` object; \`toolView\` rows pass \`props.disclosure\` verbatim.
- **\`screen\` & URL-hash navigation**: \`sp.<key>\` (main pane) and \`ssp.<key>\` (split pane) namespaces keep multiple instances isolated. \`setParams\` replaces by default; pass \`{ push: true }\` to push history. Never build parallel routing or call \`history.*\` directly. For right-side \`DetailDrawer\` navigation, use \`useScreenDrawer\`.
- **\`command\` slash trigger**: declaring \`slash\` derives a \`/\` completion item; reserved words ({{RESERVED_SLASH_COMMANDS}}) and the \`skill:\` prefix cannot be claimed; names must not collide across active plugins and must bind to this plugin's \`actionId\` (or \`actionPluginId\` cross-plugin).
- **\`composerCompleter\`**: declares pure-data reference completion for \`@ / # :\` (\`/\` is reserved for commands/skills). \`source\` must be \`{ kind: 'action', actionId, actionPluginId? }\` (input \`{ query, conversationId?, profileId? }\`, output \`{ items: [{ id, label, insertText, hint?, icon? }] }\`, \`idempotent: true\`) or \`{ kind: 'doc' | 'sessionDoc', name, itemsField }\` (top-level array field on this plugin's own public doc/sessionDoc — never guess \`docs[0]\`). Inserts text only; never submits.
- **Slots & cross-plugin composition**: \`ctx.ui.slot\` injects components into named host/plugin slots; host-reserved detail slots include \`NODE_DETAIL_SECTION_SLOT\` (\`builtin:node/detail-section\`, Props: \`{ nodeId, isLocal, isOnline, isNew: false }\` — no join tokens/commands, omit on new-node forms) and \`MODEL_PROVIDER_DETAIL_SECTION_SLOT\` (\`builtin:model/provider-detail-section\`, Props: \`{ providerId, pluginId?, isDynamic, isNew: false }\` — no API keys/secrets, omit on new-custom forms). Read other plugins' public docs with \`usePluginDoc(name, pluginId)\` and invoke cross-plugin actions with \`callAction(actionId, input, { pluginId })\`.

## \`@helmx/ui\` shared exports (\`UI_SHARED_EXPORTS\`)

Standalone Quiet Surface design system with zero plugin runtime dependency. Prefer these primitives over native \`<select>\`, \`<input type="search">\`, hand-rolled overlays/modals/kbd badges, or legacy \`.btn*\` / \`.card\` / \`.modal*\` classes:

| Category | Exported symbols | Key usage rules |
| :--- | :--- | :--- |
| **Scope & Locale** | \`UiScope\`, \`useUiScopeId\`, \`UiLocaleProvider\`, \`useUiLocale\`, \`useUiTranslator\`, \`HELMX_LOCALES\`, \`DEFAULT_HELMX_LOCALE\`, \`isHelmxLocale\`, \`normalizeLocaleTag\`, \`parseLocalizedText\`, \`resolveLocalizedText\`, \`createLocaleTranslator\` | \`UiScope\` stamps \`data-plugin-id\` via \`display: contents\` for portals/subtrees. |
| **Client UI State** | \`UiStateScope\`, \`usePersistedState\`, \`useReadingPosition\` | Use \`usePersistedState<T>(key, initial, options?)\` (returns \`[value, setValue, clear]\`) instead of raw \`window.localStorage\` / \`window.sessionStorage\`. Host wraps plugins in \`<UiStateScope owner="plugin:<id>" lockOwner>\` (unforgeable per-plugin sandbox; nested \`<UiStateScope scopeKey="...">\` only narrows \`scopeKey\`). Supports \`tier: 'session' \\| 'local' \\| 'hybrid'\` (default \`'local'\`), \`scopeKey\` (pass \`conv:<id>\` for automatic GC on conversation delete), \`parse\` runtime validator, \`serialize\`, \`debounceMs\` (with synchronous anti-zombie \`clear()\` and unload flush), \`maxBytes\` (default 32 KiB UTF-8; oversized stays memory-only and clears stale disk), \`maxScopes\` (default 30 LRU), and \`enabled\`; cleared automatically on host logout. Collapsible \`<ScreenSection persistKey persistTier?>\` opts into the same store. Use \`useReadingPosition\` for an opt-in content reader with its own capture and restore functions. |
| **Keep-Alive Lifecycle** | \`KeepAliveBoundary\`, \`useKeepAliveBoundary\`, \`useKeepAliveCleanup\` | Wraps keep-alive subtrees in React 19 \`<Activity mode={active ? 'visible' : 'hidden'}>\` and exposes a \`KeepAliveBoundaryHandle\` (\`isHidden()\`, \`registerCleanup()\`) so imperative resources (editors, Blob URL caches, custom subscriptions) survive hide/show transitions while tearing down deterministically on true unmount or hidden-child wake sweep. |
| **Radix Controls & Tabs** | \`Switch\`, \`Checkbox\`, \`Select\`, \`MultiSelect\`, \`Tabs\`, \`TabsList\`, \`TabsTrigger\`, \`TabsContent\`, \`TabCount\`, \`SegmentedControl\`, \`TabStrip\`, \`openTab\`, \`pinTab\`, \`activateTab\`, \`reorderTab\`, \`closeTab\`, \`closeOtherTabs\`, \`closeTabsToRight\`, \`closeAllClosableTabs\`, \`pruneTabs\`, \`updateTabMeta\`, \`computeKeptAliveKeys\` | Zero native \`<select>\`; \`TabsVariant\` is \`'underline' \\| 'segmented' \\| 'pills'\` (no \`'default'\`); use \`<TabsList scrollable>\` + \`underline\` only in container/drawer dividers; use \`<TabStrip>\` + pure \`tab-strip-model\` helpers for dynamic closable multi-tab strips. |
| **Overlays & Modals** | \`Dialog\`, \`DialogPortal\`, \`DialogOverlay\`, \`DialogContent\`, \`DialogTitle\`, \`DialogDescription\`, \`DialogClose\`, \`DialogTrigger\`, \`ModalDialog\`, \`MobileSheet\`, \`Popover\`, \`PopoverRoot\`, \`PopoverTrigger\`, \`PopoverAnchor\`, \`PopoverPortal\`, \`PopoverClose\`, \`PopoverContent\`, \`PopoverHeader\`, \`PopoverItem\`, \`CompletionPopoverShell\`, \`useListKeyboardNav\`, \`Tooltip\`, \`TooltipProvider\`, \`TooltipRoot\`, \`TooltipTrigger\`, \`TooltipContent\`, \`DropdownMenu\`, \`DropdownMenuRoot\`, \`DropdownMenuTrigger\`, \`DropdownMenuPortal\`, \`DropdownMenuContent\`, \`DropdownMenuItem\`, \`DropdownMenuSeparator\`, \`DropdownMenuLabel\`, \`DropdownMenuGroup\`, \`PointDropdownMenu\`, \`useContextMenuTrigger\`, \`resolveContextMenuPoint\`, \`shouldBypassContextMenu\`, \`isEditableContextMenuTarget\`, \`isKeyboardContextMenuEvent\`, \`resolveKeyboardContextMenuPoint\`, \`AlertDialog\`, \`AlertDialogPortal\`, \`AlertDialogOverlay\`, \`AlertDialogContent\`, \`AlertDialogTitle\`, \`AlertDialogDescription\`, \`AlertDialogAction\`, \`AlertDialogCancel\`, \`AlertDialogTrigger\`, \`ConfirmDialog\` | Use \`<ModalDialog size="sm\\|md\\|lg\\|fullscreen">\` (replaces retired \`.modal-*\`); \`<DropdownMenuItem>\` supports \`icon\`/\`description\`/\`shortcut\`/\`trailing\`/\`checked\`/\`danger\`; pair \`useContextMenuTrigger\` + \`<PointDropdownMenu {...menuProps}>\` (with built-in editable/selection/Shift+click/keyboard \`Shift+F10\` guardrails and \`data-context-menu-open="true"\`) so left-click \`...\` menus and right-click context menus share one JSX tree; use \`<CompletionPopoverShell>\` + \`<PopoverHeader>\` + \`<PopoverItem icon? badge? meta? trailing?>\` + \`useListKeyboardNav\` for ALL input/composer-attached list popovers—both non-focus-stealing inline completion/slash menus and searchable pickers via declarative \`header\`/\`search\`/\`triggerRef\`/\`onReturnFocus\` (never hand-roll parallel \`<PopoverRoot>\`/\`<PopoverContent>\` shells); \`<ConfirmDialog danger>\` for irreversible deletes. |
| **Form, Card & List** | \`ViewBoundary\`, \`Callout\`, \`StatusLight\`, \`TimelineRow\`, \`ExecutionCard\`, \`ModelBadge\`, \`STATUS_LIGHT_TONES\`, \`STATUS_LIGHT_PRIORITY\`, \`normalizeStatusLightTone\`, \`isKnownStatusLightStatus\`, \`Button\`, \`IconButton\`, \`SplitButton\`, \`Badge\`, \`ToggleChip\`, \`ToggleChipGroup\`, \`Kbd\`, \`Stack\`, \`Input\`, \`Textarea\`, \`Field\`, \`HelperText\`, \`ErrorText\`, \`Card\`, \`SelectCard\`, \`CardGrid\`, \`TriageCard\`, \`TriageCardGrid\`, \`TriageProjectPill\`, \`TRIAGE_CARD_SELECTOR\`, \`TRIAGE_CARD_TRIGGER_SELECTOR\`, \`TRIAGE_CARD_ACTION_SELECTOR\`, \`List\`, \`ListRow\`, \`WorkingSetActionBar\`, \`WorkingSetControlRow\`, \`WorkingSetGroupTrigger\`, \`WorkingSetSection\`, \`WorkingSetList\`, \`WorkingSetRow\`, \`WORKING_SET_SECTION_HEAD_SELECTOR\`, \`WORKING_SET_SECTION_TOGGLE_SELECTOR\`, \`WORKING_SET_ROW_SELECTOR\`, \`WORKING_SET_ROW_TRIGGER_SELECTOR\`, \`WORKING_SET_ROW_ACTION_SELECTOR\`, \`MonoId\`, \`SearchBox\`, \`EmptyState\`, \`LoadingState\`, \`useArrowItemNavigation\` | \`Button\` 5 variants: \`secondary\` (default) / \`primary\` / \`ghost\` (\`IconButton\` default) / \`danger\` / \`inline\` (no \`default\`); sizes \`md\` (32px) / \`sm\` (28px) / \`xs\` (22px). \`SplitButton\` pairs a primary action with a 1px divider and attached \`DropdownMenu\` (\`variant="secondary\\|primary\\|contrast"\`, \`size="sm\\|md"\`, \`pill\`, \`pending\`, optional \`label\` or refined icon-only >2:1 ratio, \`preventFocusOnPress\`). \`ToggleChip\` + \`ToggleChipGroup\` render Quiet Surface multi/single-select toggle chips (default \`size="sm"\` 28px, optional \`xs\` 22px / \`md\` 32px, \`mono\`, semantic \`icon\` kept unchanged when selected, accent highlight only with zero checkmarks or \`+\` icons, auto-wires \`aria-checked\` when \`role="checkbox\\|radio\\|switch"\` else \`aria-pressed\`). \`Input\` has \`prefix\`/\`suffix\`/\`mono\`/\`invalid\`. \`SearchBox\` uses \`surface="default\\|subtle\\|frameless"\` (never \`type="search"\`). \`ExecutionCard\` + \`ModelBadge\` unify workbench subagent/worker/workflow cards (4-layer Header/Meta/Live/Body, single left-edge \`disclosure\`, narrow \`<= 420px\` reflow, 32px touch targets, zero header Abort buttons). \`TriageCardGrid\` + \`TriageCard\` + \`TriageProjectPill\` render Archetype 3 grouped triage cards (no 32x32 icon box, no heavy footer divider, built-in 4-way roving nav disableable via \`keyboardNav={false}\` for multi-section stages, hover/focus right actions overlay, \`TRIAGE_CARD_TRIGGER_SELECTOR\` for \`useContextMenuTrigger\`). \`WorkingSetActionBar\` / \`WorkingSetControlRow\` / \`WorkingSetGroupTrigger\` / \`WorkingSetSection\` / \`WorkingSetList\` / \`WorkingSetRow\` unify quiet sidebar working sets (collapsible icon-free group headers, two-line rows, vertical roving nav, \`WORKING_SET_ROW_TRIGGER_SELECTOR\`). \`CardGrid\` roves focus between \`SelectCard\` triggers with the arrow keys out of the box; when several lights compete for one slot pick by \`STATUS_LIGHT_PRIORITY\` (failed > blocked > done > working > background; aborted/pending/idle never compete); wrap custom button lists/grids with \`useArrowItemNavigation({ itemSelector, orientation, roving })\` (roving = single Tab entry, WAI-ARIA composite). |
| **Outline Tree** | \`OutlineTreeRow\`, \`getOutlineHeadingParents\`, \`useOutlineTree\`, \`getOutlineReadingLine\`, \`findOutlineReadingIndex\`, \`listenForOutlineScrollInput\` | Use \`getOutlineHeadingParents\` to resolve Markdown heading ancestry. Pass ordered nodes, the current content anchor, and the outline list ref to \`useOutlineTree\`. Render each visible item with \`OutlineTreeRow\` inside a labelled \`role="tree"\` container with class \`helmx-outline-tree\`. The caller owns search, selection, and navigation targets. |
| **Markdown Editor** | \`MarkdownEditor\`, \`MarkdownFrontmatterCard\`, \`extractMarkdownFrontmatter\`, \`composeMarkdownWithFrontmatter\`, \`TemplateSlotBuilderPopover\`, \`preloadMarkdownEditorRuntime\`, \`createMarkdownEditorLoader\` | Shared WYSIWYG (Milkdown/ProseMirror) + Source Markdown editor with \`variant="document\\|field\\|composer"\`, optional \`enableTemplateSlotInserter\` & \`templateSlotFormats\`; \`MarkdownFrontmatterCard\` + \`extractMarkdownFrontmatter\` / \`composeMarkdownWithFrontmatter\` parse, render (aligned with Skills & File Preview), and losslessly re-compose leading YAML frontmatter blocks; \`TemplateSlotBuilderPopover\` provides the standalone template-slot variable builder popover for plain textareas; use \`preloadMarkdownEditorRuntime\` / \`createMarkdownEditorLoader\` for lazy runtime loading without duplicating ProseMirror/Milkdown setup. |
| **Page Layout Shells** | \`Screen\`, \`useScreenSidebarHosted\`, \`useScreenTabHost\`, \`ScreenSection\`, \`ScreenToolbar\`, \`PaneToolbar\`, \`SelectionAskBar\`, \`useSelectionAsk\`, \`MasterDetail\`, \`BatchBar\`, \`DataTable\`, \`KvGrid\`, \`DetailDrawer\`, \`DockTray\`, \`DockTrayRow\`, \`ZoomPanStage\`, \`DiffView\`, \`buildTextDiffHunks\`, \`computeWordDiffSegments\`, \`decorateDiffHunks\` | Single \`<Screen toolbar={<ScreenToolbar ...>} sidebar={...} sidebarTitle={...} tabTitle={...} tabIcon={...} tabTooltip={...} tabDirty={...} onBeforeTabClose={...}>\` shell (\`sidebar\` portals into host left sidebar on primary screens; read \`useScreenSidebarHosted()\` for split-pane fallback and mark mobile nav items with \`data-sidebar-nav-close="true"\`; multi-doc screens declaring \`ScreenSpec.workspaceTabs\` read \`useScreenTabHost()\` (\`{ hosted, mergedNavigation, multiDocHosted, active, pinTab, closeTab }\`) to coordinate peer host tabs. In a split, keep the screen title when \`mergedNavigation\` is true. Otherwise \`<Screen headerLeading={...}>\` can replace a repeated title with document navigation); use \`<ScreenToolbar>\` only for full-screen \`<Screen toolbar>\` and \`<PaneToolbar start meta actions surface? border? density? label? />\` for secondary/reader/modal/workbench compact toolbars (\`@container (max-width: 680px)\` P0–P3 shrink priority, zero-chrome inside \`<ModalDialog toolbar>\`); use \`<SelectionAskBar>\` + \`useSelectionAsk\` for unified floating/bottom-dock text-selection Ask AI across read-only prose, previews, and diffs (never in-flow top banners); right-side \`<DetailDrawer>\` (minimal icon-free header); \`<DataTable>\` <= 3 columns in \`< 560px\` panels; use \`<DiffView>\` + \`buildTextDiffHunks\` / \`decorateDiffHunks\` / \`computeWordDiffSegments\` for unified read-only text and Git diffs (adaptive dual/single line numbers, hunk headers, word-level highlights, line-wrap toggle, and folding). |
| **Clipboard, Icons & Formatters** | \`CopyButton\`, \`copyToClipboard\`, \`HelmxIcon\`, \`formatTime\`, \`formatCompactTimestamp\`, \`formatDurationMs\`, \`formatStopwatchMs\`, \`formatOffsetMs\`, \`resolveConversationTiming\`, \`formatBytes\`, \`normalizeProjectPathKey\`, \`formatProjectPathLabel\`, \`formatShortcutDisplay\`, \`isPinnedOpenClick\`, \`isSplitOpenClick\`, \`isSplitOpenKey\`, \`createNavigableItemHandlers\`, \`useHorizontalSwipe\`, \`useTabSwipe\`, \`isImeComposingEvent\` | Reuse host formatters & \`HelmxIcon\` (zero Emoji, no duplicate time/byte/path/shortcut formatters); use \`normalizeProjectPathKey\` / \`formatProjectPathLabel\` for consistent project-directory grouping and collision disambiguation across host and plugins; pass \`responsiveLabel\` on \`<CopyButton label="..." responsiveLabel />\` inside compact toolbars so \`<= 680px\` auto-collapses to \`28×28\` icon buttons via \`.pane-action-label\`; use \`createNavigableItemHandlers({ onOpen, onOpenSplit, shouldIgnoreRowEvent })\` (backed by \`isPinnedOpenClick\` / \`isSplitOpenClick\` / IME-guarded \`isSplitOpenKey\`) for navigable sidebar/tree/list rows so \`Mod+Click\`/dblclick/middle-click pin and \`Shift+Click\`/\`Mod+Enter\` open in right split uniformly across host and plugins; use \`useHorizontalSwipe\` / \`useTabSwipe(target, { items, value, onValueChange })\` for passive touch horizontal tab/mode switching on mobile panels (with built-in system-edge, vertical-scroll, text-selection, and horizontal-scroll guards); use \`isImeComposingEvent\` for shared IME composition guards across native and React keyboard events. |

## \`@helmx/plugin-client\` shared exports (\`PLUGIN_CLIENT_SHARED_EXPORTS\`)

Strictly disjoint from \`@helmx/ui\`; carries plugin runtime hooks, host-port subscriptions, slots, and host-coupled widgets:

| Category | Exported symbols | Key usage rules |
| :--- | :--- | :--- |
| **Context, Actions & Locale** | \`usePluginContext\`, \`usePluginAction\`, \`usePluginLocale\`, \`usePluginTranslator\`, \`useSharedNowMs\` | \`usePluginContext()\` gives \`callAction\`, \`fetchRoute\` (Bearer-injected for \`/api/plugins/:id/routes<path>\`), \`submitInput\`, \`openScreen(target, options?)\`, \`closeScreen?(target, options?)\`, \`openSplitScreen(target, options?)\`, \`openAgentStandby\`, \`openConversationDrawer\`, \`openArtifact\`, \`openWorkbench(panelId?, params?)\`, \`notify\`. \`usePluginAction()\` adds re-entrancy mutex + \`pending\`/\`pendingKey\`/\`error\`. |
| **Docs & SessionDocs** | \`usePluginDoc\`, \`usePluginDocState\`, \`usePluginSessionDoc\`, \`usePluginSessionDocState\` | \`*State\` hooks expose honest 3-state \`{ data, status: 'loading' \\| 'ready' \\| 'error', error?, retry }\`; \`usePluginSessionDoc*\` takes \`conversationId\` or \`{ conversationId?, pluginId? }\` with per-conversation SSE. |
| **Host Port Slices** | \`useConversations\`, \`useConversation\`, \`usePlugins\`, \`usePluginConfig\`, \`useHostModels\`, \`useHostNodes\`, \`useHostProfiles\` | \`useHostModels\` / \`useHostNodes\` / \`useHostProfiles\` strictly distinguish \`undefined\` (not injected / initial load incomplete) from \`[]\` (loaded & empty); \`usePluginConfig<T>()\` excludes \`secret: true\` fields. |
| **Screen, Timeline & Composer** | \`useScreenParams\`, \`useScreenDrawer\`, \`usePluginCommand\`, \`usePanelShortcut\`, \`useComposerCommand\`, \`useToolActivity\`, \`useTimelineToolCalls\` | \`useScreenParams()\` returns \`null\` outside a plugin screen; \`useScreenDrawer()\` syncs \`DetailDrawer\` with URL hash; \`usePluginCommand(commandId, handler, { enabled?, containerRef? })\` subscribes to declared \`ctx.ui.command\` (\`target: 'command:<id>'\`, auto-gated by \`useScreenTabHost().active\` and owning pane); \`useTimelineToolCalls(toolName)\` yields sharded \`TimelineToolCallSummary[]\`. |
| **Document Position & Navigation** | \`captureMarkdownViewport\`, \`collectMarkdownBlocks\`, \`parseMarkdownViewport\`, \`restoreMarkdownViewport\`, \`readMarkdownDocumentHeadings\`, \`slugifyMarkdownHeading\`, \`parseNavigationTarget\`, \`formatNavigationTargetHash\` | Use \`readMarkdownDocumentHeadings(text, lineOffset?)\` to produce the same heading IDs as \`MarkdownView\`. Set \`sourcePositions\` on the standalone Markdown view to attach source line ranges. Use the navigation helpers for explicit targets, including \`conversation:<id>?entry=<id>\`. |
| **Host Widgets & Slots** | \`ModelPickerControl\`, \`SchemaFieldControl\`, \`SchemaForm\`, \`TemplateSlotComposer\`, \`resolveTemplateSlotComposerCopy\`, \`mergeTemplateSlotComposerCopy\`, \`parsePromptTemplate\`, \`hasTemplateSlots\`, \`createTemplateSession\`, \`updateTemplateSessionValue\`, \`renderTemplateText\`, \`findFirstMissingRequiredSlot\`, \`isTemplateUntouched\`, \`findTemplateSlotOccurrences\`, \`formatTemplateSlotToken\`, \`DirectoryPickerModal\`, \`DirectoryInput\`, \`formatModelShortName\`, \`resolveEffectiveThinkingLevel\`, \`resolveDefaultChainThinkingLevel\`, \`resolveModelPickerCopy\`, \`resolveSchemaFieldCopy\`, \`resolveSchemaFormCopy\`, \`mergeSchemaFormCopy\`, \`SCHEMA_FORM_ENUM_UNSET_VALUE\`, \`allowsUnsetChoice\`, \`toSchemaFieldSpec\`, \`resolveSchemaFieldPlaceholder\`, \`extractSchemaFormFields\`, \`buildSchemaFormInitialState\`, \`buildSchemaFormInitialValues\`, \`validateAndBuildSchemaFormPayload\`, \`serializeSchemaFormValuesToJson\`, \`hydrateSchemaFormValuesFromJson\`, \`schemaFormErrorsFrom\`, \`isSchemaTimezoneValue\`, \`readSchemaValuePath\`, \`schemaValuePath\`, \`resolveBrowseNodeTarget\`, \`resolveDirectoryPickerCopy\`, \`cleanStringListValues\`, \`PluginSlot\`, \`PluginScope\`, \`MarkdownView\`, \`MarkdownText\`, \`CodeBlockView\`, \`ToolCallDetails\` | Pass \`variant="field"\` on \`ModelPickerControl\` in forms/drawers; use \`<DirectoryInput mode="directory\\|file" nodeId={...} />\` (or \`<DirectoryPickerModal mode="directory\\|file" />\` for custom triggers) instead of hand-rolling directory/file inputs; use \`<SchemaFieldControl>\` for individual schema-driven fields, \`<SchemaForm>\` + \`extractSchemaFormFields\` / \`buildSchemaFormInitialValues\` / \`validateAndBuildSchemaFormPayload\` for full JSON Schema \`type: 'object'\` forms (\`boolean \\| select \\| multi-select \\| string-list \\| number \\| model \\| node \\| profile \\| directory \\| file \\| text\`), and \`<TemplateSlotComposer>\` + \`createTemplateSession\` / \`updateTemplateSessionValue\` / \`renderTemplateText\` / \`parsePromptTemplate\` / \`hasTemplateSlots\` for parameterized double-brace slot inline fill-in-the-blank inputs (pass \`allowedFormats\` and \`browseNodeId\` as needed); wrap custom subtrees/portals in \`<PluginScope>\`; \`<ToolCallDetails>\` opens artifacts via \`ctx.openArtifact\`. Pass \`schemaFormErrorsFrom(error)\` to \`SchemaForm.fieldErrors\` to display server validation at the matching fields. Use \`<ConversationActivityLine conversationId={id} status="working" />\` for a single line of live conversation activity. Pass \`status="blocked"\` for a task waiting for approval. |
`

const PLUGIN_DEV_CODE_SPLITTING_TEMPLATE = `# Plugin client.tsx Performance and Code Splitting

This manual targets AIs developing Helmx plugins. Default principle: **the AI writes only standard TypeScript/React and standard ESM \`import()\`; the host handles compilation, chunking, auth, caching, preloading, and invalidation.**

## First decide whether you need this manual

Read this manual before touching plugin code when any of the following applies:

- client.tsx pulls in Mermaid, editors, charts, parsers, maps, or other heavy dependencies;
- users report slow first open, large network downloads, or slow main-thread parsing for a plugin;
- you need \`import()\`, async chunks, or bundle splitting;
- you need to check a plugin client artifact's size, gzip size, or chunk caching;
- you need to troubleshoot chunk load failures after plugin disable/reload/refresh.

Ordinary small plugins need no extra abstraction just for splitting.

## How the AI should write plugin code

### Separate first screen from infrequent features

First-screen-critical, tiny code uses static imports:

\`\`\`tsx
import { useState } from 'react'
import { usePluginContext } from '@helmx/plugin-client'
import './styles.css'
\`\`\`

Heavy, rarely used, or only-after-user-action features use standard dynamic imports:

\`\`\`tsx
async function openAdvancedView(source: string) {
  const { renderAdvancedView } = await import('./advanced-view.ts')
  return renderAdvancedView(source)
}
\`\`\`

If a third-party library itself supports dynamic import, prefer loading the library dynamically:

\`\`\`tsx
const { default: chart } = await import('chart-library')
\`\`\`

Built-in plugins can declare the dependency via controlled \`npmDependencies\`; external plugins declare each bare package name or subpath specifier in \`plugin.json.clientDependencies\` or \`package.json.helmx.clientDependencies\` (the host maps them to controlled dependencies whose resolution root points at the plugin's own directory, and auto-installs them during managed installation); undeclared bare npm specifiers are explicitly rejected by the compiler.

### Keep the entry module light

The entry module contains only:

- components exported for host extension points;
- first-screen-necessary state and event handling;
- small pure functions;
- low-volume style entries.

Never statically import at the entry module's top level a heavy library needed only on button click, dialog open, or a specific data type.

### Dynamic imports keep standard ESM semantics

Dynamic imports must be plain standard form:

\`\`\`ts
const mod = await import('./feature.ts')
\`\`\`

Do not hand-rewrite them into host bridge calls. The compiler analyzes dynamic imports, generates the main module, shared chunks, and on-demand chunks, and rewrites them into host loading bridges at the artifact stage.

## Internal mechanisms the AI must never touch

Plugin source must not:

- call \`globalThis.__helmx_import_chunk\` directly;
- read or write \`globalThis.__helmx_chunk_share\` directly;
- hand-write \`/api/plugins/<id>/client.mjs\` chunk URLs;
- read, splice, or forge \`contentHash\`;
- put Bearer tokens into URLs;
- depend on relative paths of Blob URLs;
- hand-create or cache chunk filenames;
- execute module code via \`eval\`, \`new Function\`, or string concatenation;
- copy files outside clientRoot into runtime paths to bypass the compiler boundary.

These mechanisms belong to the host implementation. Plugins declare only normal module dependencies.

## Import and shared-dependency rules

Importing host shared UI primitives from \`@helmx/ui\` and host shared plugin hooks, slots, and host-coupled widgets from \`@helmx/plugin-client\` is allowed; using the host-declared shared React, React DOM, and lucide-react specifiers is allowed. Do not copy React inside a plugin or hand-write host shared globals.

Plugin-local relative dependencies must live inside \`clientRoot\`. External plugins must not depend on undeclared bare npm packages; the compiler rejects them explicitly instead of silently searching node_modules.

Plugin styles should import relatively from inside clientRoot:

\`\`\`tsx
import './styles.css'
\`\`\`

Never modify the host's \`packages/web/src/styles.css\` to carry plugin business styles. Never treat local image, font, or CSS resource URLs as plugin static-asset endpoints; use inline \`data:\` or explicit HTTP(S) addresses per existing plugin development rules.

## Runtime behavior

The host automatically:

1. analyzes the entry and dynamic imports with esbuild;
2. generates the main module, shared async chunks, and private async chunks;
3. produces content hashes and gzip for artifacts;
4. serves chunks on demand over Bearer-authenticated HTTP endpoints;
5. merges concurrent requests for the same module and chunk;
6. loads shared chunks in dependency-topological order;
7. cleans chunks after disable, reload, logout, or cache-generation changes;
8. returns explicit staleness errors for old hashes instead of silently treating old modules as new.

Therefore the AI must not implement a second loader or hand-write fallbacks based on network state inside components. Load failures must keep the host's explicit error semantics.

## Failure-handling rules

When a dynamic dependency fails to load:

- do not return an empty component pretending success;
- do not swallow the import error;
- do not disguise source text as a rendered result;
- show a clear error with a retry entry at the component layer;
- keep user-copyable source or input content (if the component handles user input).

Asynchronous render results must have unmount/parameter-change/cache-generation guards; late results must not overwrite new state.

## Development verification

External plugins run the real self-check first:

\`\`\`bash
helmx plugins doctor <plugin-id-or-directory>
\`\`\`

After code changes, use the controlled hot reload:

\`\`\`bash
helmx plugins reload <plugin-id>
\`\`\`

Inspect the entry artifact:

\`\`\`bash
helmx plugins client <plugin-id> --module client.tsx --json
\`\`\`

To inspect an async chunk:

\`\`\`bash
helmx plugins client <plugin-id> --module client.tsx --chunk <chunk-name> --json
\`\`\`

Never judge optimization complete from source line counts or theoretical values. Judge by actual compilation results, gzip bytes, the browser Network panel, and real chart/feature operations.

Related tests:

\`\`\`bash
pnpm typecheck
pnpm --filter @helmx/kernel test test/plugin-client.test.ts
pnpm --filter @helmx/web test test/plugin-client-chunks.test.ts
pnpm --filter @helmx/web test test/plugin-client-css.test.ts test/plugin-client-runtime.test.ts
\`\`\`

Test cases follow project conventions, explicitly setting \`{ timeout: 60_000 }\`. When a command fails, report the failing items and logs honestly; never fake a pass with empty implementations, mock data, or silent degradation.

## Completion criteria

A plugin client.tsx change may only be declared complete when all of the following hold:

- the entry and component exports satisfy the clientRoot / ClientComponentRef contract;
- heavy low-frequency dependencies use standard dynamic imports, never unconditionally loaded on the first screen;
- no direct touching of host chunk bridges, hashes, or Bearer URLs;
- \`helmx plugins doctor\` passes;
- related kernel/web tests pass;
- failure paths still show clear diagnostics;
- if you claim a performance optimization, provide actual gzip sizes of the main bundle and chunks, or browser network verification.
`

const pluginDevSkillVars: Record<string, string> = {
  SKILL_ID: PLUGIN_DEV_SKILL_ID,
  MANAGED_BY: PLUGIN_DEV_SKILL_OWNER,
  HOOK_COUNT: String(PLUGIN_HOOK_NAMES.length),
  HOOK_NAMES: PLUGIN_HOOK_NAMES.join('、'),
  UI_METHOD_COUNT: String(PLUGIN_UI_METHOD_NAMES.length),
  RESERVED_SLASH_COMMANDS: RESERVED_SLASH_COMMANDS.join('/'),
}

export const PLUGIN_DEV_SKILL_MD: string = renderSkillTemplate(
  PLUGIN_DEV_SKILL_TEMPLATE,
  pluginDevSkillVars,
)

export const PLUGIN_DEV_BACKEND_API_MD: string = renderSkillTemplate(
  PLUGIN_DEV_BACKEND_API_TEMPLATE,
  pluginDevSkillVars,
)

export const PLUGIN_DEV_FRONTEND_SDK_MD: string = renderSkillTemplate(
  PLUGIN_DEV_FRONTEND_SDK_TEMPLATE,
  pluginDevSkillVars,
)

export const PLUGIN_DEV_CODE_SPLITTING_MD: string = renderSkillTemplate(
  PLUGIN_DEV_CODE_SPLITTING_TEMPLATE,
  pluginDevSkillVars,
)

export const PLUGIN_DEV_SKILL_ASSET: SkillBundleAsset = {
  id: PLUGIN_DEV_SKILL_ID,
  skillMd: PLUGIN_DEV_SKILL_MD,
  references: {
    'backend-api.md': PLUGIN_DEV_BACKEND_API_MD,
    'frontend-sdk.md': PLUGIN_DEV_FRONTEND_SDK_MD,
    'ui-hig.md': HELMX_UI_HIG_BODY_MD,
    'ui-patterns.md': HELMX_UI_HIG_PATTERNS_MD,
    'code-splitting.md': PLUGIN_DEV_CODE_SPLITTING_MD,
  },
}
