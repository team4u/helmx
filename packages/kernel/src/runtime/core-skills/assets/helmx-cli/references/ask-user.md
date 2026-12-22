# Schema-driven questions with `ask_user`

Use `questions` for one to four short choices, text answers or Yes/No questions. Use `inputSchema` with a `title` when the user needs to supply typed data. You can pass a partial `initialValues` object with the schema. Include existing values that the user can review. The tool returns `{ outcome, answers }` as structured JSON. The `questions` entry also returns the existing readable list of answers.

```json
{
  "title": "Export preferences",
  "inputSchema": {
    "type": "object",
    "additionalProperties": false,
    "required": ["maxRows"],
    "properties": {
      "maxRows": { "type": "integer", "minimum": 1, "title": "Maximum rows" },
      "includeHeader": { "type": "boolean", "title": "Include header", "default": true },
      "notes": { "type": "string", "x-helmx": { "widget": "textarea" } }
    }
  },
  "initialValues": { "maxRows": 100 }
}
```

Use JSON Schema for constraints. Use `x-helmx.title`, `description` or `placeholder` for localized display text. These accept a string or a map with `en` and `zh-CN` keys. Label choices with `oneOf` entries containing `const` and `title`. Set `x-helmx.recommended: true` on a recommended option. For choices that also accept free text, use `anyOf` with the labeled choices and `{ "type": "string", "pattern": "\\S" }`.

Use `x-helmx.widget` for `textarea`, `json`, `duration`, `month`, `date-range`, `time-range`, `date-time-range`, `timezone`, `tags` or `url`. Set `x-helmx.unit` on a duration to `ms`, `s`, `min` or `h`. `x-helmx.collapsed` controls initial field visibility. The `json` widget can edit a field with an unspecified `type`.

Use the tool to collect information. Handle cancellation and supersession as separate outcomes. Requests for approval must use the host's approval mechanisms. Avoid secret inputs, masked values, and action bindings in the schema.
