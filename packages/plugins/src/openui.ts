import { s, type PluginDefinition } from '@helmx/protocol'
import { cardPlugin } from './card-presentation.js'
import { validateOpenUi } from './openui/validate.js'
import { library } from './openui/library.js'

const inputSchema = s.object({
  code: s.string({ minLength: 1, maxLength: 512 * 1024, description: 'OpenUI Lang program without Markdown fences' }),
  checkActions: s.optional(s.boolean({ description: 'Require referenced actions to exist in the live catalog (default true). Known actions still enforce visibility, refresh and input constraints.' })),
})
const outputSchema = s.object({
  ok: s.boolean(),
  issues: s.array(s.object({
    path: s.string(), code: s.string(), message: s.string(), severity: s.enum(['error', 'warning'] as const),
    line: s.integer({ minimum: 1 }), column: s.integer({ minimum: 1 }), suggestion: s.string(),
  })),
  stats: s.object({ nodes: s.integer(), depth: s.integer(), components: s.array(s.string()) }),
  limits: s.record(s.number()),
  components: s.array(s.string()),
  actionTypes: s.array(s.string()),
})

export function createOpenUiPlugin(): PluginDefinition {
  return cardPlugin({
    name: { en: 'Interactive Cards', 'zh-CN': '交互卡片' },
    description: {
      en: 'Render OpenUI Lang in ui blocks using Helmx controls, forms, charts and actions. Pin inputs to this conversation.',
      'zh-CN': '用 OpenUI Lang 在对话中组合原生控件、表单、图表与动作，可按会话固定卡片和参数。',
    },
    dir: 'openui', icon: 'layout', languages: ['ui'], dependencies: ['@openuidev/lang-core', 'zod/v4'],
    block: { id: 'interactive-cards', component: 'OpenUiCodeBlock' },
    panel: { id: 'pinned-cards', component: 'OpenUiWorkbenchPanel', order: 18 },
    presentation: {
      tool: 'present_ui', validate: (input, ctx) => validateOpenUi(input.code, ctx.host.listActions(), true),
      description: 'Check and present an interactive OpenUI Lang card. Load generative-ui first. No embedded actions run during validation.',
    },
    validator: {
      id: 'validate_spec', inputSchema, outputSchema, cli: 'Validate an OpenUI Lang program',
      description: 'Check an OpenUI Lang program against the active Helmx component and action catalog without running actions.',
    },
    validate: (input, ctx) => validateOpenUi(input.code, ctx.host.listActions(), input.checkActions ?? true),
    skill: {
      id: 'generative-ui', files: ['examples.md'],
      references() {
        const spec = library.toSpec()
        const signatures = [spec.components, spec.actions, spec.functions].flatMap((group, index) =>
          Object.values(group ?? {}).map(item => `- \`${index ? '@' : ''}${item.signature}\` — ${item.description}`),
        )
        return { 'components.md': [
          '# OpenUI signatures',
          'SingleAction means one @Set, @Reset, or registered @action. Use null to skip an optional slot.',
          ...signatures,
        ].join('\n') }
      },
    },
  })
}
