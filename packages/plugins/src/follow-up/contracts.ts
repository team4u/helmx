import { MODEL_THINKING_LEVELS, s, type Infer } from '@helmx/protocol/browser'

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
export type FollowUpConfig = Infer<typeof FOLLOW_UP_CONFIG_SCHEMA>

export const FOLLOW_UP_CONFIG_SCHEMA = s.object({
  enabled: s.optional(s.boolean({
    default: false,
    'x-helmx': {
      title: { en: 'Enable reply predictions', 'zh-CN': '启用回复预测' },
      description: {
        en: 'Prediction requests may incur model charges. The selected model receives recent conversation text and brief excerpts from enabled memory.',
        'zh-CN': '预测可能产生额外的模型费用。所选模型会收到会话近期正文和已启用记忆的少量摘录。',
      },
    },
  })),
  model: s.optional(s.string({
    format: 'model',
    'x-helmx': {
      title: { en: 'Prediction model', 'zh-CN': '预测模型' },
      thinkingLevelField: 'thinkingLevel',
      description: {
        en: 'Choose a model or tier for reply predictions.',
        'zh-CN': '选择用于预测回复的模型或档位。',
      },
    },
  })),
  thinkingLevel: s.optional(s.enum(MODEL_THINKING_LEVELS, {
    'x-helmx': { title: { en: 'Thinking level', 'zh-CN': '思考等级' } },
  })),
})
