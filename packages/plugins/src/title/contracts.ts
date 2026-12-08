/** builtin:title public contracts and constants. */
import { s, type Infer } from '@helmx/protocol/browser'

export const TITLE_PLUGIN_ID = 'builtin:title' as const
export const TITLE_ACTION_GENERATE = 'generate' as const
export const TITLE_COMMAND_ID = 'generate-title' as const
export const TITLE_COMMAND_SLASH = 'title' as const

export const TITLE_GENERATE_INPUT_SCHEMA = s.object({
  conversationId: s.optional(
    s.integer({
      minimum: 1,
      description: 'Target conversation ID (defaults to current conversation context)',
    }),
  ),
})

export const TITLE_GENERATE_OUTPUT_SCHEMA = s.object({
  conversationId: s.integer({ description: 'Updated conversation ID' }),
  previousTitle: s.string({ description: 'Title before generation' }),
  title: s.string({ description: 'Generated conversation title' }),
  changed: s.boolean({ description: 'Whether the title changed' }),
})

export type TitleGenerateInput = Infer<typeof TITLE_GENERATE_INPUT_SCHEMA>
export type TitleGenerateResult = Infer<typeof TITLE_GENERATE_OUTPUT_SCHEMA>

export interface TitlePluginConfig {
  autoTitle?: boolean
  model?: string
}

export interface TitlePluginOptions {
  modelTimeoutMs?: number
}
