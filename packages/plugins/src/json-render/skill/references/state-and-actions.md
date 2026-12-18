# State, Bindings, Actions, Refresh, Export

## Data and state lifecycle

A chat `ui` card is rendered from the spec text stored in the message. Three optional root objects sit next to the root component:

| Root key | Scope | Mutable | Written by |
| :--- | :--- | :--- | :--- |
| `data` | `$data` | never | nothing (the snapshot the card was emitted with) |
| `state` | `$state` | yes | `bind` controls, `state:set`, `state:reset` |
| `result` | `$result` | yes | `helmx:action` with `resultKey` |

Besides these root scopes, the consuming component injects local scopes: `$row` (table rows), `$selection` / `$rows` (selected rows in `batchActions`), `$filter` (in `onFilterChange`), `$value` / `$form` (form submits), and `$category` / `$series` / `$item` (chart `onSelect`).

1. **Initial snapshot** -- `data`, `state`, and `result` in the spec are read once at mount. `$state` starts from `state` (or `{}`); undeclared keys read as `undefined`. `$result` starts from `result` (or `{}`), so a component bound to `{$result.nodes}` shows the initial snapshot before any refresh.
2. **User interaction** -- controls with `bind` write `$state.<key>`; `state:set` / `state:reset` write it explicitly. State lives only in the current browser view of that card; it is never sent back to the model or persisted server-side. Table `onFilterChange` / `onSelectionChange` fire only on real user interaction (never on mount, refresh, or controlled echo) and may only dispatch `state:set` / `state:reset`.
3. **Action results** -- `helmx:action` with `resultKey: "<key>"` stores the host output under `$result.<key>` after the user triggers it, and updates the card's snapshot timestamp. A failed action keeps the previous result and shows the error inline with a retry button; late responses from a superseded request are discarded.
4. **Manual refresh** -- nothing refreshes automatically. A card that should follow a live query declares a root `refresh`, which must be exactly one `helmx:action` directive carrying `resultKey` (`helmx:send`, arrays, or a missing `resultKey` leave the toolbar without a refresh button); the card toolbar then shows a refresh button. Clicking it runs that action **as a read-only query** (`intent: 'query'`): the host checks the *actual* target action's declared `readOnly` on the server and rejects a non-read-only action with `403 action_not_read_only` -- a spec cannot self-certify; the card only requests the query intent. On success `$result.<resultKey>` is replaced in place and the snapshot time (`snapshotAt`, shown as "updated at") is stamped; until then the card keeps the original snapshot. A second click while refreshing is ignored; a failure shows an inline error callout and the button stays available for retry. Pick a refresh action that is really read-only; core read-only actions include `core:nodes.list` and the conversation read and search actions. Plain `helmx:action` buttons with `resultKey` keep their normal (non-query) semantics.
5. **History and pinning** -- re-opening a conversation re-renders cards from the stored spec with the original root objects; previous `$state` edits and `$result` values are gone. Pinning is an explicit toolbar click (the button is hidden when the card has no conversation to pin into -- nothing is silently kept in memory). It saves the card to the right-side "JSON Cards" workbench for this conversation as `{ id, title, code, params, createdAt, conversationId }`: `code` is the spec source verbatim (its static `data` snapshot comes with the text), and `params` holds **only the safe scalar `$state` values whose keys are `bind` targets in this spec** -- values derived by `state:set` from `$row`/`$category`/`$selection` are runtime state and are not persisted; objects/arrays are dropped and secret-like key names and values are filtered (at most 20 entries / 28 KiB per conversation). It never saves `$result` or refreshed results. Reopening mounts the card with `params` as the initial `$state` without running anything; parameters can be edited (existing keys only) and entries deleted with a danger confirmation. Honest boundary: the spec source is saved as written, so a secret typed into the spec text itself is saved with it -- pinning filters `params`, it does not sanitize source. The initial `result` object and runtime results stay separate: a refresh result is never written back into the spec's initial values.
6. **Streaming** -- while the model is still emitting, the block renders a compact read-only placeholder (title, metrics, table rows and chart subtrees appear progressively as complete values arrive; the source stays one keypress away). No control is interactive until the JSON is complete and valid. If output stops with the block unclosed, the placeholder is marked as interrupted and keeps the source.

Snapshot-to-result bridging: seed `result` with the same shape the refresh action returns and bind the component to `{$result.<key>}`. One binding, no `visible` toggling. `core:nodes.list` returns a bare array of nodes (`id`, `online`, `platform`, `version`, `hostname`, `health.{uptimeSec,loadAvg,memFreeBytes,memTotalBytes,diskFreeBytes}`), so the seed is an array:

```json
{
  "component": "Card",
  "title": "Node status",
  "refresh": { "type": "helmx:action", "pluginId": "core:nodes", "actionId": "list", "input": {}, "resultKey": "nodes" },
  "data": { "generatedAt": "2025-01-01T00:00:00Z" },
  "result": { "nodes": [{ "id": "local", "online": true, "platform": "linux", "version": "0.12.0" }] },
  "children": [
    { "component": "Text", "variant": "muted", "text": "Snapshot: {$data.generatedAt}" },
    { "component": "Table", "rows": "{$result.nodes}", "rowKey": "id", "columns": [{ "key": "id", "label": "Node", "monospace": true }, { "key": "online", "label": "Online", "badge": true }, { "key": "platform", "label": "Platform" }, { "key": "version", "label": "Version" }] }
  ]
}
```

## Bind

`bind: "<key>"` on a form control reads `$state.<key>` and writes it on change. Keys match `^[A-Za-z_][A-Za-z0-9_-]{0,63}$` and may not be `__proto__`, `constructor`, or `prototype`; an invalid `bind` renders a warning callout and writes nothing. Bind is for card-local UI state only (filters, tabs, toggles, drafts). `secret` inputs cannot be bound.

## Declarative action directives

The value of an `action` field is exactly one directive object (not an array):

1. **Plugin action**: `{ "type": "helmx:action", "pluginId": "<pluginId>", "actionId": "<actionId>", "input": {}, "resultKey?": "<key>" }`. Pass `pluginId` explicitly in chat blocks (e.g. `builtin:triggers`, `core:nodes`); look up the action catalog and schema first (`helmx actions list --json`, or `run_action({ actionId, describe: true })` -- the catalog now also shows each action's `readOnly`). With `resultKey`, the output is written to `$result.<key>`. A plain button runs the action normally; only the root `refresh` click adds `intent: 'query'`, and there is no spec field that can request or fake that intent. The transport parses `?intent=` strictly: absent means a normal call, exactly one `query` means a query, and an empty value (`?intent=` / `?intent`), a duplicate in any order, or any other word (`Query`, `mutation`, `1`...) is rejected with `400` before the handler runs. The parameter name is case-sensitive (`?INTENT=query` is an unrelated parameter and takes the normal path), and `intent` inside the request body is rejected by the strict input schema -- it is a transport control, never action input. Clients calling `callAction(..., { intent: 'query' })` always produce a valid URL; these rules matter for hand-written HTTP (`curl`).
2. **Open a target**: `{ "type": "helmx:open", "target": "conversation:<id>" | "screen:<pluginId>/<screenId>" | "artifact:<id>", "split": true }`. `split: true` opens the conversation/screen in the right stage. Artifacts can also be inlined in reply bodies via `[filename](artifact:<id>)`.
3. **Send input**: `{ "type": "helmx:send", "target": "current", "text": "...", "whenBusy?": "steer" | "followUp" | "reject" }` (submitted with human origin). Omit `target` or write `"current"` for the current conversation. An explicit `target` expression that evaluates to nothing is an error -- it never falls back to the current conversation.
4. **Set state**: `{ "type": "state:set", "key": "<name>", "value": <any | expression> }`. `value` is evaluated in the current scope; a whole-expression string (`"{$category}"`) keeps the raw type.
5. **Reset state**: `{ "type": "state:reset", "key?": "<name>" }`. With `key` resets that key to its initial value from `state`; without `key` (or `key: null`) resets the whole `$state` object.
6. **Export data**: `{ "type": "data:export", "data": <rows | object | { columns, rows } | expression>, "format": "csv" | "json" | "markdown", "filename?", "title?", "columns?": ["key" | { key, label?, format?, decimals? }] }`. Builds the file in the browser. CSV is RFC 4180 with a UTF-8 BOM (so Excel recognizes non-ASCII); numeric cells export raw and stay computable (`-2`, `1234.5`, fractions like `0.42`; dates as ISO) by default (`numericCells: 'raw'`), while `numericCells: 'formatted'` exports the display string. Formula-injection neutralization applies only to untrusted text cells (strings starting with `=`, `+`, `-`, `@`, TAB, or CR get a leading `'`); real numbers and values of numeric-formatted columns are never quoted. JSON keeps raw types, Markdown uses display strings. `filename` is sanitized to a safe ASCII name; `format` in `columns` uses the same closed set as on-screen rendering. Caps: 200000 cells, 10000 chars per cell (truncated with `...`), 4 MiB per export -- over the cap is an explicit export error. Nothing is sent to the server.

Local directives (`state:set`, `state:reset`, `data:export`) are handled by the card runtime without a host round trip. If one button must both refresh and change state, use the root `refresh` declaration plus a `bind` control; do not try to chain directives.

## Expressions

- Path syntax: `{$data.a.b}`, `{$data["dashed-key"][0]}`, `/$data/a/b`. `.length` works on arrays.
- Only own properties are read (`__proto__`/`constructor`/`prototype` never resolve).
- Whole-value expressions keep the JSON type; expressions inside longer strings interpolate as text (objects/arrays as JSON).
- Missing paths resolve to `undefined` (displayed as `--`), never as an error.
- Computed values are objects, not string syntax. They work uniformly across display values (`MetricCard.value`, `KeyValueList.items[].value`, `BarList.items[].value/max`, `Steps.items[]`, `Text.text`, `Badge.text`, `Card`/`Callout` titles), numeric chart props (`Progress`, `Trend`, `DonutChart.innerValue`, `yMin`/`yMax`/`compare`), and row datasets (`Table.rows`, chart `data`, `data:export.data`). Inside them, a reference is always `{ "$ref": "$scope.path" }` -- a `{$...}` string is treated as a literal, and a bare `'$data.rows'` string is rejected by both `validate_spec` and runtime:
  - `{ "$ref": "$state.x" }` -- read a path written like an evaluator expression without braces: dots and brackets (`$data.rows[1].spent`, `$data["dashed-key"]`), never JSON Pointer `/segments` and never a `{$...}` wrapper.
  - `{ "value": ..., "default": ... }` -- falls back only on `undefined`/`null` (never on `0`/`false`/`""`).
  - `{ "op": "add|sub|mul|div|mod|min|max|clamp|abs|round", "args": [ ... ] }` -- arithmetic (division by zero or non-numeric input is an explicit error).
  - `{ "data": { "$ref": "$data.rows" }, "op": "sum|avg|count|min|max", "field"?, "where"?, "empty"? }` -- aggregate over rows (numeric strings count, `null` skips; empty result is `0` or `empty`).
  - `{ "data": { "$ref": "$data.rows" }, "where", "select"?, "limit"? }` -- filter rows into an array.
- `visible` accepts a boolean, a path expression, or a condition object `{ "op": "eq|ne|gt|gte|lt|lte|in|notIn|contains|isEmpty|notEmpty", "left", "right", "not"? }` with `left`/`right` as literals or `{ "$ref" }` objects, composable via `{ "and": [...] }` / `{ "or": [...] }` / `{ "not": ... }`. `eq` compares numbers and numeric strings loosely; `gt`/`lt` accept numbers and ISO dates. `where` sees each row as `$row`/`$item`. Invalid shapes raise a visible error, never a silent `false`. Expression budgets: depth 8, 128 nodes, 20000 aggregate rows.
- `Table.filter` compares `row[field] === value`; a `value` of `null`/`undefined`, `'*'`, or `allValue` disables the filter.

## Formats

`format` on `MetricCard`, `Table` columns and summary rows, charts, and export columns: `text | number | integer | currency | percent | date | datetime | bytes | duration | compact`, with optional `decimals`, `prefix`/`suffix`, and `currency` (ISO code or verbatim symbol; `unit` is an alias). One shared implementation serves tables, charts, metrics, and exports; see `components.md` > Formats for the exact rules. Invalid or missing input renders a placeholder, never `NaN`.

## What `validate_spec` says about a refresh

`validate_spec` reads the real action catalog and gives **advisory** feedback on the root `refresh` (the server gate stays authoritative and a spec cannot self-certify):

- refresh target declared `readOnly: true` (for example, `core:nodes.list`) -- no issue.
- target not read-only -- `warning` `action_not_read_only @ /refresh/actionId` (`ok` stays `true`): the runtime will send `intent: 'query'` and the server refuses with `403 action_not_read_only`.
- target not registered / `pluginId` missing -- `warning` `path_not_found` (the catalog cannot be consulted without an explicit `pluginId:actionId`).
- `checkActions: false` -- pure structural check: no existence, internal, or readOnly feedback at all.

Plain `helmx:action` buttons are never flagged for readOnly; only the root `refresh` is.

## Error handling

- Per control: pending state disables the control; failure shows the message next to the control with a retry button; the previous successful state/result is kept. Retry re-runs from the control's current value.
- Per card: an invalid spec renders a callout with the first validation issue; an invalid action directive shows a warning notification and runs nothing. Budget overflows (table rows/columns, chart points/series, Heatmap cells) truncate with an explicit notice and a warning -- never an error, never a silent cut.
- Root vs child: an **error on the root component** (a missing required prop such as `Text` without `text`, an `unsafe_input_type`, an invalid `refresh`, an invalid action type) degrades the whole card with the contract message (`Component Text requires "text"`), because the root has no sibling to keep and most primitives have no diagnostics of their own. An error on a **child** degrades only that node (valid siblings are kept). A root prop that is present but has the wrong type is left to the component's own diagnostic (for example `SchemaForm schema: { type: "array" }` or a chart with non-array `data`), so the more specific message is not shadowed.
- Concurrency: each control has its own in-flight lock (repeat clicks are dropped); results are written back in dispatch order and a late response never overwrites a newer one.
- Secrets are hard-rejected outside `helmx:action`: a `secret` value attached to `helmx:send`, `helmx:open`, `state:set`, `state:reset`, or `data:export` is refused (`Refused: a secret value can only be submitted through helmx:action`), nothing runs, and the notification does not echo the value. A failed secret action is not kept in the retry map -- retry must be a fresh explicit submit from the control's current value; error text stays redacted.

## Safety boundaries

- Pure display components (Text/Markdown/Badge/Metric/charts without `onSelect`) never invoke actions.
- `secret` inputs: the value goes only into the `helmx:action` input of the control it is attached to; every other directive type refuses it outright (no execution). It is excluded from `bind`, `$state`, `$result`, notifications, exported data, copied data, and failure messages, and is never reused by retry. A password style is not a credential store.
- Read-only previews (editing a message that contains a card, or a plugin view preview) render the card with all controls disabled and every action entry point rejected by the runtime.
- The evaluator parses paths only; there is no `eval`, `Function`, arbitrary URL, or script execution.
