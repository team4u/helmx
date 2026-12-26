import { s, type PluginDefinition } from '@helmx/protocol'
import { cardPlugin } from './card-presentation.js'
import { languages } from './visual/policy.js'
import { validateVisual, visualReference } from './visual/validate.js'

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
  return cardPlugin({
    name: { en: 'Visual Cards', 'zh-CN': '视觉卡片' },
    description: {
      en: 'Show isolated HTML and SVG illustrations in replies. Enlarge, export or pin them to the workbench.',
      'zh-CN': '在回答中隔离展示图文卡片、界面示意与 SVG 图解，可放大、导出或固定到工作台。',
    },
    dir: 'visual', icon: 'layout-grid', languages, dependencies: ['parse5', 'css-tree'],
    block: { id: 'visual', component: 'VisualCodeBlock' },
    panel: { id: 'visual-cards', component: 'VisualWorkbenchPanel', order: 19 },
    presentation: {
      tool: 'present_visual',
      description: 'Check and present a static HTML fragment (visual) or standalone SVG illustration (svg). Load visual-cards first.',
    },
    validator: {
      id: 'validate', inputSchema, outputSchema, cli: 'Validate a visual or svg card',
      description: 'Check a visual or svg card before rendering. Returns 1-based diagnostics, repair hints, limits and supported elements, styles and references.',
    },
    validate: validateVisual,
    skill: { id: 'visual-cards', references: () => ({ 'capabilities.md': visualReference() }) },
  })
}
