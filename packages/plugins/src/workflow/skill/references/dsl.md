# SubagentWorkflow DSL Reference

This is the authoritative model-facing reference for the deterministic JavaScript executed by `SubagentWorkflow`. The script runs in a worker and restricted VM. There is no module loader, `import`, `require`, filesystem API, or arbitrary host callback.

## Script shape

The script must declare a pure literal metadata object before its body:

```js
export const meta = {
  name: "audit-report",
  description: "Review selected files and produce a verified report",
  phases: [
    { title: "Audit" },
    { title: "Review" },
  ],
}

const reports = await pipeline(
  args.files,
  file => agent(`Review ${file} read-only.`, { phase: "Audit" }),
  (report, file) => agent(`Re-review ${file}: ${report}`, { phase: "Review" }),
)

return { reports: reports.filter(report => report !== null) }
```

`meta` must be a pure object literal. Variables, function calls, spreads, and template interpolation are rejected. Required fields are `name` and `description`; optional fields are `runtime` (`"workflow"` default deterministic Hub orchestrator, or `"node"` cross-platform target-native Node.js script), `idempotent` (boolean, `"node"` only), `timeoutMs` (`1000..1800000`, `"node"` only), `whenToUse`, `phases` (`title`, `detail`, and display-only `model`), and `inputSchema` (a `type: "object"` JSON Schema <= 64 KiB enforced at save time, workflow entry, and nested `workflow()`, including validation of declared `default` values).

## Target-native Node scripts (`runtime: "node"`)

Use `runtime: "node"` for single-node ops, deployment, build, or cross-platform (Linux / macOS / Windows) scripts that do not need multi-agent orchestration:

```js
import fs from "node:fs/promises"
import path from "node:path"

export const meta = {
  name: "service-deploy",
  runtime: "node",
  description: "Cross-platform deploy & health check on target node",
  inputSchema: {
    type: "object",
    properties: {
      healthUrl: { type: "string", default: "http://127.0.0.1:3013/health" },
    },
  },
}

export default async function ({ args, cwd, platform, signal, log, exec, sh, poll }) {
  await fs.access(path.join(cwd, "docker-compose.yml"))
  await exec(["docker", "compose", "up", "-d", "--build"], { timeoutMs: 900_000 })
  await poll(async () => {
    const res = await fetch(args.healthUrl, { signal: AbortSignal.timeout(3000) }).catch(() => null)
    return res?.ok === true
  }, { intervalMs: 2000, timeoutMs: 120_000 })
  log("Deploy healthy on " + platform)
  return { status: "deployed" }
}
```

- Runs as a real Node.js 22+ ES Module directly on `(nodeId, cwd)` (staged in `os.tmpdir()` so target Git worktrees stay clean).
- Injects `{ args, cwd, platform, signal, log, exec, sh, poll }`: `exec(argv, opts?)` runs cross-platform with `shell: false` (bridging Windows `.cmd`/`.bat` safely), streams `stdout`/`stderr` live to the Run Drawer, and throws on non-zero exit unless `allowFailure: true`; `sh(cmd, opts?)` uses the host shell; `poll(fn, opts?)` loops in-process without journal bloat.
- The returned JSON value becomes `run.result` cleanly separated from `stdout` logs. Single-process `runtime: "node"` runs use fresh `[Re-run]` (`rerunFromRunId`) rather than mid-process `resumeFromRunId`.
- Orchestrators (`runtime: "workflow"`) can invoke any `runtime: "node"` script as one atomic journaled step via `await workflow(ref, args, { nodeId?, cwd?, timeoutMs?, idempotent?, label?, phase? })`.

The runtime input is available as `args`. It may be an object, array, scalar, or `undefined`. When `meta.inputSchema` is declared, omitted `args` coerces to `{}`, missing properties with `default` are filled recursively (only into provided objects or object properties that themselves declare `default`, never fabricating omitted optional sub-objects or array elements. Missing values in supplied array elements also receive their declared defaults. Default expansion is skipped on `inPlaceResume` replay so journaled `args` stay deterministic), and the result is validated before entering the VM. Tool-side JSON strings representing objects or arrays are normalized before entering the VM. The Workflow Library and preset editor share the `meta.inputSchema` form. It renders nested `object.properties`, arrays, dictionaries with scalar values, labeled enums (`oneOf` with `const` and `title`), and the usual scalar inputs. CLI and Agent input use the same server-side validation. Unedited defaults are filled when the workflow starts. A preset override recursively updates declared object properties and replaces arrays and dictionaries as whole values.

- Use string formats `date`, `date-time`, and `time` for calendar dates and offset-bearing times. For a range, declare an object whose `start` and `end` properties share one of those formats and set `"x-helmx": { "widget": "date-range" }` (or `time-range` / `date-time-range`); the form renders one paired control and reports a reversed range on `end`. `"x-helmx": { "widget": "timezone" }` turns a string into a searchable IANA time zone picker.
- Use `model` for model and tier IDs, `node` for a node ID, and `profile` for a profile ID. `format: "conversation"` on an integer provides a conversation selector.
- `directory` and `file` browse the execution node by default. Use `"x-helmx": { "nodeRef": "/target/nodeId" }` to browse a specified node argument, or `"nodeRef": "./nodeId"` to refer to a sibling inside each row of an object array.
- Use `x-helmx.widget` for `textarea`, `tags`, `json`, `month`, or `duration`. Set `x-helmx.unit` to the stored unit (`ms`, `s`, `min`, `h`) for numeric durations. Use a `pattern` for a server-validated month string. `x-helmx.collapsed` controls the initial visibility of an object group.
- Conditional fields: one boolean or enum property of the same object may drive `if` / `then` / `else`. `if.properties` matches it with `const` and `if.required` names it; `then` and `else` may list `required` fields or forbid the other branch's fields with `properties: { field: false }`. The form keeps the inactive draft and submits only the active branch; the server validates the active branch and rejects explicit values for forbidden fields.
- Keep JSON editing available for schemas outside the form's supported subset. Declare parameter constraints in the Schema and use the workflow itself for business validation across fields.

## Relative date rules

Presets and new launches can fill declared `format: "date"` endpoints from the launch day instead of hard-coded dates. The script stays deterministic (no clock access): the Hub resolves every rule once per launch with a single timestamp, validates the completed `args`, and records them so `resumeFromRunId` and `rerunFromRunId` reuse the same dates.

```javascript
export const meta = {
  name: "monthly-report",
  description: "Build a report for a date range",
  inputSchema: {
    type: "object",
    required: ["period"],
    properties: {
      period: {
        type: "object", title: "Period", "x-helmx": { widget: "date-range" }, required: ["start", "end"],
        properties: { start: { type: "string", format: "date" }, end: { type: "string", format: "date" } },
      },
    },
  },
}

// Dates arrive already resolved; pass them on to queries, APIs, or agent prompts.
return { from: args.period.start, to: args.period.end }
```

Save the moving window with the preset:

```json
{
  "name": "Last month",
  "workflowName": "monthly-report",
  "dateRules": [{ "preset": "lastMonth", "timezone": "Asia/Shanghai", "start": "/period/start", "end": "/period/end" }]
}
```

- `preset`: `today`, `yesterday`, `thisWeek`, `lastWeek`, `thisMonth`, `lastMonth`, or `lastNDays` (with `days`, including today). `timezone` is an IANA zone such as `Asia/Shanghai` or `UTC`.
- `start` and `end` are JSON Pointers (`~` → `~0`, `/` → `~1`) to fixed `format: "date"` string properties declared in `meta.inputSchema`. Array items and dynamic dictionary keys cannot be endpoints, and each endpoint belongs to at most one rule.
- Omitted `dateRules` inherit the preset's rules; passing them replaces the whole list (`[]` clears). Explicit `args` for a rule's endpoints must provide both dates. Inherited rules whose endpoints are forbidden by the selected conditional branch are skipped; explicitly passed rules with such endpoints are rejected.
- `rerunFromRunId` and `resumeFromRunId` never re-resolve rules; to move the window, start a fresh run from the preset.

## Injected APIs

### `agent(prompt, options?)`

Runs one subagent and waits for its real result. It returns the final output string (or parsed JSON object when `schema` is provided) or `null` when the node fails. Use `parallel` or `pipeline` for concurrency.

Supported options:

- `label`: display name and the local continuation handle;
- `phase`: phase assignment;
- `agentType`: native Profile ID (lowercase `a-z`, `0-9`, hyphen) or a plugin-claimed external runtime `<namespace>:<kind>` (never pass a model tier `tier/<id>` or `provider/model`);
- `model`, `effort`: execution overrides (`model` accepts semantic tier `'tier/<id>'` or concrete `'provider/model'`; omit `effort` to inherit the tier's preset thinking level, or override with `off | minimal | low | medium | high | xhigh | max`);
- `isolation: "worktree"`: independent managed Git worktree;
- `nodeId` selects the execution node. Children inherit the root project and default to the parent environment. When changing nodes, specify an absolute `cwd` on the target node or use a matching runtime default.
- `cwd`: absolute target workspace;
- `gate`, `gateTimeoutMs`: verification command and timeout;
- `timeoutMs`: agent turn timeout;
- `resume`: continue an existing agent context by its local label;
- `schema`: JSON Schema for the result boundary;
- `attachments`: authorized artifact IDs;
- `maxSubagentDepth`: absolute task-tree depth cap (`1..5`, default `1`; root is depth 0, so depth-1 nodes are leaves unless plugin config or explicit `2..5` grants deeper nesting);
- `maxAttempts`: bounded retry count for the agent node.

Do not combine `resume` with a new `agentType`, `model`, `isolation`, `nodeId`, `cwd`, or `effort`. Continuations require an existing idle execution that still belongs to the current task tree.

### `agent.withMeta(prompt, options?)` and `goal(spec)`

These return execution metadata separately from the business output.

```js
const result = await agent.withMeta("Run the focused check.", {
  label: "focused-check",
  gate: "pnpm test:unit",
})
if (!result.ok) throw new Error(result.error ?? "agent failed")
return result
```

Return the result directly or spread it into a summary to preserve omitted optional fields. When selecting fields, omit any whose value is `undefined`. Use `?? null` when the consumer requires a fixed set of keys and accepts `null`.

`goal({ objective, ...options })` uses the objective as the prompt and supports bounded in-place retries (`maxAttempts` defaults to 3). When `schema` is set on `agent.withMeta` or `goal`, `result.output` is the parsed, validated JSON value (not a raw string). A failed goal is not a successful partial result.

### `parallel(thunks)`

Runs thunks concurrently and returns results in input order. A branch that throws a recoverable error becomes `null`. A failed `agent.withMeta()` call can return a result with `ok: false`. Check both when all branches must succeed.

```js
const reviews = [
  { label: "api", prompt: "Review the API boundary." },
  { label: "storage", prompt: "Review the persistence boundary." },
]
const results = await parallel(reviews.map(({ label, prompt }) => async () => {
  const result = await agent.withMeta(prompt, { label })
  return { label, ...result }
}))

for (const [index, result] of results.entries()) {
  if (result === null) throw new Error(`Branch ${reviews[index].label} failed to return a result`)
  if (!result.ok) throw new Error(`${result.label}: ${result.error ?? "agent failed"}`)
}
return results
```

### `pipeline(items, ...stages)`

Runs every item through the stages in order. Stages for different items can run concurrently; stages for one item stay serial. A failed item becomes `null` without failing unrelated items.

### `action(actionId, input?, options?)` and `action.withMeta(actionId, input?, options?)`

Calls the host action bus with schema validation and produces a deterministic ledger node. Use a fully qualified ID such as `builtin:workflow.list` or an unambiguous short ID. Options include `idempotent`, `label`, and `phase`. Set `idempotent: false` to disable retries. Only the provider or nested Node script can declare idempotence. `env.exec` always counts as non-idempotent. An unresolved intent blocks replay even for idempotent calls. Completed actions require current read access and the pinned target and contract before delivery. `workflow_delivery_failed` preserves the receipt and stops the run, including `action.withMeta`.

- `action(...)` **throws on failure** (with the real error message / exit diagnostics); `parallel()` and `pipeline()` absorb non-fatal branch errors into `null`.
- `action.withMeta(...)` never throws on business failure and returns `{ ok: boolean, output: T | null, error?: string }` (symmetric with `agent.withMeta`).

### `sleep(ms, options?)`

Durable timer for Hub orchestrators (`ms`: integer `0..3_600_000`; `options`: `{ label?, phase? }`). Returns `undefined` (no wall-clock leak), wakes immediately on abort/suspend, resumes remaining time on Hub restart (`inPlaceResume`), and skips in 0ms when replaying settled runs (`resumeFromRunId`).

The built-in cross-node command action is:

```js
const check = await action("env.exec", {
  command: "git status --short",
  cwd: args.cwd,
  timeoutMs: 120000,
  allowFailure: true,
}, { label: "git-status" })
```

Use the host action catalog or `run_action({ actionId, describe: true })` to inspect an action's full schema before calling it.

### `workflow(ref, args?, options?)`

Runs a nested workflow from exactly one mutually exclusive source:
- Saved workflow name: `workflow("saved-name", args)` or `workflow({ name: "saved-name" }, args)`
- Inline script source: `workflow({ script: "export const meta = ...; ..." }, args)`
- Target-node script file: `workflow({ scriptPath: "/path/to/sub.js" }, args)` (relative paths resolve against the parent run's `(nodeId, cwd)` and read cross-node via EnvFabric; offline remote nodes fail with `node_offline` and never fall back to local disk)
- Skill companion script: `workflow({ skill: { skillId: "my-skill", path: "workflows/sub.js" } }, args)` (enforces `Profile.skills` whitelist, active plugin ownership, and the same skill lookup order as `load_skill`, including project skill inheritance)

When the target script declares `runtime: "node"`, `options` supports `{ nodeId?, cwd?, timeoutMs?, idempotent?, label?, phase? }` and executes it on the target node as a single atomic journaled step (streaming live output into that step node). Nested orchestrator workflows validate `args` against their own `meta.inputSchema`, share the root ledger, and are checkpoint-replayable. The engine enforces a maximum nesting depth of 2 (`MAX_WORKFLOW_NESTING_DEPTH = 2`, root is depth 0) and a total nested-call cap of 256 (`WORKFLOW_NESTED_CAP = 256`).

### `phase(title)` and `log(message)`

- `phase(title)` changes the current progress phase.
- `log(message)` emits progress text; it is not a business result.

## Determinism and boundaries

- Do not use `Date.now()`, `Math.random()`, argument-less `new Date()`, `eval`, or `Function` constructors. Pass timestamps through `args` or add them after the workflow returns; for launch-relative date windows use relative date rules instead of reading the clock.
- Values crossing the VM boundary must satisfy the strict JSON contract. The boundary rejects cycles, symbols, functions, BigInt, sparse arrays, non-finite numbers, and class instances.
- A workflow may return `undefined` at the root to indicate no result. The boundary rejects `undefined` in object properties and array elements.
- Every agent/action/workflow call must be awaited or returned. Unsettled calls at script completion are fatal.
- A gate failure, timeout, invalid schema, unavailable runtime, or uncertain side effect is an explicit failure. Never convert it into a successful summary.

## Running and replaying

- Inside Agent turns, call `SubagentWorkflow` (or `run_action({ actionId: "builtin:workflow.run", input: ... })`) with exactly one of `script`, `scriptPath`, `name`, or `skill: { skillId, path }`, passing `args` for runtime input — do not shell out to `helmx` via `bash`. When a Skill ships a companion workflow script, prefer `skill: { skillId, path }` over copying source into inline `script`.
- (CLI for terminals/scripts: `helmx workflows run <nameOrFile> --args <json>`, `--script-path <path>`, `--skill '{"skillId":"...","path":"..."}'`, or `--args-file <path|->`; runs standalone by default when `--current` / `--conversation-id` are omitted and `--wait --result-only` extracts `run.result` for shell pipelines.)
- Pass `resumeFromRunId` (CLI for terminals/scripts: `--resume-from-run-id`) to replay the ledger. Replay matches completed nodes by canonical v5 key hash within each scope prefix; changed inputs, options, or non-idempotent side effects may invalidate reuse.
