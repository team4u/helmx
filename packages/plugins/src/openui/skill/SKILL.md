---
name: generative-ui
managedByPlugin: builtin:openui
description: Generate interactive Helmx cards using OpenUI Lang in ui fences for editable choices, calculators, forms, linked charts and tables, or actions the user can trigger. Load before writing a ui block.
---

Use a `ui` fence for a self-contained interactive card. Keep prose and simple comparisons in Markdown. Interleave separate cards with their explanations when the reader needs several decisions. Never use a business action for a mockup.

Write `root = Card([header, content])` first. Put each assignment on a single line. Reference components by name and define each exactly once. Use quoted strings, object literals, arrays and ordinary expressions. Look up the exact positional signatures in `references/components.md` and examples in `references/examples.md`. Never emit JSON trees, scripts, queries, mutations or multi-step actions.

```ui
root = Card([toggle, result], "发布范围")
$preview = true
toggle = Switch("仅预览", $preview)
result = Text($preview ? "只检查变更" : "包含正式发布", "muted")
```

- Give the reader one clear decision per group. Use short titles, muted details, a leading icon and a trailing badge for lists. Use a compact two-column grid for short alternatives. Let text wrap. Use charts for trends and tables for sortable comparisons.
- Declare each `$variable` with a literal default. Bind a control directly to it. Use `@Set` or `@Reset` for a single local change. Use `@Filter(rows, "status", "==", $status)` for equality. Limit `@Each` to bounded lists of display components.
- Use only actions found in the live catalog. Check the actual input schema. For `@Call` and `@Refresh`, copy the exact `pluginId.actionId` from `run_action` discovery, e.g. `core:nodes.list`. Keep the namespace colon inside the plugin ID. Mark irreversible buttons `danger` and provide clear confirmation text. A manual `@Refresh` requires a read-only action. Never embed credentials. Use a secret `TextInput` only when the receiving action explicitly declares `x-helmx.secret: true` on a top-level string field. Set that field directly to `@Event("value")` once in a literal `@Call` input. No state, defaults or result binding. Otherwise direct users to the normal credentials UI.
- Use `builtin:openui.validate_spec` with `{code}` to check complex cards and every card with `@Call` or `@Refresh` before emitting them. Fix diagnostics. A completed card waits for an explicit gesture. Never claim an action ran on render.
