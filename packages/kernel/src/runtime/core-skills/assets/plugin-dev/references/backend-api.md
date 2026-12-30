# Plugin Backend API, Lifecycle & Build Reference

## Plugin source and build modes

Do not treat "development" and "build" as plugin enablement states. They describe where plugin code and frontend assets come from; optional plugins can be enabled or disabled in either mode. Only the Hub can mark a built-in plugin `required`. Currently only `builtin:projects` is required. The host rejects disable, forced disable and uninstall requests for it.

### Built-in plugins in the Helmx repository

- `pnpm dev` launches the Hub from TypeScript sources through `tsx` (`scripts/run-hub.mjs`); workspace mappings resolve `@helmx/plugins` to `packages/plugins/src`. Built-in UI clients therefore use their source `client/` directories and the host's runtime compiler.
- `pnpm build` builds package `dist/` output. The `@helmx/plugins` build also copies built-in `client/` assets and precompiles declared UI modules into `packages/plugins/dist/<plugin>/dist-client/`. The built-in asset resolver supports both source and built package locations.
- This is the repository's built-in plugin pipeline. `helmx plugins build` is not the command for building `@helmx/plugins` or the Hub.

### External plugins

External plugin backend entries remain plugin source files: TypeScript is transpiled and loaded by the Hub at runtime. `helmx plugins build` does **not** compile, package, or deploy that backend code.

The frontend has two modes:

| Mode | Source / artifact | When to use it |
| :--- | :--- | :--- |
| Runtime compilation | `clientRoot` source, compiled by the Hub's injected esbuild provider and cached by the host | Normal local development; edit source, run `doctor`, then `reload` the registered plugin as needed |
| Prebuilt client | Static `dist-client/` bundle with manifest and hashed modules, produced by `helmx plugins build` | Prepare a deployable frontend when the target host should not need runtime esbuild or frontend npm dependency installation |
| Standalone bundle | Dependency-free UTF-8 artifact (`plugin.json` + single-file `index.mjs` + optional plaintext `dist-client/` without `.gz`), produced by `helmx plugins build <dir> --bundle <outDir>` | Package a local plugin (with pure-JS npm deps) for zero-`npm` `helmx plugins install` or companion Skill Kit sharing |

Build and verify a prebuilt frontend or standalone bundle locally:

```bash
helmx plugins doctor /absolute/path/to/my-plugin
helmx plugins build /absolute/path/to/my-plugin
helmx plugins build /absolute/path/to/my-plugin --bundle /absolute/path/to/my-plugin-bundle
```

- By default, `build` writes `<plugin dir>/dist-client/`; `--out <dir>` selects another output location, which must be declared with `clientDist` in `plugin.json` or `package.json.helmx` if not the conventional `dist-client/` directory.
- `--bundle <outDir>` (mutually exclusive with `--out` and `--module`) bundles the backend entry and pure-JS ESM/CJS dependencies into `index.mjs`, compiles frontend modules as plaintext `dist-client/` without `.gz`, strips `package.json`/`node_modules`, and runs full 4-stage `doctor` in a staging directory before swapping into place (rejects native `.node` addons or private `@helmx/*` imports with `422 plugin_bundle_unsupported`, and refuses to overwrite non-bundle files in `<outDir>`).
- The Hub uses a valid conventional or declared prebuilt bundle instead of runtime compilation, and does not silently fall back to `clientRoot` when that prebuilt bundle is invalid or stale.
- `build` is local and does not contact or update the Hub. `doctor` validates source and runs real client compilation; it does not verify that a separate prebuilt directory is up to date. Keep `clientRoot` as source of truth and rebuild after editing frontend files.

## Plugin layout, lifecycle & managed installs

Prefer `helmx plugins init <name>` to scaffold `plugin.json`, `index.ts`, `client/index.tsx`, `tsconfig.json`, and offline `.helmx/types/`; or declare `plugin.json` (`{ "id": "my-plugin", "main": "index.ts", "sdk": { "min": 1, "max": 1 }, "clientRoot": "./client" }`). The host checks the inclusive SDK range before loading the entry. A package without `plugin.json` must declare the same fields in `package.json#helmx`. Runtime data lives separately in `ctx.dataDir` (`<dataDir>/plugins/<id>/`).

Minimal backend entry (`index.ts`; host transpiles TS along its dependency closure):

```ts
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
```

Lifecycle & distribution rules:

- External plugin IDs forbid the `builtin:` prefix and collisions with registered plugins; manually placed directories are discovered via `helmx plugins rescan` (or Hub restart), registered disabled by default.
- Managed installs: `helmx plugins install <source>` accepts `npm:<spec>`, `git:<repo>@<ref>`, HTTPS Git URLs, and Hub-local paths (reinstalling the same canonical local directory atomically hot-updates while preserving `ctx.doc` data and ensuring enabled unless `--enable=false`). `helmx plugins update <id>` updates; `helmx plugins remove <id> [--yes]` uninstalls. Install records (`PluginPackageRecord`) are persisted by the installer, and `PluginSummary` exposes optional managed metadata.
- `helmx plugins enable my-plugin` starts lifecycle; after editing code use `helmx plugins reload my-plugin` (static precheck first; keeps old instance untouched on failure; no Hub restart needed). Disable/enable only rebuilds existing definitions. Disabling or uninstalling with active `liveTasks` fails explicitly with `409 plugin_has_live_tasks`.
- Do not restart the Hub inside your own turn; finish delivering results first.

## Inter-plugin dependencies & communication

- **Dependencies**: declare plugin IDs (not npm semver ranges) in `plugin.json.dependencies`, `package.json.helmx.dependencies`, or the entry export's `dependencies` field (merged and deduplicated). Depended-on plugins must be registered and enabled first; cycles are rejected; disabling or uninstalling a dependency in use fails with `409 plugin_in_use`.
- **Never import another plugin's code directly**: plugins are isolated module graphs supporting generational hot reload; direct imports weld lifecycles together. Always use interface channels (`invokeAction`, `ctx.provide`/`ctx.consume`, host events, or UI `slot`s).
- **Cross-plugin action invocation**: use `ctx.host.invokeAction(pluginId, actionId, input)`:

```ts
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
```

- Declare `resource: { kind, tick, resolve }` on an action to return a synchronous, target-first ownership chain. The first resource belongs to your plugin. Recheck authorization at the commit point. For location-based resources implement `assertCurrent(resources)` and reject stale bindings. Declare shared methods through `ctx.resourceInterface`. A provider can retain a read-only locator via `ctx.resourceReceipt` after retiring a handler.
- For stable public actions set `stable: true` and declare `contractVersion` (default 1). Bind the advertised contract when calling via HTTP. Never retry without the pin. Treat a denied receipt as completed work whose result cannot be delivered.
- **Dynamic discovery & precheck**: `ctx.host.listActions()` returns all enabled plugins' action catalogs (`pluginId` / `id` / `inputSchema` / `outputSchema` / `idempotent`); `ctx.host.prepareAction(pluginId, actionId, input)` performs a side-effect-free precheck.
- **Event bus**: publish with `await ctx.host.emitEvent('my-plugin:done', payload)`; subscribe via `ctx.host.onEvent` (built-in events in `HostEventMap` carry typed overloads, with a `string` fallback for custom events). `onEvent` returns an unsubscribe function and auto-unsubscribes on plugin disable.
- **Typed capability registry**: `ctx.provide<T>(capabilityId, impl)`, `ctx.consume<T>(capabilityId)`, and `ctx.onCapabilityChanged(capabilityId, listener)`:
  - `capabilityId` must match `^[a-z0-9][a-z0-9._-]{0,63}$`.
  - `provide` returns an idempotent release callback and auto-releases on disable/stop/rollback/uninstall; `consume` returns active providers (`ReadonlyArray<{ pluginId: string; impl: T }>`); `onCapabilityChanged` notifies on active provider changes and auto-unsubscribes on teardown.
  - Well-known contracts: `helmx.dispatch-tools` (collaboration dispatch `toolNames`), `helmx.model-tiers` (live model-tier resolution consumed by kernel `ModelRegistry`), `helmx.search` (Omnibox search providers aggregated by `GET /api/omnibox/search`), and `helmx.conversation-action-guard` (conversation-scoped `run_action` guard checked by kernel tool dispatch).

## Backend hooks (4)

Supported mount points: input、before_turn、agent_spawn、turn_settled. Each hook's `continue` / `transform` / `handled` / `block` result follows the protocol contract (only `input` allows `block`).

## Actions & Tools

### `ctx.action` (five-end single-point contract)

`ctx.action({ id, description, inputSchema, outputSchema, visibility?, cli?, exposeAsTool?, presentationMetaSchema?, projectPresentationMeta?, idempotent?, scope?, promptSnippet?, promptGuidelines?, handler })` maps one Schema-validated action across HTTP, CLI, Workflow `action()`, Web `callAction`, and the conversation catalog:

- **Catalog & discovery**: enabled `public` actions matching the conversation's `scope` (and not `exposeAsTool`) appear automatically in `<available_actions>` (built-in and external plugins are treated identically; no `SYSTEM.md` edits needed). Models call them via `run_action({ actionId, input })` and inspect full nested schemas via `run_action({ actionId, describe: true })`.
- **`visibility`** (default `'public'`):
  - `'public'`: exposed to all five surfaces.
  - `'ui'`: keeps HTTP / Web `callAction` (`GET /api/actions` manifest for UI validation) and `ctx.host.invokeAction`; hidden from CLI and `<available_actions>`; rejects `run_action` (execute & describe), Workflow DSL, and `exposeAsTool`.
  - `'internal'`: strictly plugin-to-plugin `ctx.host.invokeAction` (omitted from `GET /api/actions`; rejects HTTP, `run_action`, Workflow DSL, `exposeAsTool`, and `composer.completer`). The kernel stamps an unforgeable `context.callerPluginId` on `PluginActionContext` (caller-supplied `context` fields are ignored).
- **`exposeAsTool: true | { name?, description?, replay?, formatOutput? }`**: derives a standalone model tool from the same `ctx.action` (omitted from `<available_actions>` to avoid duplication):
  - `name` sets an explicit provider-safe tool name; `description` overrides model copy; `replay: 'safe' | 'unsafe'` sets cross-restart replay safety; `formatOutput(input, output)` formats concise model text while `handler` still returns the raw `outputSchema`-validated value (propagated as `structuredOutputSchema` on the derived tool); `context.callId` carries the SDK tool call ID.
- Public actions can supply `presentationMetaSchema` and a pure `projectPresentationMeta(input, output)` for `run_action` and any derived tool. The projection runs on successful output before text truncation. It requires a schema. An action without a derived tool must declare both fields together. Keep the projection small and exclude document bodies. Set `sharePresentationMetaWithMcp: true` only if authorized external callers may also receive the projection. This sends it in MCP result `_meta` under `helmx/presentation`. An external agent may drop `_meta`.
- **`idempotent: true`**: marks read-only or idempotent actions so Workflows can safely replay them across interruptions.
- **`promptSnippet` / `promptGuidelines`**: paragraph / bullet guidance injected only while active and reachable (cleaned automatically on disable or out-of-scope).
- **Global uniqueness**: tool names and public CLI command paths are enforced unique at registration/enable commit against `KERNEL_TOOL_NAMES`, `CORE_CLI_COMMAND_PATHS`, and active plugins (`409 duplicate_tool_name` / `409 duplicate_cli_command`).

### `ctx.tool` & three-channel separation (`output` / `structuredOutput` / `presentationMeta`)

`ctx.tool({ name, description, inputSchema, structuredOutputSchema?, presentationMetaSchema?, scope?, promptSnippet?, promptGuidelines?, execute })` is reserved for model-only tools outside the five-end action mapping:

- Returning a plain string goes to `output`. Otherwise return an explicit `PluginToolResultEnvelope` (`{ output?, structuredOutput?, presentationMeta?, isError? }`; bare `details` keys in envelopes are rejected).
- **`output`**: `string` or `Array<{ type: 'text', text: string }>` delivered to the model (32 KiB spill boundary).
- **`structuredOutput`**: programmatic machine-readable data for nested callers; requires declaring `structuredOutputSchema`; SecretStash-redacted and schema-validated synchronously; never auto-mirrored to persisted `details` or model prompts.
- **`presentationMeta`**: bounded plain JSON object persisted to `pi.tool-result.model[0].details` for UI/timeline replay (`ToolViewProps.presentationMeta` and `TimelineToolCallSummary.presentationMeta`; never enters model prompts or token context). Requires declaring `presentationMetaSchema`; validated synchronously against schema + SecretStash redaction + hard limits: **64 KiB UTF-8**, **depth 12**, **2000 nodes** (rejects prototype keys, non-enumerable/Symbol own keys, circular refs, sparse arrays, `undefined`, non-finite numbers, functions, and BigInt).

## State, Storage & HTTP Routes

### `ctx.doc` & `ctx.configSchema`

- `ctx.doc(name, initial, { public: true, durable? })` exposes global plugin state (included in global SSE first frame; full updates broadcast; pass `durable: false` for in-memory transient state cleared on disable/restart). Frontend subscribes via `usePluginDoc(name)`. Call `await doc.flush()` after mutations you report as persisted.
- Declare config as a closed JSON Schema object with `ctx.configSchema(s.object({ ... }))`. Use `s.optional(...)` for optional properties, `s.integer(...)` for integers, and `x-helmx` for localized display text and widget hints. The host renders that Schema as the config form with shared `SchemaForm` controls (`x-helmx.widget`: `textarea`, `month`, `date-range`, `time-range`, `date-time-range`, `timezone`, `duration`, `tags`, `json`); build on them instead of custom config UI. Conditional required fields use standard `if`/`then`/`else` on one boolean or enum property of the same object (`const` match, listed in `if.required`; `then`/`else` declare `required`); the host keeps the other branch's saved values.
- Declare `x-helmx: { secret: true }` on a top-level string without a default. That field lives in credential storage and is masked on config reads and omitted from `PluginSummary.publicConfig`.
- `ctx.getConfig()` resolves defaults and stored values. Fixed objects accept recursive patches. Send `null` to reset a leaf, or replace an array or a scalar-valued dictionary as a whole. Use `format: 'model' | 'node' | 'profile' | 'directory' | 'file'` on string fields for host pickers.

### `ctx.sessionDoc`

- `ctx.host.hasStoredSessionDoc(pluginId, name, conversationId)` checks for a persisted row without exposing its value, including when the owner is disabled. An unavailable storage port returns `undefined`, distinct from confirmed absence.
- `ctx.host.isConversationBusy(id)` includes active work, retained queued inputs, compaction and pending settlement hooks. Also check pending asks before changing a conversation's scope.

- `ctx.sessionDoc(name, initial, { public: true, durable? })` shards state per `conversationId` (`get/set/update/delete(conversationId, ...)`; `durable: false` keeps state in process memory and clears on disable, deletion, or restart).
- Never enters global first frame or broadcasts; when `public: true`, a dedicated SSE (`GET /api/plugins/:id/docs/:name/events?conversationId=N`) pushes only to subscribers of that conversation. Deleting a conversation cascades cleanup and rejects subsequent writes.
- Use `sessionDoc` instead of `doc` for per-conversation task lists or run details to prevent global write amplification. `doc` and `sessionDoc` cannot share a name.

### `ctx.kv<T>(namespace)`

- Lightweight per-plugin keyed storage in `state.sqlite` (`helmx_plugin_kv`) with `get(key)`, `set(key, value)`, `delete(key)`, `list({ prefix?, limit?, cursor? })`, `clear()`, and `flush()` (avoids whole-doc JSON rewrites).
- `namespace` (`^[A-Za-z0-9._-]{1,64}$`) and `key` (1..256 printable chars) are validated; values are SecretStash-redacted and capped at 256 KiB UTF-8 (`413 plugin_kv_too_large`). Handles are epoch-guarded (with controlled `stopWindow` flush during `stop()`), survive disable/enable, and purge on uninstall.

### `ctx.route`

- `ctx.route({ method, path, public?, handler })` mounts Web Standard HTTP routes under `/api/plugins/<encodeURIComponent(pluginId)>/routes<path>` (`GET | POST | PUT | PATCH | DELETE | HEAD`).
- Extracts percent-decoded `:param` segments into `handler(req, { params })` (static routes take precedence; colliding routes reject at registration with `400 validation_error`), tracks open streaming response bodies in `liveTasks`, and automatically redacts `text/*` (incl. `text/event-stream`), `application/x-ndjson`, and `application/json` / `*+json` (JSON-aware <= 4 MiB, streaming fallback > 4 MiB) via `SecretStash` while passing binary streams untouched. Frontend views call routes via `usePluginContext().fetchRoute(path, init?)`.

## Background services, managed skills & Host APIs

### `ctx.service` & managed skill bootstrapping

`ctx.service({ id, start, stop })` manages background tasks (declare `liveTasks` so in-flight work blocks premature disable). Bootstrap plugin-owned manuals inside `start()` via `ctx.host.skills.ensureSkill({ id, skillMd, references })` rather than stuffing manuals into `promptGuidelines`:

```ts
const SKILL_MD = `---
name: deploy-guide
description: Deployment playbook (the model decides when to load by this sentence)
managedByPlugin: my-plugin
---

# Deployment
Read references/rollback.md first for rollback scenarios.
`

ctx.service({
  id: 'skill-bootstrap',
  async start() {
    await ctx.host.skills.ensureSkill({
      id: 'deploy-guide',
      skillMd: SKILL_MD,
      references: { 'rollback.md': '# Rollback\n...' },
    })
  },
  async stop() {},
})
```

- `managedByPlugin` must equal this plugin's ID (validated by the host). The skill automatically disappears from `<available_skills>` on plugin disable and returns on enable, while respecting `Profile.skills` allowlists (core skills with `managedByPlugin: core:*` such as `plugin-dev` / `helmx-cli` are always active at the host level while still respecting allowlists).

### Host execution, conversation fork & tunnels

- `ctx.host.execEnv(req, opts?)`: runs commands across compute nodes through kernel EnvFabric (with `SecretStash` redaction and `liveTasks` tracking).
- `ctx.host.forkConversation(id, { entryId?, title? })`: hot-forks from a specified visible entry or the latest clean anchor (skipping trailing unclosed `toolCall`s; mirrors `POST /api/conversations/:id/fork`; missing source/entry throws 404, invalid `entryId` 400, empty completed non-system history `409 fork_empty_history`). For sub-conversations derived through `agent_spawn`, pass `ctx.host.spawnAgent({ ..., fork: true })`.
- `ctx.host.openTunnel(nodeId, target, signal?)`: opens TCP (`{ host?, port }`, node defaults host to `127.0.0.1`) duplex streams via EnvFabric, tracked as in-flight; requires no node-side plugin code. `ctx.host.nodeIpc.listNodes()` returns read-only `NodeInfo[]` without credentials/tokens (also allowed during `stopWindow`).
- **Navigable resource actions (`target`)**: actions that create, update, read, or search UI-navigable plugin resources should return a server-built declarative `target` string (e.g. `screen:<pluginId>/<screenId>?...`) so chat Markdown replies, Omnibox hits, and `ContextReference` chips all share one canonical link source without callers hand-encoding URLs.
- `ctx.host.searchConversations(query, options)` accepts either `conversationId` or `conversationIds` (up to 1000 positive integers, duplicates ignored, `[]` matches nothing). Other filters apply within that scope before pagination.
- `ctx.host.waitForInput(id, submissionId, signal?)` resolves the answer for that exact submission, including after recovery. Cancelling this wait leaves the submitted input running.
- `ctx.host.manageConversation(id)` prevents deletion, including ancestor cascades. Each call returns an independent, idempotent release function. Plugin teardown releases remaining holds. Reacquire holds when recovering after restart.
- Use `ctx.host.manageConversation(id, { exclusive: true })` for a temporary single-run conversation. Only the exclusive holder can submit input through `ctx.host.deliverAgentReport`. Check `input.id` against the original request ID in `ctx.hook.onInput`. Other inputs, queue changes, continuation, rewrites, configuration and ownership changes, reset, manual compaction and attaching new children fail with `409 conversation_managed_by_plugin`. Ask answers, abort, automatic compaction and run settlement remain available. Release all holds before guarded deletion.
- **Project membership**. Pass `scope: { pluginId: 'builtin:projects', id: projectId }` in `ConversationInit` to target a project or explicitly carry the source project forward. With no project context the default is `personal`. Select `workspaceId` or explicit `nodeId` / `cwd`, never both. Children share their root’s membership. Create with the intended scope before sending messages. For scoped writes pass a valid `expectedScope` key, never `null`.
- `ctx.host.deliverAgentReport(id, text, { requestId, meta, whenBusy, whenPendingAsk, expectedStateSeq, assertBeforeCommit })` accepts `whenBusy` values `steer` (default), `followUp` or `reject`. Set `whenPendingAsk: 'reject'` to refuse delivery while an ask is pending. Use `preserveTitle: true` to keep an untitled conversation unnamed when the report arrives first. Pass the observed `stateChangeSeq` as `expectedStateSeq` to reject stale reports. New submissions may fail with `conversation_busy`, `ask_pending` or `state_seq_conflict` (409). Reuse the same `requestId` on retry. `ctx.host.getConversationSubmission(id, requestId)` returns `{ id, requestId, status, unplaced? }` for a durable submission (`unplaced: true` when terminated before placement) or `undefined` if none exists. Use `assertBeforeCommit` to synchronously recheck the route after input hooks. Throw to reject or return no value. A retry of an accepted request keeps its original submission even after the conversation advances.
- **Conversation ownership & honest origin**: `ownedBy: 'human' | 'helmx'` classifies UI foreground vs background/automated conversations (and protects background GC loops via `*Guarded` APIs), rather than blocking plugins. Both built-in and external plugins may call `ctx.host.createConversation`, `ctx.host.forkConversation`, `ctx.host.updateConversation`, `ctx.host.setConversationRuntimeModel`, `ctx.host.deliverAgentReport` (requires `requestId` and `meta.renderer`, locks `origin: 'agent'`), `ctx.host.markConversationOwnership`, and `ctx.host.invokeAction` across `core:*` actions; interactive external chat adapters use `ctx.humanChannel(spec)` to stamp `origin: 'human'` + unforgeable `input.channel`.

### Profile guardrails (host context)

Profile resources are files and references only. The project supplies workspace defaults. The conversation records the actual node and working directory.

- `Profile.starters`: static blank-conversation prompts (not a UI extension point; max 6 per Profile, label <= 24 code points, prompt <= 4000 code points; shown only in genuinely empty loaded conversations; clicking fills draft without sending or overwriting). CLI: `helmx profiles update <id> --starters '<json>' --json` (`[]` clears).
- `Profile.restrictToCwd`: model-facing guardrail (not an OS sandbox) restricting `read`/`write`/`edit`/`register_artifact` and explicit `agent_spawn` `cwd` to the conversation cwd (`path_outside_workspace`). CLI: `helmx profiles update <id> --restrict-to-cwd[=false]`.
