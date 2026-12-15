# The Three Host Action Directives

The value of an `action` field is one directive object (never an array). Three of them reach the host; three more (`state:set`, `state:reset`, `data:export`) are handled inside the card -- see `state-and-actions.md`.

1. Invoke a plugin action: `{ "type": "helmx:action", "pluginId": "<pluginId>", "actionId": "<actionId>", "input": {}, "resultKey?": "<key>" }`. Chat blocks pass pluginId explicitly (e.g. builtin:triggers); actionId is the ID within that plugin -- look up the action catalog and Schema first (`helmx actions list --json`). With `resultKey`, the host output is written to `$result.<key>` (used by the card toolbar's refresh button).
2. Open a target: `{ "type": "helmx:open", "target": "conversation:<id>" | "screen:<pluginId>/<screenId>" | "artifact:<id>", "split": true }` (when target is "artifact:<id>", the artifact preview opens directly; split true opens the conversation/Screen in the right stage). In reply bodies you can also inline-render artifacts via `[filename](artifact:<id>)` or `![title](artifact:<id>)`.
3. Send input: `{ "type": "helmx:send", "target": "current", "text": "..." }` (submitted with human origin). When target is omitted or `"current"`, it defaults to the current conversation -- write it this way when interacting inside a conversation card; use `"conversation:<id>"` only when explicitly sending to another conversation. A `target` expression that evaluates to nothing is an error, never a fallback to the current conversation.

## Safety boundaries

- Pure display components (Text/Markdown/Badge/Metric/charts without `onSelect`) never invoke actions automatically; actions trigger only on explicit user click/submit.
- Single-control inputs submit via `{$value}`; multi-field `SchemaForm` submits via `{$form.<field>}` (and whole-object `{$form}` / `{$value}`) in both `helmx:send` text templates and `helmx:action` `input` payloads (preserving raw JS types for whole-expression values). `secret` input values go only into the attached `helmx:action` input.
- Components execute no arbitrary JS; the evaluator only parses data paths, with no eval. The host enforces each action's real permission and `inputSchema`; a card cannot grant itself abilities.
