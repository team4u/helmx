import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { s, type Infer, type PluginDefinition } from '@helmx/protocol'
import { loadManagedSkillAsset, resolvePluginClientAssets } from './asset-paths.js'
import { registerCardPresentation } from './card-presentation.js'
import { languages, presentationLanguages } from './visual/policy.js'
import { validatePresentation, validateVisual, visualReference } from './visual/validate.js'

const id = 'builtin:visual'
const inputSchema = s.object({
  language: s.enum(languages),
  code: s.string({ description: 'Card source without Markdown fences' }),
})
const names = s.array(s.string())
const outputSchema = s.object({
  ok: s.boolean(),
  issues: s.array(s.object({
    code: s.string(), message: s.string(), severity: s.enum(['error', 'warning']),
    line: s.optional(s.integer({ minimum: 1 })), column: s.optional(s.integer({ minimum: 1 })), suggestion: s.string(),
  })),
  stats: s.object({
    bytes: s.integer(), nodes: s.integer(), depth: s.integer(), coordinates: s.integer(), styles: s.integer(),
    references: s.integer(), expandedCost: s.integer(),
  }),
  limits: s.record(s.number()),
  capabilities: s.object({
    htmlElements: names, svgElements: names, commonAttributes: names, htmlAttributes: names, svgAttributes: names,
    presentation: names, cssProperties: names, cssFunctions: names, cssUnits: names,
    resourceAttributes: s.record(names), referenceSources: s.record(names), referenceTargets: s.record(names),
  }),
})

export function createVisualPlugin(): PluginDefinition {
  const assets = resolvePluginClientAssets(id, 'visual', 'visual_client_missing')
  const pkg = resolve(dirname(fileURLToPath(import.meta.url)), '..')
  return {
    id, version: '0.1.0', icon: 'layout-grid',
    name: { en: 'Visual Cards', 'zh-CN': '视觉卡片' },
    description: {
      en: 'Show static cards, SVG illustrations and interactive HTML demos in replies. Enlarge, export or pin them to the workbench.',
      'zh-CN': '在回答中隔离展示静态卡片、SVG 图解和交互式 HTML 演示，可放大、导出或固定到工作台。',
    },
    ...assets,
    ...(assets.prebuiltClientDir ? {} : { npmDependencies: { parse5: pkg, 'css-tree': pkg } }),
    definePlugin(ctx) {
      registerCardPresentation(ctx, {
        languages: presentationLanguages, tool: 'present_visual', validate: validatePresentation,
        description: 'Check and present a static HTML fragment (visual), static SVG (svg) or small complete offline HTML demo (html-preview, inline JS only on user Run). Load visual-cards first. For large or final deliverables link a .html Artifact, or a ZIP with index.html for linked pages.',
      })
      ctx.ui.markdownCodeBlock({ id: 'visual', languages: [...presentationLanguages], client: { module: 'index.tsx', export: 'VisualCodeBlock' } })
      ctx.ui.workbenchPanel({
        id: 'visual-cards', icon: 'layout-grid', label: { en: 'Visual Cards', 'zh-CN': '视觉卡片' }, order: 19,
        client: { module: 'index.tsx', export: 'VisualWorkbenchPanel' },
      })
      ctx.action<Infer<typeof inputSchema>, Infer<typeof outputSchema>>({
        id: 'validate', visibility: 'public', readOnly: true, idempotent: true, exposeToPrompt: false,
        description: 'Check a visual or svg card before rendering. Returns 1-based diagnostics, repair hints, limits and supported elements, styles and references.',
        cli: {
          command: ['visual', 'validate'], description: 'Validate a visual or svg card',
          positional: [{ field: 'code', required: true }],
        },
        inputSchema, outputSchema, handler: validateVisual,
      })
      ctx.service({
        id: 'visual-cards-skill',
        async start() {
          const asset = loadManagedSkillAsset({
            pluginId: id, skillId: 'visual-cards', relativeDir: 'visual/skill', missingErrorCode: 'visual_skill_missing',
          })
          await ctx.host.skills.ensureSkill({ ...asset, references: { ...asset.references, 'capabilities.md': visualReference() } })
        },
        async stop() {},
      })
    },
  }
}
