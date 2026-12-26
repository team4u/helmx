import { parseNonEmptyLocalizedText } from '@helmx/protocol/browser'
import type { QualifiedToolView, ToolTrace } from './timeline-model.js'

export function toolRowView(tool: ToolTrace): QualifiedToolView | undefined {
  const view = tool.toolView
  if (view?.spec.detailClient && !view.spec.client && !view.spec.replaceRow) return undefined
  return view
}

export function toolPublicText(tool: ToolTrace, field: 'summaryField' | 'decisionField') {
  const key = tool.toolView?.spec[field]
  const meta = tool.presentationMeta
  if (!key || !meta || !Object.hasOwn(meta, key)) return undefined
  if (field === 'decisionField' && (tool.status !== 'done' || tool.isError)) return undefined
  return parseNonEmptyLocalizedText(meta[key])
}

/** Unsettled answer cards remain inspectable in the process with their own row client. */
export function toolPlacement(tool: ToolTrace) {
  if (tool.toolName === 'ask_user' || toolPublicText(tool, 'decisionField')) return 'decision'
  const view = toolRowView(tool)
  if (!view || view.spec.foldable) return 'step'
  const placement = view.spec.placement
  if (!placement || placement === 'process') return 'record'
  return tool.status === 'done' && !tool.isError ? placement : 'process'
}

export type ToolPlacement = ReturnType<typeof toolPlacement>
