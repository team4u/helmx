import { s, type Infer } from '@helmx/protocol/browser'

export const FOLLOW_UP_PLUGIN_ID = 'builtin:follow-up'
export const FOLLOW_UP_ACTION_GENERATE = 'generate'
export const FOLLOW_UP_MAX_SUGGESTIONS = 2
export const FOLLOW_UP_MAX_CHARS = 120

const positiveId = s.integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER })
export const FOLLOW_UP_INPUT_SCHEMA = s.object({
  conversationId: positiveId,
  entryId: positiveId,
  completionSeq: positiveId,
})
export const FOLLOW_UP_OUTPUT_SCHEMA = s.object({
  suggestions: s.array(s.string({ minLength: 1, maxLength: FOLLOW_UP_MAX_CHARS }), { maxItems: FOLLOW_UP_MAX_SUGGESTIONS }),
})

export type FollowUpInput = Infer<typeof FOLLOW_UP_INPUT_SCHEMA>
export type FollowUpResult = Infer<typeof FOLLOW_UP_OUTPUT_SCHEMA>
export type FollowUpConfig = { enabled?: boolean; model?: string }

export const FOLLOW_UP_CONFIG_SCHEMA = s.object({
  enabled: s.optional(s.boolean({
    default: false,
    'x-helmx': {
      title: { en: 'Enable follow-up suggestions', 'zh-CN': '启用追问建议' },
      description: {
        en: 'Allow follow-up suggestions using recent conversation text and brief excerpts from enabled memory sent to the selected model.',
        'zh-CN': '允许将会话近期正文与已启用记忆的少量摘录发送给所选模型，用于生成追问建议。',
      },
    },
  })),
  model: s.optional(s.string({
    format: 'model',
    'x-helmx': {
      title: { en: 'Follow-up model', 'zh-CN': '追问建议模型' },
      description: {
        en: 'Choose a fast model or tier that supports direct text completion. Suggestions require a selection.',
        'zh-CN': '请选择支持独立文本补全的轻量模型或档位。选择后才能生成追问建议。',
      },
    },
  })),
})
