import { s, type PluginDefinition } from '@helmx/protocol'
import { cardPlugin } from './card-presentation.js'
import { languages, presentationLanguages } from './visual/policy.js'
import { validatePresentation, validateVisual, visualReference } from './visual/validate.js'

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
      en: 'Show static cards, SVG illustrations and interactive HTML demos in replies. Enlarge, export or pin them to the workbench.',
      'zh-CN': '在回答中隔离展示静态卡片、SVG 图解和交互式 HTML 演示，可放大、导出或固定到工作台。',
    },
    dir: 'visual', icon: 'layout-grid', languages: presentationLanguages, dependencies: ['parse5', 'css-tree'],
    block: { id: 'visual', component: 'VisualCodeBlock' },
    panel: { id: 'visual-cards', component: 'VisualWorkbenchPanel', order: 19 },
    presentation: {
      tool: 'present_visual', validate: validatePresentation,
      description: 'Check and present a static HTML fragment (visual), static SVG (svg) or small complete offline HTML demo (html-preview, inline JS only on user Run). Load visual-cards first. For a .html Artifact or ZIP with index.html, put [Design](artifact:<id> "html-preview") in its own reply paragraph. Group alternatives in that paragraph.',
    },
    validator: {
      id: 'validate', inputSchema, outputSchema, cli: 'Validate a visual or svg card',
      description: 'Check a visual or svg card before rendering. Returns 1-based diagnostics, repair hints, limits and supported elements, styles and references.',
    },
    validate: validateVisual,
    skill: { id: 'visual-cards', references: () => ({ 'capabilities.md': visualReference() }) },
  })
}
