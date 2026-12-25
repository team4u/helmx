# Host Action Directives (index)

This path is kept for existing callers. The single source of truth for every action directive -- the three host directives below plus the card-local `state:set` / `state:reset` / `data:export`, `resultKey`, the root `refresh` declaration, and the full safety rules -- is `state-and-actions.md`:

`load_skill({ skillId: "generative-ui", path: "references/state-and-actions.md" })`

Summary (details live there):

1. Invoke a plugin action: `{ "type": "helmx:action", "pluginId", "actionId", "input", "resultKey?" }` -- look up the catalog first (`helmx actions list --json`); `resultKey` writes the host output to `$result.<key>`.
2. Open a target: `{ "type": "helmx:open", "target": "conversation:<id>" | "screen:<pluginId>/<screenId>" | "artifact:<id>", "split": true }`. Artifacts can also be inlined in reply bodies via `[filename](artifact:<id>)`.
3. Send input: `{ "type": "helmx:send", "target": "current", "text" }` (human origin). Omit `target` or write `"current"` for the current conversation; an explicit `target` expression that evaluates to nothing is an error, never a fallback.

## Safety boundaries

- The value of an `action` field is exactly one directive object, never an array. Actions trigger only on explicit user click/submit; pure display components and charts without `onSelect` never invoke actions.
- Single-control inputs submit via `{$value}`; `SchemaForm` via `{$form.<field>}` (and `{$form}` / `{$value}`); tables via `{$row}` / `{$selection}`. `secret` input values go only into the attached `helmx:action` input.
- Components execute no arbitrary JS; the evaluator only parses data paths, with no eval. The host enforces each action's real permission and `inputSchema`; a card cannot grant itself abilities.
