# Primitive Props Contracts (classic 22)

Quick reference for the 22 original primitives. The full set (these 22 plus the `Table` extension props and 7 charts) with `visible`, `bind`, formats and limits lives in `components.md`.

Every primitive accepts `visible` (boolean or expression) and expression values (`{$...}` / `/$...`) wherever a plain value is accepted.

## Layout & display (14)

- `Stack`: `direction` (vertical|horizontal, default vertical), `gap` (number), `children`.
- `Card`: `title`, `subtitle`, `children`.
- `Text`: `text`, `variant` (body|title|muted|mono), `lineClamp` (positive integer).
- `Badge`: `text`, `tone` (neutral|accent|ok|warn|err), `icon` (lucide icon name).
- `Markdown`: `text` (standard Markdown rendering; no other props).
- `MetricGrid`: `cols` (1..6), `children` (list of MetricCard).
- `MetricCard`: `label`, `value`, `hint`, `tone` (ok|warn|err|accent, default color when omitted), `format?`, `unit?`.
- `KeyValueList`: `items: [{ label, value }]`.
- `Callout`: `tone` (info|warn|err|ok), `title`, `text`, `children`.
- `Steps`: `items: [{ title, detail?, status? }]`, status is pending|running|done|failed.
- `BarList`: `items: [{ label, value, max? }]` (horizontal proportion bars).
- `Table`: `columns: [{ key, label? }]`, `rows` (array of objects), `empty`, `rowActions: [{ label, tone?: primary|danger, action }]` (`{$row.field}` available inside action). Sorting, search, filters, selection, batch actions, pagination, summary, expansion and export are documented in `components.md`.
- `Accordion`: `title`, `defaultOpen` (boolean, default true), `children`.
- `Slot`: plugin-view only -- `name`, `mode` (list|single, default list), children serve as fallback. Chat blocks have no plugin host; `Slot` renders a callout there.

## Forms & interaction (8)

All form controls accept `bind: "<key>"` to read/write `$state.<key>`; `secret` inputs cannot be bound. Controls are disabled in read-only previews and while streaming.

- `TextInput`: `label?`, `placeholder?`, `value?`, `secret?`, `type?` (`text`|`number`) with `min?`/`max?`/`step?`/`unit?`, `bind?`, `action?` (submit button or Enter; `{$value}` is the input).
- `Select`: `label?`, `value?`, `options: [{ label, value }]`, `bind?`, `action?` (fires on selection; `{$value}`; optimistic with inline rollback on failure).
- `Switch`: `label?`, `value?` (boolean), `bind?`, `action` (fires on toggle; `{$value}` is the new boolean).
- `CheckboxGroup`: `label?`, `value?` (array), `options: [{ label, value }]`, `bind?`, `submitOn?` (`change` or batched), `action?` (`{$value}` is the selection array).
- `SchemaForm`: `schema` (required JSON Schema `type: "object"` with non-empty `properties`; supports `string`, `number`, `integer` with `minimum`/`maximum`, `boolean`, `enum`, `array` with string `items.enum` or `items: { type: "string" }` and `minItems`/`maxItems`, `format: "model" | "node" | "profile" | "directory" | "file"`, and JSON fallback), `title?`, `description?`, `initialValues?` (expression bindings allowed), `submitLabel?`, `browseNodeId?` (defaults to `"local"`), `bind?` (whole validated payload), `action` (runs only after client-side validation; injects `{$form.<key>}` and `{$form}` / `{$value}`). Invalid schemas render an explicit error callout.
- `Button`: `label`, `icon?`, `variant?` (primary|secondary|danger|ghost), `confirm?`, `action`.
- `ActionBar`: `actions: [{ label, icon?, variant?, confirm?, action }]` or `children` (horizontal button group).
- `Tabs`: `tabs: [{ id, label, children }]`. Visited tab panels keep their drafts.
