/**
 * Global prompt template commands: `helmx templates list|save|delete`.
 * Driven declaratively by `@helmx/protocol` `TEMPLATE_CORE_OPERATIONS`.
 */
import { type PromptTemplate } from '@helmx/protocol'
import { formatTableHuman } from '../output.js'
import type { OperationCommands } from './from-operations.js'

export const templates = {
  'templates.list': {
    formatHuman: formatTableHuman<PromptTemplate>([
      'id',
      'label',
      ['autoSend', (item) => (item.autoSend === true ? 'yes' : '')],
      ['model', item => item.model ?? ''],
      ['thinking', (item) => item.thinkingLevel ?? ''],
      ['scope', item => item.model !== undefined || item.thinkingLevel !== undefined ? item.modelScope ?? 'nextTurn' : ''],
    ]),
  },
} satisfies OperationCommands
