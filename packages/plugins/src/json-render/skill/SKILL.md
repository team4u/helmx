---
name: generative-ui
description: Use when emitting interactive cards/forms/tables/charts (ui code blocks) in replies; covers spec shape, data/state scopes, actions, validation, and drill-down examples.
managedByPlugin: builtin:json-render
---

# Generative UI Reference

Emit a ```ui code block in the reply body whose content is a single JSON object; the Web renders it inline as an interactive card. Validate non-trivial specs with `builtin:json-render.validate_spec` before replying (see "Validate before replying").

## Applicability (do not overuse)

- Applicable: multi-dimensional metric overviews, comparison tables, trend charts, multi-step progress tracking, and action cards needing user input (choose/input/toggle/button).
- Not applicable: plain Q&A, code display, simple lists -- use standard Markdown directly, without UI blocks.
- No-Emoji rule: any Emoji in copy is strictly forbidden; icons use lucide icon names (e.g. terminal, cpu, activity, check-circle, alert-triangle, git-branch; there is no server icon -- use hard-drive for disks/machines).

## Spec shape

Tree shorthand (recommended): `{ "component": "Card", "title": "...", "children": [...] }`; `children` may contain nodes or strings (strings become Text body).
Flat shape: `{ "root": "id", "elements": { "id": { "type": "Card", "props": {}, "children": ["childId"] } } }`; every referenced id must exist, cycles are rejected.

Both shapes accept these optional top-level keys next to the root component:

- `"data": { ... }` -- the immutable snapshot the card was emitted with (query results, lists, metrics). Exposed as `$data`.
- `"state": { ... }` -- initial mutable card state (filter, selected tab, toggles). Exposed as `$state`; controls with `bind: "<key>"` read and write it.
- `"result": { ... }` -- initial values for `$result`, the slot a refresh action writes into. Seed it with the same shape the refresh returns so the card shows the snapshot first and the refreshed result later.
- `"refresh": { "type": "helmx:action", "pluginId", "actionId", "input", "resultKey" }` -- declares the card toolbar's refresh button (strictly one `helmx:action` with `resultKey`; no `helmx:send`, no array). The click runs with `intent: 'query'` and the host rejects a target that is not declared `readOnly` (`403 action_not_read_only`) -- pick a really read-only action such as `core:nodes.list`; a spec cannot self-certify. Without `refresh` there is no button and nothing ever refreshes on its own.

Chat `ui` blocks are standalone specs with no owning plugin: they cannot subscribe to plugin docs and get no composer/screen control functions injected.

## Scopes available in expressions

| Scope | Meaning | Available in |
| :--- | :--- | :--- |
| `$data` | Root `data` object (immutable snapshot) | everywhere |
| `$state` | Root `state` object (mutable via `bind` / `state:set`) | everywhere |
| `$result` | Root `result` object, replaced by `helmx:action` output keyed by `resultKey` | everywhere |
| `$row` | Current table row | `Table.rowActions` / `expandable` |
| `$selection` / `$rows` | Selected table rows | `Table.batchActions` |
| `$filter` | Current table search / column / external filter state | `Table.onFilterChange` |
| `$value` | Submitted control value | single-control actions |
| `$form` | Validated `SchemaForm` payload | `SchemaForm.action` |
| `$category` / `$series` / `$item` | Clicked chart point | chart `onSelect` |

Expression syntax: `{$data.path.to.value}`, `{$data["dashed-key"][0]}`, or JSON Pointer `/$data/path`. A value that is exactly one `{...}` expression keeps the raw JSON type (number/boolean/array/object); embedded in longer text it interpolates as a string. Missing paths render as `--`, never as an error.

## Safety boundaries (hard rules)

- Actions fire only on explicit user click/submit. A card in chat history is a snapshot: it never re-runs actions on load, on scroll, on reopen, or on refresh.
- `TextInput secret: true` values can only be submitted through a `helmx:action` input; any other directive refuses them without running. They never enter `bind`, `$state`, `$result`, notifications, exports, failure messages, or the retry map.
- Read-only previews (editing a message, plugin view preview) and streaming placeholders render the card with every control disabled; an unclosed block never becomes interactive, and an interrupted one keeps its source.
- `helmx:send` without `target` (or `target: "current"`) goes to the current conversation; an explicit `target` expression that evaluates to nothing is an error, never a silent fallback.

## Validate before replying

`builtin:json-render.validate_spec` (`visibility: public`, `idempotent: true`, not exposed as a model tool) runs the same validator the Web renderer uses -- components, props, action directives, bind/scope rules and resource budgets -- with no side effects:

- Agent: `run_action({ actionId: "builtin:json-render.validate_spec", input: { spec: <object> } })` or `input: { specJson: "<raw JSON text>" }` (exactly one of the two; JSON parse errors come back as an issue, not a failure). `checkActions` (default `true`) also verifies `helmx:action` references against the live action catalog.
- Terminal: `helmx json-render validate '<json>'`, `helmx json-render validate ./card.ui`, `helmx json-render validate --spec-file card.ui`, or `helmx json-render validate --input '{"spec":{...}}'`; add `--json` for the raw result. `helmx json-render validate --help` lists every flag.
- Result: `{ ok, issues: [{ path, code, message, severity }], stats: { nodes, depth, components }, limits, components, actionTypes }` with JSON-Path diagnostics (`/children/0/props/rows`). Fix every `error` issue (unknown component, missing required prop, invalid action, dangerous navigation target, prototype bind key, budget overflow); `warning`s still render (unknown props, undeclared scopes, truncated tables/charts) but should be fixed too. Invalid subtrees degrade locally at render time (valid siblings are kept); a valid Spec is always preferable. For the root `refresh` the validator also reads the live action catalog: a non-read-only target yields `action_not_read_only` (warning -- the server refuses it with `403`), an unregistered or `pluginId`-less target yields `path_not_found`, and `checkActions: false` skips the catalog entirely.

Run it for any spec with more than a few nodes, with tables/charts, or with `bind`/`state`/`resultKey`. Fix every issue before replying; `ok: false` means the Web will show a degraded callout instead of the card.

## Drill-down on demand

- Quick prop list for the 22 classic primitives: `load_skill({ skillId: "generative-ui", path: "references/primitives.md" })`
- The three host action directives: `load_skill({ skillId: "generative-ui", path: "references/actions.md" })`
- All 29 primitives including Table and the 7 charts: `load_skill({ skillId: "generative-ui", path: "references/components.md" })`
- State, `bind`, local directives, refresh/result lifecycle, pinning, export, errors: `load_skill({ skillId: "generative-ui", path: "references/state-and-actions.md" })`
- Copy-paste examples by category: `load_skill({ skillId: "generative-ui", path: "references/examples.md" })`

## Minimal valid example

```ui
{
  "component": "Card",
  "title": "Node inspection example",
  "subtitle": "Format sample only; replace with this round's real query results",
  "children": [
    { "component": "MetricGrid", "cols": 3, "children": [
      { "component": "MetricCard", "label": "Online", "value": "1", "tone": "ok" },
      { "component": "MetricCard", "label": "Offline", "value": "1", "tone": "err" },
      { "component": "MetricCard", "label": "Avg load", "value": "0.42", "hint": "1 min" }
    ] },
    { "component": "Table", "columns": [
      { "key": "nodeId", "label": "Node" },
      { "key": "status", "label": "Status" },
      { "key": "diskFreeGb", "label": "Disk free" }
    ], "rows": [
      { "nodeId": "local", "status": "online", "diskFreeGb": 128 },
      { "nodeId": "build-01", "status": "offline", "diskFreeGb": null }
    ] },
    { "component": "ActionBar", "actions": [
      { "label": "Re-inspect", "icon": "refresh-cw", "variant": "primary", "action": { "type": "helmx:send", "target": "current", "text": "Please re-inspect all nodes" } },
      { "label": "Open assistant", "icon": "terminal", "action": { "type": "helmx:open", "target": "conversation:1", "split": true } }
    ] }
  ]
}
```
