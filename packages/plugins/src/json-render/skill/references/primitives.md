# Classic 22 Primitives (index)

This path is kept for existing callers. The single source of truth for every Props contract (these 22, the extended `Table`, and the 7 charts, plus common `visible`, `bind`, formats and limits) is `components.md` -- load it with:

`load_skill({ skillId: "generative-ui", path: "references/components.md" })`

Quick orientation (names only; Props live in `components.md`):

- Layout & display (14): `Stack`, `Card`, `Text`, `Badge`, `Markdown`, `MetricGrid`, `MetricCard`, `KeyValueList`, `Callout`, `Steps`, `BarList`, `Table`, `Accordion`, `Slot` (plugin-view only; chat blocks render a callout).
- Forms & interaction (8): `TextInput`, `Select`, `Switch`, `CheckboxGroup`, `SchemaForm`, `Button`, `ActionBar`, `Tabs`.

Common rules that apply to all of them:

- `visible` accepts a boolean or an expression; `false` removes the node.
- Form controls accept `bind: "<key>"` to read/write `$state.<key>`; `secret` inputs cannot be bound. Controls are disabled in read-only previews and while streaming.
- Expression values (`{$...}` / `/$...`) are accepted wherever a plain value is accepted.
