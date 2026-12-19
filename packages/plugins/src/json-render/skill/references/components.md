# Primitive Props Contracts (29)

Every primitive accepts these common props in addition to the ones listed below:

- `visible`: `boolean`, a path expression that must evaluate to a boolean (e.g. `"{$state.showAdvanced}"`), or a condition object such as `{ "op": "eq", "left": { "$ref": "$state.source" }, "right": "snapshot" }` (`and` / `or` / `not` compose; `eq|ne|gt|gte|lt|lte|in|notIn|contains|isEmpty|notEmpty` compare literals or `{ "$ref": "$state.x" }` objects -- a `{$...}` string is a literal inside conditions; an invalid or failing condition replaces that node with a local warning diagnostic (`role="status"`) instead of silently evaluating to `false` -- the node that could not be evaluated is not shown, and valid siblings are kept; a well-formed condition that simply evaluates to `false` hides the node silently, which is the intent). `false` removes the node from the render tree; sibling nodes are unaffected.
- Children arrays may mix nodes and plain strings (strings render as `Text` body).

Expression values (`{$...}` / `/$...`) are accepted wherever a plain value is accepted unless marked "literal".

## Layout & display (14)

- `Stack`: `direction` (vertical|horizontal, default vertical), `gap` (number), `children`.
- `Card`: `title`, `subtitle`, `children`.
- `Text`: `text`, `variant` (body|title|muted|mono), `lineClamp` (positive integer).
- `Badge`: `text`, `tone` (neutral|accent|ok|warn|err), `icon` (lucide icon name).
- `Markdown`: `text` (standard Markdown rendering; no other props).
- `MetricGrid`: `cols` (1..6), `children` (list of MetricCard). Wraps on narrow containers.
- `MetricCard`: `label`, `value` (string, number, boolean, or expression), `hint`, `tone` (ok|warn|err|accent, default color when omitted), `format?`, `decimals?`, `prefix?`/`suffix?` (see Formats).
- `KeyValueList`: `items: [{ label, value, format?, decimals?, prefix?, suffix? }]`; `value` accepts literals, binding expressions, or computed objects (`$ref`, arithmetic, aggregate, `{ value, default }`) and supports the shared `format` options.
- `Callout`: `tone` (info|warn|err|ok), `title`, `text`, `children`.
- `Steps`: `items: [{ title, detail?, status? }]`, status is pending|running|done|failed (fields accept expressions and computed objects).
- `BarList`: `items: [{ label, value, max? }]` (horizontal proportion bars; `value` / `max` accept numbers, expressions, or computed objects; non-numeric values render `—`, never `NaN`).
- `Table`: see "Table" below.
- `Accordion`: `title`, `defaultOpen` (boolean, default true), `children`. A subtree that has been opened keeps its draft while collapsed.
- `Slot`: plugin-view only -- `name` (a short name resolves to the current plugin's `name`, or fully-qualified `owner/xxx`), `mode` (list|single, default list), children serve as fallback when there are no contributions. Renders contributions injected by other plugins via `ctx.ui.slot({ target })`, each with an independent error boundary. Chat blocks have no plugin host; `Slot` renders a callout there.

## Forms & interaction (8)

All form controls accept `bind: "<key>"` to read/write `$state.<key>` (key: `^[A-Za-z_][\w-]{0,63}$`, never `__proto__`/`constructor`/`prototype`). With `bind`, the control's `value` prop is ignored; the bound state is the single source. Controls are truly disabled in read-only previews and while streaming. `secret` inputs cannot be bound.

- `TextInput`: `label?`, `placeholder?`, `value?`, `secret?` (password style; the value can only be submitted through the attached `helmx:action` and is never echoed into `$result`, notifications, exports, or copied data), `inputType?` (`text`|`number` only; a password input is `secret: true`, never an input type -- `inputType: "password"` is rejected at validation and, if it still reaches the renderer, shows an explicit "Unsupported input type" diagnostic with no input rendered. `type` is only the component-name alias -- it is never an input type. Alone (`{ "type": "TextInput" }`) or equal to `component` it is a legal alias; anything else written in `type` is an error with a hint (`unknown_prop` on `TextInput` conflicts: numeric/text inputs use `inputType: "number" | "text"`; passwords use `secret: true`), in both tree shorthand and flat `props.type`, with no compatibility mapping. Always write `inputType`, `min?`/`max?`/`step?` (`step` must be > 0)/`unit?`/`integer?` (with `inputType: "number"`; out-of-range or non-integer shows an inline error), `bind?`, `action?` (triggered by the submit button or Enter; `{$value}` is the input). `submitOn` belongs to `CheckboxGroup` only -- on `TextInput` it is an unknown prop.
- `Select`: `label?`, `value?`, `options: [{ label, value }]`, `bind?`, `action?` (fires on selection; `{$value}`). With an action the new value is applied optimistically and rolled back inline on failure.
- `Switch`: `label?`, `value?` (boolean), `bind?`, `action` (fires on toggle; `{$value}` is the new boolean). Same optimistic/rollback semantics as `Select`.
- `CheckboxGroup`: `label?`, `value?` (array of selected values), `options: [{ label, value }]`, `bind?`, `submitOn?` (`change` | `submit`, default `submit`: batches until an `ActionBar`/`Button` submits; `change` submits on every toggle), `action?` (`{$value}` is the selection array).
- `SchemaForm`: `schema` (required standard JSON Schema object with `type: "object"` and non-empty `properties`; supports nested `object.properties`, arrays, scalar-valued dictionaries, labeled enums (`oneOf` with `const` and `title`), numeric bounds, string lengths, and JSON fields. String formats include `date`, `date-time`, `time`, `uri`, `model`, `node`, `profile`, `directory`, and `file`. `format: "conversation"` on an integer selects a conversation ID. `x-helmx` can declare `widget` (`textarea`, `month`, `date-range`, `time-range`, `date-time-range`, `timezone`, `duration`, `tags`, `json`), `unit`, `collapsed`, a `placeholder`, or a `nodeRef` for path fields. Date, time, and date-time ranges pair an object's `start`/`end` properties and report a reversed range on `end`; `timezone` is a searchable IANA picker. One boolean or enum property may drive `if`/`then`/`else` with `required` and `properties: { field: false }` for conditional fields. Form schemas can contain up to 64 fields to a depth of 6), `title?`, `description?`, `initialValues?` (supports expression bindings such as `{$data...}`), `submitLabel?`, `browseNodeId?` (target node for `directory`/`file` pickers, defaults to `"local"`), `bind?` (binds the whole validated payload object), `action` (runs only after client-side validation succeeds; injects `{$form.<key>}` and whole-object `{$form}` / `{$value}`). Invalid or empty-field schemas render an explicit error callout instead of failing silently.
- `Button`: `label`, `icon?`, `variant?` (primary|secondary|danger|ghost), `confirm?` (text; shows a danger confirmation before running), `action`.
- `ActionBar`: `actions: [{ label, icon?, variant?, confirm?, action }]` or `children` (horizontal button group). At most one `primary` per bar.
- `Tabs`: `tabs: [{ id, label, children }]` (children is an array of tree nodes). Tab panels keep their drafts when switching.

## Table

`Table` is a declarative data table. Default (no `pagination` / `selectable` / `summary` / `expandable`) renders just the table and `rowActions`, like before.

- `columns: [{ key, label?, format?, align?, width?, sortable?, filterable?, tone?, monospace? }]` -- `key` is a row field path (`a.b` allowed); `label` defaults to `key`. `format` drives sorting and rendering (`number` numeric, `date` by time, otherwise locale-aware text collation).
- `rows: [{...}]` -- array of row objects; may be an expression (`"{$data.items}"`).
- `rowKey?: string` -- field for stable identity (default: `id`, then `key`, then index). Duplicate keys fall back to index with a callout; without a stable key, selection/expansion/action feedback are cleared when the data set changes.
- `empty?`, `loading?: boolean`, `dense?: boolean`.
- Sorting: column `sortable: true` or table-level `sortable: true` (all columns); `defaultSort?: { key, order: 'asc'|'desc' }`; header `aria-sort`.
- Search: `searchable: true` (+ `searchKeys?: string[]`, up to 16 keys, default all columns; `searchPlaceholder?`) -- instant filter as you type.
- Column filters: `filterable: true` columns open a Popover (`number` -> min/max, `date` -> from/to `YYYY-MM-DD`, otherwise enum multi-select of up to 50 distinct values). `filters?: { key, op?: 'eq'|'ne'|'gt'|'gte'|'lt'|'lte'|'in', value }[]` sets initial filters (values may bind `$state`).
- External linkage: `filter?: { field, value, allValue? }` -- renders only rows with `row[field] === value`; when `value === allValue` (default: `'*'`, `'all'`, or `null`) nothing is filtered. Typical: `{ "field": "region", "value": "{$state.region}", "allValue": "all" }` so a chart click or `Select.bind` drives the table. `onFilterChange` receives `$filter: { search, column, external }` and, like `onSelectionChange`, accepts only `state:set` / `state:reset` -- a host action or `helmx:send` there draws an `invalid_action` **warning** at validation (`@ /onFilterChange/type`) and is refused with a notification when the interaction actually happens (the table is the real gate, #30). It fires only on real user interaction, never on mount, refresh, or controlled echo.
- Selection: `selectable: true` (+ `selectAllLabel?`) -- header select-all (current page) with indeterminate state and an "Invert selection" header menu item; selection persists across pages by `rowKey`. Controlled: `selectedKeys?: unknown[]` (bind `$state.selected`) and `onSelectionChange` (`$selection: { keys, rows }`; `state:set` / `state:reset` only, see `onFilterChange`).
- Batch actions: `batchActions: [{ label, icon?, variant?, action }]` (up to 8) -- shown in a `BatchBar` (`N selected`) when at least one row is selected. Scope: `$selection: { keys, rows }` and `$rows` (= selected rows). Example: `{ type: "helmx:send", text: "Analyze these rows: {$selection.rows}" }`.
- Pagination: `pagination?: { pageSize, pageSizeOptions?, showTotal? }` or `pagination: true` (pageSize 10). Without pagination, more than 500 rows renders an explicit callout and the first 500 rows only (never a silent cut; a `table_rows_exceeded` warning). More than 32 columns (including the selection / expand / rowActions columns) is the same: a `table_columns_exceeded` warning, and the renderer truncates to 32 with a notice.
- Summary rows: `summary?: [{ key, agg: 'sum'|'avg'|'count'|'min'|'max', label?, format? }]` (tfoot; `format` inherits the column).
- Cells: `format?` (see Formats) + `decimals?` and `prefix?`/`suffix?`; `badge?: true | { toneMap: { [value]: neutral|accent|ok|warn|err } }` (status badge; `true` infers ok/err/warn/pending semantics); `progress?: { max?, tone? }` (inline progress bar for numeric columns); `monospace?: true`; `align?` (numbers/dates default right-aligned with `tabular-nums`).
- Row expansion: `expandable: { fields: [{ key, label? }] }` (up to 24 fields, `key` required; nested row paths rendered as a KeyValueList, not counted against the node budget) or `expandable: { children: [display nodes] }` (spec nodes rendered via the normal tree with `$row` in scope, counted against the card node budget). `render` is not supported. The expanded subtree is **display-only**: any `action` / `actions` / `onSelect` / `rowActions` / `batchActions` / `onFilterChange` / `onSelectionChange` inside is an `invalid_action` error (`Table expand subtree is display-only`). Toggle button exposes `aria-expanded` and `Enter`/`Space`.
- Export: `exportable?: boolean | ('csv'|'json'|'markdown')[]` (default csv+json+markdown) -- copies the **filtered and sorted** rows (all pages) via the shared copy menu; CSV neutralizes formula cells.
- `rowActions?: [{ label, tone?: primary|danger, confirm?, action }]` -- per-row buttons (`xs`); `{$row.<field>}` is available inside `action`. Disabled in read-only previews.
- `title?`.

Limits (from `table-model.ts`, shared with the validator): `MAX_TABLE_ROWS = 500`, `MAX_TABLE_COLUMNS = 32`, `MAX_FILTER_ENUM_VALUES = 50`, `MAX_SEARCH_KEYS = 16`, `MAX_EXPAND_FIELDS = 24`, `MAX_BATCH_ACTIONS = 8`, `DEFAULT_PAGE_SIZE = 10`, `MAX_PAGE_SIZE = 200`.

## Charts (7)

All charts read numbers strictly: only finite numbers are values; `null`/`undefined`/non-numeric strings/`NaN`/`±Infinity` are empty (line breaks, bars/donut segments skipped and counted in the legend as `N empty`); zero is a real value and is drawn. Series are capped at `MAX_CHART_SERIES = 12` and rows at `MAX_CHART_POINTS = 500` (fixed; exceeding truncates with an explicit callout, never silently). `tone` on series and `Trend` is the closed set `accent|ok|warn|err` (`Trend` also accepts `auto`; an invalid tone is diagnosed and falls back to `accent`). Size props are clamped to `1..max` (out-of-range values snap to the bound, they do not error). Charts expose only the props listed below -- there is no `curve`, `maxPoints`, `decimals`, or `unit` on charts; number display follows the shared `format` defaults. Negative values: `BarChart` draws below the zero baseline, `LineChart`/`Sparkline` include them in the domain, `DonutChart`/`Progress`/`Heatmap` (sequential) treat them as empty.

- `LineChart`: `data: [{...}]`, `x: <field>`, `series: [{ field, label?, tone? }]`, `yMin?`/`yMax?`, `height?` (max 320, default 180), `showDots?` (default: on when <= 60 points), `showArea?`, `format?`, `onSelect?`, `title?`. Lines are monotone-interpolated.
- `BarChart`: `data`, `x`, `series` (multiple series = grouped bars), `layout?` (auto|vertical|horizontal; `auto` switches to horizontal above 12 rows), `stacked?`, `yMax?`, `height?` (max 320, default 200), `format?`, `onSelect?`, `title?`.
- `DonutChart`: `data`, `label: <field>`, `value: <field>`, `innerLabel?` (center text; may bind `{$state.x}`), `size?` (max 200, default 140), `format?`, `onSelect?`, `title?`. Legend chips show `value (share%)`.
- `Sparkline`: `data` (array of objects or numbers), `value?: <field>` (omitted for number arrays), `tone?`, `width?` (max 200, default 100), `height?` (max 60, default 28), `compare?: number` (dashed baseline).
- `Progress`: `value: number` (0..1 ratio; with `max?` it is `value/max`), `tone?`, `label?`, `showValue?`, `striped?` (in-progress animation), `segments?: [{ value, tone?, label? }]` (stacked). Out-of-range values are clamped and announced as clamped (`aria-valuetext` shows percentage like `42.0%` in 0..1 ratio mode, or `3 / 4` when `max` is declared).
- `Heatmap`: `data`, `x`, `y`, `value`, `colorScale?` (sequential|diverging; diverging centers on 0 and accepts negatives), `cellSize?` (max 32, default 18), `format?`, `onSelect?`, `title?`. Grid capped at `MAX_HEATMAP_COLS = 40` x `MAX_HEATMAP_ROWS = 24` (960) cells -- beyond that the excess is truncated with an explicit `Showing the first N of M` notice and a `heatmap_cells_exceeded` warning (not an error); duplicate (x, y) keeps the last value and is counted in a callout.
- `Trend`: `value: number`, `baseline: number`, `tone?` (auto|accent|ok|warn|err; `auto` uses `invert?` to decide whether up is good), `decimals?`, `label?`, `showDelta?`. A zero baseline shows the absolute delta instead of a percentage.

### Chart click linkage

With `onSelect`, clicking (or `Enter`/`Space` on a focused point) dispatches the action with `{ $category: <x value>, $value: <number|null>, $series?: <field>, $item: <row> }` added to the scope. The usual pattern writes state so a `Table.filter` reacts:

```json
{ "type": "state:set", "key": "region", "value": "{$category}" }
```

The legend renders interactive series toggle buttons (`aria-pressed`) that hide/show series (at least one stays visible), with or without `onSelect` (read-only previews render plain legend list items). Charts with `onSelect` are keyboard reachable (roving focus, `ArrowLeft`/`ArrowRight` between points, `Enter`/`Space` selects) and expose an `sr-only` data table; without `onSelect` the SVG is decorative (`role="img"` + summary label) and skipped by Tab. Series without an explicit `tone` use the theme's categorical chart palette (`--chart-1`..`--chart-8`); explicit `tone` uses semantic tokens (`accent|ok|warn|err`). Narrow containers thin out x-axis labels and wrap/stack the legend.

## Formats

`format` on `MetricCard`, `Table` columns/summary, charts, and `data:export` columns is one closed set served by one implementation (`SPEC_VALUE_FORMATS`): `text | number | integer | currency | percent | date | datetime | bytes | duration | compact`, with optional `decimals` (0..6), `prefix`/`suffix` (plain text around the number, never interpreted), and `currency` (`unit` is an alias) -- an ISO 4217 code prints `USD 1,234.00`, any other string is used verbatim as a leading symbol; by default the symbol follows the locale (`$` / `¥`). Rules: `percent` takes a fraction (`0.42` -> `42.0%`; a string that already ends in `%` is recognized as-is); `number` groups thousands with 2 decimals by default (`128` -> `128.00`; use `integer` or `decimals: 0` for whole numbers); `currency` never compresses large amounts; `date` accepts epoch ms, ISO strings, or `YYYY-MM-DD` (local midnight) and formats per locale; `datetime` adds `HH:mm`; `bytes`/`duration` share the host's `formatBytes`/`formatDurationMs`. Missing or invalid input renders the placeholder `--` (`text` renders an empty string), never `NaN` or `Invalid Date`.

<!-- BEGIN GENERATED CONTRACT -->
## Generated Contract Reference (29 primitives, 6 actions)

Common props on every primitive: `visible?` (condition), `density?` (compact|comfortable).

### Layout (5)

- `Stack`: `direction?` (vertical|horizontal), `gap?` (number|expr), `wrap?` (boolean|expr), `align?` (start|center|end|stretch), `justify?` (start|center|end|between); children optional
- `Card`: `title?` (string|expr|computed), `subtitle?` (string|expr|computed); children optional
- `Accordion`: `title` (string|expr), `defaultOpen?` (boolean|expr); children optional
- `Slot`: `name` (string), `mode?` (list|single); children optional
- `Tabs`: `tabs` (array|expr)

### Display (9)

- `Text`: `text` (string|number|boolean|expr|computed), `variant?` (body|title|muted|mono), `lineClamp?` (integer, 1..20)
- `Badge`: `text` (string|number|boolean|expr|computed), `tone?` (neutral|accent|ok|warn|err), `icon?` (string)
- `Markdown`: `text` (string|expr|computed)
- `MetricGrid`: `cols?` (integer, 1..6); children required
- `MetricCard`: `label?` (string|expr|computed), `value` (string|number|boolean|expr|computed), `hint?` (string|expr|computed), `tone?` (accent|ok|warn|err), `format?` (text|number|integer|currency|percent|date|datetime|bytes|duration|compact), `decimals?` (integer, 0..6), `prefix?` (string), `suffix?` (string)
- `KeyValueList`: `items` (array|expr|computed)
- `Callout`: `tone?` (info|warn|err|ok), `title?` (string|expr|computed), `text?` (string|expr|computed); children optional
- `Steps`: `items` (array|expr|computed)
- `BarList`: `items` (array|expr|computed)

### Forms & Interaction (7)

- `TextInput`: `label?` (string|expr), `placeholder?` (string), `value?` (expr), `secret?` (boolean), `bind?` (string), `inputType?` (text|number), `min?` (number|expr), `max?` (number|expr), `step?` (number, >0), `unit?` (string), `integer?` (boolean), `action?` (action), `disabled?` (boolean|expr), `readOnly?` (boolean|expr)
- `Select`: `label?` (string|expr), `value?` (expr), `options` (array|expr), `action?` (action), `bind?` (string), `placeholder?` (string), `disabled?` (boolean|expr)
- `Switch`: `label?` (string|expr), `value?` (boolean|expr), `action?` (action), `bind?` (string), `disabled?` (boolean|expr)
- `CheckboxGroup`: `label?` (string|expr), `value?` (expr), `options` (array|expr), `action?` (action), `bind?` (string), `submitOn?` (change|submit), `disabled?` (boolean|expr)
- `SchemaForm`: `schema` (object|expr), `title?` (string), `description?` (string), `initialValues?` (expr), `submitLabel?` (string), `browseNodeId?` (string), `action?` (action), `bind?` (string)
- `Button`: `label` (string|expr), `icon?` (string), `variant?` (primary|secondary|danger|ghost), `action` (action), `confirm?` (string), `disabled?` (boolean|expr), `pendingText?` (string)
- `ActionBar`: `actions?` (array|expr); children optional

### Data (1)

- `Table`: `columns?` (array), `rows` (array|expr|computed), `rowKey?` (string), `empty?` (string|expr|computed), `loading?` (boolean|expr), `dense?` (boolean|expr), `title?` (string|expr|computed), `sortable?` (boolean|expr), `defaultSort?` (object), `searchable?` (boolean|expr), `searchKeys?` (array), `searchPlaceholder?` (string), `filters?` (array), `filter?` (object), `onFilterChange?` (action, local-only), `selectable?` (boolean|expr), `selectAllLabel?` (string), `selectedKeys?` (expr), `onSelectionChange?` (action, local-only), `batchActions?` (array), `rowActions?` (array), `pagination?` (boolean|object), `summary?` (array), `expandable?` (boolean|object), `exportable?` (boolean|array), `maxHeight?` (number|expr)

### Charts (7)

- `LineChart`: `data` (array|expr|computed), `x` (string), `series?` (array), `yMin?` (number|expr|computed), `yMax?` (number|expr|computed), `height?` (integer, 120..320), `showDots?` (boolean|expr), `showArea?` (boolean|expr), `format?` (text|number|integer|currency|percent|date|datetime|bytes|duration|compact), `onSelect?` (action), `title?` (string|expr|computed)
- `BarChart`: `data` (array|expr|computed), `x` (string), `series?` (array), `layout?` (auto|vertical|horizontal), `stacked?` (boolean|expr), `yMax?` (number|expr|computed), `height?` (integer, 120..320), `format?` (text|number|integer|currency|percent|date|datetime|bytes|duration|compact), `onSelect?` (action), `title?` (string|expr|computed)
- `DonutChart`: `data` (array|expr|computed), `label` (string), `value` (string), `innerLabel?` (string|expr|computed), `innerValue?` (string|number|boolean|expr|computed), `size?` (integer, 96..200), `format?` (text|number|integer|currency|percent|date|datetime|bytes|duration|compact), `onSelect?` (action), `title?` (string|expr|computed)
- `Sparkline`: `data` (array|expr|computed), `value?` (string), `tone?` (accent|ok|warn|err), `width?` (integer, 60..200), `height?` (integer, 20..60), `compare?` (number|expr|computed)
- `Progress`: `value` (number|expr|computed), `max?` (number|expr|computed), `tone?` (accent|ok|warn|err), `label?` (string|expr|computed), `showValue?` (boolean|expr), `striped?` (boolean|expr), `segments?` (array|expr|computed)
- `Heatmap`: `data` (array|expr|computed), `x` (string), `y` (string), `value` (string), `colorScale?` (sequential|diverging), `cellSize?` (integer, 10..32), `format?` (text|number|integer|currency|percent|date|datetime|bytes|duration|compact), `onSelect?` (action), `title?` (string|expr|computed)
- `Trend`: `value` (number|expr|computed), `baseline` (number|expr|computed), `tone?` (auto|accent|ok|warn|err), `invert?` (boolean|expr), `decimals?` (integer, 0..6), `label?` (string|expr|computed), `showDelta?` (boolean|expr)

### Action Directives (6)

- `helmx:action`: `pluginId?`, `actionId`, `input?`, `resultKey?`, `secret?`
- `helmx:open`: `target`, `split?`, `secret?`
- `helmx:send`: `target?`, `text`, `whenBusy?`, `secret?`
- `state:set`: `key`, `value`, `secret?`
- `state:reset`: `key?`, `secret?`
- `data:export`: `data`, `format`, `filename?`, `title?`, `columns?`, `secret?`

### Shared Formats

`text | number | integer | currency | percent | date | datetime | bytes | duration | compact`

### Spec Limits (validator + renderer single budget)

`MAX_SPEC_DEPTH = 32`, `MAX_SPEC_NODES = 1000`, `MAX_FLAT_ELEMENTS = 1000`, `MAX_TABLE_ROWS = 500`, `MAX_TABLE_COLUMNS = 32`, `MAX_CELL_CHARS = 2000`, `MAX_CHART_POINTS = 500`, `MAX_CHART_SERIES = 12`, `MAX_HEATMAP_CELLS = 960`, `MAX_STRING_CHARS = 20000`, `MAX_MARKDOWN_CHARS = 50000`, `MAX_LIST_ITEMS = 500`, `MAX_SCHEMA_FIELDS = 64`, `MAX_BATCH_ACTIONS = 8`, `MAX_EXPAND_FIELDS = 24`, `MAX_FILTER_ENUM_VALUES = 50`, `MAX_PAGE_SIZE = 200`, `MAX_PATH_SEGMENTS = 16`, `MAX_SPEC_BYTES = 524288`, `MAX_EXPR_DEPTH = 8`, `MAX_EXPR_NODES = 128`, `MAX_AGGREGATE_ROWS = 20000`, `MAX_EXPORT_CELLS = 200000`, `MAX_EXPORT_CELL_LENGTH = 10000`, `MAX_EXPORT_BYTES = 4194304`
<!-- END GENERATED CONTRACT -->
