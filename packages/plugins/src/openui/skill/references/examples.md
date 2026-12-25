# Copy-paste Examples (validated)

Every example below passes `builtin:json-render.validate_spec`. Replace data with real query results; never ship placeholder numbers as if they were measured.

## 1. Metric overview + follow-up action

```ui
{
  "component": "Card",
  "title": "Release gate",
  "subtitle": "Last full check",
  "children": [
    { "component": "MetricGrid", "cols": 3, "children": [
      { "component": "MetricCard", "label": "Build + typecheck", "value": "pass", "tone": "ok" },
      { "component": "MetricCard", "label": "Unit tests", "value": "142 / 142", "tone": "ok" },
      { "component": "MetricCard", "label": "Open reminders", "value": "1", "hint": "doc links only", "tone": "warn" }
    ] },
    { "component": "ActionBar", "actions": [
      { "label": "Check doc links", "icon": "search", "variant": "primary", "action": { "type": "helmx:send", "target": "current", "text": "Check all relative links under docs/ and report broken ones" } },
      { "label": "Open workflows", "icon": "layers", "action": { "type": "helmx:open", "target": "screen:builtin:workflow/library", "split": true } }
    ] }
  ]
}
```

## 2. Table with row actions driven by a bound Select

```ui
{
  "component": "Card",
  "title": "Active workers",
  "data": {
    "rows": [
      { "id": 12, "role": "coder", "region": "eu", "status": "review" },
      { "id": 15, "role": "reviewer", "region": "us", "status": "done" },
      { "id": 18, "role": "coder", "region": "eu", "status": "running" }
    ]
  },
  "state": { "region": "all" },
  "children": [
    { "component": "Select", "label": "Region", "bind": "region", "options": [
      { "label": "All", "value": "all" }, { "label": "EU", "value": "eu" }, { "label": "US", "value": "us" }
    ] },
    { "component": "Table", "rows": "{$data.rows}", "rowKey": "id",
      "filter": { "field": "region", "value": "{$state.region}", "allValue": "all" },
      "columns": [
        { "key": "id", "label": "ID", "monospace": true },
        { "key": "role", "label": "Role" },
        { "key": "region", "label": "Region" },
        { "key": "status", "label": "Status", "badge": { "toneMap": { "review": "warn", "done": "ok", "running": "accent" } } }
      ],
      "rowActions": [
        { "label": "Open", "action": { "type": "helmx:open", "target": "conversation:{$row.id}", "split": true } },
        { "label": "Re-review", "tone": "primary", "action": { "type": "helmx:send", "target": "current", "text": "Review the output of conversation #{$row.id} ({$row.role})" } }
      ] }
  ]
}
```

## 3. Chart click drives a table (state linkage)

```ui
{
  "component": "Card",
  "title": "Errors by region",
  "data": {
    "points": [
      { "region": "eu", "errors": 12 }, { "region": "us", "errors": 4 }, { "region": "ap", "errors": 0 }
    ],
    "rows": [
      { "service": "api", "region": "eu", "errors": 9 }, { "service": "web", "region": "eu", "errors": 3 },
      { "service": "api", "region": "us", "errors": 4 }, { "service": "web", "region": "ap", "errors": 0 }
    ]
  },
  "state": { "region": "all" },
  "children": [
    { "component": "BarChart", "data": "{$data.points}", "x": "region", "series": [{ "field": "errors", "label": "Errors" }],
      "onSelect": { "type": "state:set", "key": "region", "value": "{$category}" } },
    { "component": "Table", "rows": "{$data.rows}", "rowKey": "service",
      "filter": { "field": "region", "value": "{$state.region}", "allValue": "all" },
      "columns": [{ "key": "service", "label": "Service" }, { "key": "region", "label": "Region" }, { "key": "errors", "label": "Errors", "format": "number" }],
      "summary": [{ "key": "errors", "agg": "sum", "label": "Total errors" }] },
    { "component": "ActionBar", "actions": [
      { "label": "Show all regions", "icon": "rotate-ccw", "action": { "type": "state:reset", "key": "region" } }
    ] }
  ]
}
```

## 4. Manual refresh with a real read-only action (`core:nodes.list`)

```ui
{
  "component": "Card",
  "title": "Node status",
  "refresh": { "type": "helmx:action", "pluginId": "core:nodes", "actionId": "list", "input": {}, "resultKey": "nodes" },
  "data": { "generatedAt": "2025-01-01T00:00:00Z" },
  "result": { "nodes": [
    { "id": "local", "online": true, "platform": "linux", "version": "0.12.0", "health": { "uptimeSec": 86400, "diskFreeBytes": 137438953472 } },
    { "id": "build-01", "online": false, "platform": "darwin", "version": "0.12.0" }
  ] },
  "children": [
    { "component": "Text", "variant": "muted", "text": "Snapshot: {$data.generatedAt}" },
    { "component": "Table", "rows": "{$result.nodes}", "rowKey": "id", "exportable": ["csv", "json"],
      "columns": [
        { "key": "id", "label": "Node", "monospace": true },
        { "key": "online", "label": "Online", "badge": true },
        { "key": "platform", "label": "Platform" },
        { "key": "version", "label": "Version" },
        { "key": "health.uptimeSec", "label": "Uptime (s)", "format": "integer" },
        { "key": "health.diskFreeBytes", "label": "Disk free", "format": "bytes" }
      ] }
  ]
}
```

`core:nodes.list` is a real core action declared `readOnly: true, idempotent: true` and returns a bare array of nodes, so the `result` seed is an array with the same field names (`id`, `online`, `platform`, `version`, `health.*`; column `key` accepts a dotted path). Mind the units: `health.uptimeSec` is **seconds** while `format: "duration"` interprets its input as **milliseconds**, so the column is a plain integer labelled "Uptime (s)" rather than a `duration` cell (which would read 1000x too short); `health.diskFreeBytes` is bytes and fits `format: "bytes"`. (If you need a millisecond duration in a `MetricCard` or `KeyValueList`, convert it with `{ "op": "mul", "args": [{ "$ref": "$result.nodes[0].health.uptimeSec" }, 1000] }` and `format: "duration"`.) The table reads `$result.nodes`; the toolbar shows a refresh button because `refresh` is declared. Clicking it runs the action with `intent: 'query'` -- the host verifies the target really is read-only and answers `403 action_not_read_only` otherwise -- then replaces `$result.nodes` in place and stamps the snapshot time. Nothing refreshes without the click, and a spec can only *request* the query intent, never self-certify it.

## 5. Parameterized SchemaForm

```ui
{
  "component": "SchemaForm",
  "title": "Run release check",
  "description": "Pick target environment, repository directory and review model",
  "browseNodeId": "local",
  "schema": {
    "type": "object",
    "required": ["env", "repoDir"],
    "properties": {
      "env": { "type": "string", "title": "Environment", "enum": ["staging", "prod"], "default": "staging" },
      "repoDir": { "type": "string", "format": "directory", "title": "Repository directory" },
      "model": { "type": "string", "format": "model", "title": "Review model" },
      "retries": { "type": "integer", "title": "Retries", "minimum": 1, "maximum": 5, "default": 2 },
      "dryRun": { "type": "boolean", "title": "Dry run", "default": true }
    }
  },
  "submitLabel": "Start check",
  "action": { "type": "helmx:send", "target": "current", "text": "Run the release check for {$form.repoDir} on {$form.env} (retries={$form.retries}, dryRun={$form.dryRun})" }
}
```

## 6. Selectable table with batch action and export

```ui
{
  "component": "Card",
  "title": "Quota report",
  "data": { "rows": [{ "model": "a", "used": 1200 }, { "model": "b", "used": 800 }] },
  "state": { "selected": [] },
  "children": [
    { "component": "Table", "rows": "{$data.rows}", "rowKey": "model", "selectable": true,
      "selectedKeys": "{$state.selected}", "exportable": true, "searchable": true,
      "columns": [{ "key": "model", "label": "Model", "monospace": true }, { "key": "used", "label": "Used", "format": "number", "progress": { "max": 2000 } }],
      "batchActions": [
        { "label": "Ask about selected", "icon": "sparkles", "variant": "primary",
          "action": { "type": "helmx:send", "target": "current", "text": "Explain the quota usage of these models: {$selection.rows}" } }
      ] },
    { "component": "ActionBar", "actions": [
      { "label": "Download CSV", "icon": "download", "action": { "type": "data:export", "data": "{$data.rows}", "format": "csv", "filename": "quota-report" } }
    ] }
  ]
}
```

## 7. Progress and trend summary

```ui
{
  "component": "Card",
  "title": "Migration progress",
  "children": [
    { "component": "Progress", "value": 0.72, "label": "Migrated", "showValue": true, "tone": "accent", "striped": true },
    { "component": "Stack", "direction": "horizontal", "gap": 12, "children": [
      { "component": "Trend", "value": 3.2, "baseline": 4.1, "label": "Error rate", "invert": true, "showDelta": true },
      { "component": "Sparkline", "data": [4.1, 3.9, 3.6, 3.4, 3.2], "tone": "ok", "compare": 4.1 }
    ] }
  ]
}
```

## 8. Conditional section with `visible`

```ui
{
  "component": "Card",
  "title": "Inspection details",
  "state": { "advanced": false },
  "children": [
    { "component": "Switch", "label": "Show advanced", "bind": "advanced" },
    { "component": "Accordion", "visible": "{$state.advanced}", "title": "Raw diagnostics", "defaultOpen": false, "children": [
      { "component": "KeyValueList", "items": [{ "label": "Depth", "value": 32 }, { "label": "Mode", "value": "fast" }] }
    ] }
  ]
}
```

## 9. Flat shape (deep structures)

```ui
{
  "root": "card",
  "data": { "total": 3 },
  "elements": {
    "card": { "type": "Card", "props": { "title": "Flat spec" }, "children": ["metric"] },
    "metric": { "type": "MetricCard", "props": { "label": "Total", "value": "{$data.total}", "tone": "ok" } }
  }
}
```

## 10. Component gallery (every classic primitive in one card)

```ui
{
  "component": "Card",
  "title": "Release checklist",
  "subtitle": "One of each layout, form and display primitive",
  "state": { "notify": true, "tags": ["docs"], "note": "" },
  "children": [
    { "component": "Callout", "tone": "info", "title": "How to read this", "text": "Steps track the pipeline; tags and the note are bound card state." },
    { "component": "Steps", "items": [
      { "title": "Build", "detail": "Typecheck + bundle", "status": "done" },
      { "title": "Unit tests", "status": "running" },
      { "title": "Publish", "status": "pending" }
    ] },
    { "component": "Tabs", "tabs": [
      { "id": "summary", "label": "Summary", "children": [
        { "component": "Markdown", "text": "**Latency** stayed flat while **errors** dropped." },
        { "component": "Badge", "text": "on track", "tone": "ok", "icon": "check-circle" },
        { "component": "BarList", "items": [{ "label": "api", "value": 62 }, { "label": "web", "value": 31 }, { "label": "worker", "value": 7 }] }
      ] },
      { "id": "series", "label": "Series", "children": [
        { "component": "LineChart", "data": [
          { "day": "mon", "p50": 120, "p95": 310 }, { "day": "tue", "p50": 118, "p95": 290 },
          { "day": "wed", "p50": 125, "p95": 330 }, { "day": "thu", "p50": 121, "p95": 305 }
        ], "x": "day", "series": [{ "field": "p50", "label": "p50" }, { "field": "p95", "label": "p95" }], "format": "duration" },
        { "component": "DonutChart", "data": [{ "kind": "pass", "count": 93 }, { "kind": "skip", "count": 5 }, { "kind": "fail", "count": 2 }], "label": "kind", "value": "count", "innerLabel": "tests" }
      ] },
      { "id": "heat", "label": "Heat", "children": [
        { "component": "Heatmap", "data": [
          { "hour": "00", "day": "mon", "errors": 1 }, { "hour": "06", "day": "mon", "errors": 0 }, { "hour": "12", "day": "mon", "errors": 4 },
          { "hour": "00", "day": "tue", "errors": 0 }, { "hour": "06", "day": "tue", "errors": 2 }, { "hour": "12", "day": "tue", "errors": 1 }
        ], "x": "hour", "y": "day", "value": "errors" }
      ] }
    ] },
    { "component": "Stack", "direction": "horizontal", "gap": 12, "children": [
      { "component": "Switch", "label": "Notify on failure", "bind": "notify" },
      { "component": "CheckboxGroup", "label": "Scope", "bind": "tags", "options": [{ "label": "docs", "value": "docs" }, { "label": "api", "value": "api" }, { "label": "web", "value": "web" }] }
    ] },
    { "component": "TextInput", "label": "Release note", "placeholder": "One line", "bind": "note", "action": { "type": "helmx:send", "target": "current", "text": "Append this release note: {$value}" } },
    { "component": "Button", "label": "Ask about tags", "icon": "sparkles", "action": { "type": "helmx:send", "target": "current", "text": "Which tests cover the scope {$state.tags}?" } }
  ]
}
```

`Slot` is plugin-view only (it renders a callout in chat), so it has no chat example here.

## 11. Computed values, condition, and export (object expression syntax)

Inside computed objects a reference is always `{ "$ref": ... }`; `{$...}` strings are literals there.

```ui
{
  "component": "Card",
  "title": "Budget",
  "data": { "budget": 1000, "spent": 355, "rows": [{ "team": "api", "spent": 200 }, { "team": "web", "spent": 155 }] },
  "state": { "showRaw": false },
  "children": [
    { "component": "MetricGrid", "cols": 3, "children": [
      { "component": "MetricCard", "label": "Remaining", "format": "integer", "suffix": " credits", "tone": "ok",
        "value": { "op": "sub", "args": [{ "$ref": "$data.budget" }, { "$ref": "$data.spent" }] } },
      { "component": "MetricCard", "label": "Web share", "format": "percent", "decimals": 0,
        "value": { "op": "div", "args": [{ "$ref": "$data.rows[1].spent" }, { "$ref": "$data.spent" }] } },
      { "component": "MetricCard", "label": "Owner", "value": { "value": { "$ref": "$state.owner" }, "default": "unassigned" } }
    ] },
    { "component": "Switch", "label": "Show raw rows", "bind": "showRaw" },
    { "component": "Table", "visible": { "op": "eq", "left": { "$ref": "$state.showRaw" }, "right": true }, "rows": "{$data.rows}", "rowKey": "team",
      "columns": [{ "key": "team", "label": "Team" }, { "key": "spent", "label": "Spent", "format": "integer" }] },
    { "component": "ActionBar", "actions": [
      { "label": "Export CSV", "icon": "download", "action": { "type": "data:export", "data": "{$data.rows}", "format": "csv", "filename": "budget-2025-Q1",
        "columns": [{ "key": "team", "label": "Team" }, { "key": "spent", "label": "Spent", "format": "integer" }] } }
    ] }
  ]
}
```

## 12. Numeric budget input with a bound result

`inputType: "number"` (not `type`) turns a `TextInput` into a budget input; `min`/`max`/`step` are validated inline and `bind` keeps the value in `$state`.

```ui
{
  "component": "Card",
  "title": "Set retry budget",
  "data": { "used": 2, "cap": 5 },
  "state": { "retries": 3 },
  "children": [
    { "component": "TextInput", "label": "Retries", "inputType": "number", "bind": "retries", "min": 0, "max": "{$data.cap}", "step": 1, "integer": true, "unit": "times" },
    { "component": "MetricCard", "label": "Remaining", "format": "integer", "tone": "ok",
      "value": { "op": "sub", "args": [{ "$ref": "$data.cap" }, { "$ref": "$state.retries" }] } },
    { "component": "Button", "label": "Apply", "variant": "primary", "action": { "type": "helmx:send", "target": "current", "text": "Use {$state.retries} retries for the next run" } }
  ]
}
```
