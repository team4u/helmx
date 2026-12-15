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

## 4. Manual refresh: initial snapshot, result replaces it in place

```ui
{
  "component": "Card",
  "title": "Node status",
  "refresh": { "type": "helmx:action", "pluginId": "builtin:nodes", "actionId": "list", "input": {}, "resultKey": "nodes" },
  "data": { "generatedAt": "2025-01-01T00:00:00Z" },
  "result": { "nodes": [{ "nodeId": "local", "status": "online", "diskFreeGb": 128 }] },
  "children": [
    { "component": "Text", "variant": "muted", "text": "Snapshot: {$data.generatedAt}" },
    { "component": "Table", "rows": "{$result.nodes}", "rowKey": "nodeId", "exportable": ["csv", "json"],
      "columns": [
        { "key": "nodeId", "label": "Node", "monospace": true },
        { "key": "status", "label": "Status", "badge": true },
        { "key": "diskFreeGb", "label": "Disk free", "format": "number", "unit": "GB" }
      ] }
  ]
}
```

The table reads `$result.nodes`, which is seeded from `result` with the initial snapshot. The toolbar shows a refresh button because `refresh` is declared; clicking it runs the action and replaces `$result.nodes` in place (the card stamps the new snapshot time). Nothing refreshes without the click.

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
