/**
 * Global prompt template commands: `helmx templates list|save|delete`.
 * Driven declaratively by `@helmx/protocol` `TEMPLATE_CORE_OPERATIONS`.
 */
import { TEMPLATE_CORE_OPERATIONS, type PromptTemplate } from '@helmx/protocol'
import { formatTableHuman } from '../output.js'
import { commandsFromOperations } from './from-operations.js'
import type { CommandSpec } from './shared.js'

export function templatesCommands(): CommandSpec[] {
  return commandsFromOperations(TEMPLATE_CORE_OPERATIONS, {
    formatHuman: {
      'templates.list': formatTableHuman<PromptTemplate>([
        { label: 'id', value: (item) => item.id },
        { label: 'label', value: (item) => item.label },
        { label: 'autoSend', value: (item) => (item.autoSend === true ? 'yes' : '') },
        { label: 'model', value: (item) => item.model ?? '' },
        { label: 'thinking', value: (item) => item.thinkingLevel ?? '' },
        {
          label: 'scope',
          value: (item) =>
            item.model !== undefined || item.thinkingLevel !== undefined
              ? (item.modelScope ?? 'nextTurn')
              : '',
        },
      ]),
    },
  })
}
