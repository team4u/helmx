import { functions, presentation, properties, units } from './css.js'
import type { LayoutWarning } from './layout.js'
import { inspectHtmlPreview } from './html-preview.js'
import { limits, VisualError, type PresentationSource } from './policy.js'
import { referenceRules, svgTags } from './references.js'
import { common, geometry, htmlAttrs, htmlTags, inspectCard, resourceAttrs, svgAttrs, type CardSource } from './sanitize.js'

export type VisualIssue = LayoutWarning | (Omit<LayoutWarning, 'code' | 'severity'> & { code: string; severity: 'error' })

function capabilities() {
  return {
    htmlElements: [...htmlTags], svgElements: [...svgTags],
    commonAttributes: ['id', 'style', ...common], htmlAttributes: [...htmlAttrs],
    svgAttributes: ['xmlns', ...geometry, ...svgAttrs],
    presentation: [...presentation], cssProperties: [...properties], cssFunctions: [...functions], cssUnits: [...units],
    resourceAttributes: Object.fromEntries([...resourceAttrs].map(([name, values]) => [name, [...values]])),
    referenceSources: Object.fromEntries([...referenceRules].map(([name, rule]) => [name, [...rule.sources]])),
    referenceTargets: Object.fromEntries([...referenceRules].map(([name, rule]) => [name, [...rule.targets]])),
  }
}

export function visualReference() {
  const { resourceAttributes, referenceSources, referenceTargets, ...lists } = capabilities()
  return [
    '# Visual card capabilities',
    'Pass unfenced visual or svg source to validate. Line and column numbers start at 1.',
    'Use literal grid positions from -64 to 64. Keep CSS math additive. Use solid colors or theme variables in markers. Context paint is unsupported.',
    '## Local SVG references',
    'Use url(#id) as a single presentation attribute or inline style value. Use href="#id" only on use.',
    'Keep IDs unique across the card. Targets must be in the same svg and contain no further references. Stylesheet URLs are blocked.',
    ...Object.entries(referenceTargets).map(([property, targets]) => `- \`${property}\` on ${referenceSources[property]!.join(', ')} → ${targets.join(', ')}`),
    '## SVG definition attributes',
    ...Object.entries(resourceAttributes).map(([tag, attrs]) => `- \`${tag}\` · ${attrs.join(', ')}`),
    ...Object.entries(lists).flatMap(([key, values]) => [`## ${key}`, values.join(', ')]),
    '## Limits',
    ...Object.entries(limits).map(([key, value]) => `- ${key} · ${value}`),
  ].join('\n')
}

function errorIssue({ code, message, line, column, hint }: VisualError): VisualIssue {
  return { code, message, severity: 'error', line, column, suggestion: hint }
}

export function validatePresentation({ language, code }: PresentationSource) {
  if (language !== 'html-preview') return validateVisual({ language, code })
  const card = inspectHtmlPreview(code)
  return card instanceof VisualError ? { ok: false, issues: [errorIssue(card)] } : { ok: true, issues: [] }
}

/** Share the rendering decision without returning executable markup or echoing the source. */
export function validateVisual(source: CardSource) {
  const { card, stats, layout } = inspectCard(source)
  const issues: VisualIssue[] = [...layout.warnings]
  if (card instanceof VisualError) issues.push(errorIssue(card))
  return { ok: !issues.some(issue => issue.severity === 'error'), issues, stats, limits: { ...limits }, capabilities: capabilities() }
}
