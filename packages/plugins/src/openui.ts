import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { s, type Infer, type JsonSchema, type PluginDefinition } from '@helmx/protocol'
import { loadManagedSkillAsset, resolvePluginClientAssets } from './asset-paths.js'
import { registerCardPresentation } from './card-presentation.js'
import { validateOpenUi } from './openui/validate.js'
import { library } from './openui/library.js'

const id = 'builtin:openui'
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
  const assets = resolvePluginClientAssets(id, 'openui', 'openui_client_missing')
  const pkg = resolve(dirname(fileURLToPath(import.meta.url)), '..')
  return {
    id,
    version: '0.1.0',
    icon: 'layout',
    name: { en: 'Interactive Cards', 'zh-CN': '交互卡片' },
    description: {
      en: 'Render OpenUI Lang in ui blocks using Helmx controls, forms, charts and actions. Pin inputs to this conversation.',
      'zh-CN': '用 OpenUI Lang 在对话中组合原生控件、表单、图表与动作，可按会话固定卡片和参数。',
    },
    ...assets,
    ...(assets.prebuiltClientDir
      ? {}
      : { npmDependencies: { '@openuidev/lang-core': pkg, '@openuidev/lang-core/runtime': pkg, 'zod/v4': pkg } }),
    definePlugin(ctx) {
      registerCardPresentation(ctx, {
        languages: ['ui'], tool: 'present_ui',
        description: 'Check and present an interactive OpenUI Lang card. Load generative-ui first. No embedded actions run during validation.',
        validate: ({ code }) => validateOpenUi(code, ctx.host.listActions()),
      })
      ctx.ui.markdownCodeBlock({ id: 'interactive-cards', languages: ['ui'], client: { module: 'index.tsx', export: 'OpenUiCodeBlock' } })
      ctx.ui.workbenchPanel({
        id: 'pinned-cards',
        label: { en: 'Interactive Cards', 'zh-CN': '交互卡片' },
        icon: 'layout',
        order: 18,
        client: { module: 'index.tsx', export: 'OpenUiWorkbenchPanel' },
      })
      ctx.service({
        id: 'generative-ui-skill',
        async start() {
          const asset = loadManagedSkillAsset({
            pluginId: id,
            skillId: 'generative-ui',
            relativeDir: 'openui/skill',
            missingErrorCode: 'openui_skill_missing',
            references: ['examples.md'],
          })
          const spec = library.toSpec()
          const signatures = [spec.components, spec.actions, spec.functions].flatMap((group, index) =>
            Object.values(group ?? {}).map(item => `- \`${index ? '@' : ''}${item.signature}\` — ${item.description}`),
          )
          await ctx.host.skills.ensureSkill({
            ...asset,
            references: {
              ...asset.references,
              'components.md': [
                '# OpenUI signatures',
                'SingleAction means one @Set, @Reset, or registered @action. Use null to skip an optional slot.',
                ...signatures,
              ].join('\n'),
            },
          })
        },
        async stop() {},
      })
      ctx.action<Infer<typeof inputSchema>, Infer<typeof outputSchema>>({
        id: 'validate_spec',
        description: 'Check an OpenUI Lang program against the active Helmx component and action catalog without running actions.',
        visibility: 'public',
        exposeToPrompt: false,
        idempotent: true,
        readOnly: true,
        cli: {
          command: ['openui', 'validate'],
          positional: [{ field: 'code', required: true }],
          description: 'Validate an OpenUI Lang program',
        },
        inputSchema: inputSchema as JsonSchema,
        outputSchema: outputSchema as JsonSchema,
        handler({ code, checkActions }) {
          return validateOpenUi(code, ctx.host.listActions(), checkActions)
        },
      })
    },
  }
}
