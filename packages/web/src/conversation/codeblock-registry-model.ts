/** markdown.codeBlock priority matcher (pure, zero React/DOM deps). */
import type { MarkdownCodeBlockSpec, PluginUiContribution } from '@helmx/protocol/browser'
import type { QualifiedUiSpec } from '../lib/types.js'
import { sortByPriorityDescStable } from './timeline-plugins.js'

export function matchMarkdownCodeBlock(
  contributions: PluginUiContribution[],
  language: string,
): QualifiedUiSpec<MarkdownCodeBlockSpec> | null {
  const normalized = language.trim().toLowerCase()
  if (normalized === '') return null
  const matched: QualifiedUiSpec<MarkdownCodeBlockSpec>[] = []
  for (const item of contributions) {
    if (item.surface !== 'markdown.codeBlock') continue
    const spec = item.spec as Partial<MarkdownCodeBlockSpec> | undefined
    if (spec && typeof spec === 'object' && Array.isArray(spec.languages) && spec.languages.includes(normalized)) {
      matched.push({ pluginId: item.pluginId, spec: spec as MarkdownCodeBlockSpec })
    }
  }
  return matched.length === 0 ? null : (sortByPriorityDescStable(matched)[0] ?? null)
}
