import { isPlainObject, MODEL_THINKING_LEVELS, parseNonEmptyLocalizedText, type LocalizedText, type ModelThinkingLevel } from '@helmx/protocol/browser'
import { isSensitiveToolInputKey, redactDisplayText } from './credential-patterns.js'
import { actionToolInput } from './timeline-plugins.js'
import type { ToolTrace } from './timeline-model.js'

export function toolRowView(tool: ToolTrace) {
  return tool.toolView?.spec.client ? tool.toolView : undefined
}

function own(source: unknown, key: string | undefined): unknown {
  if (!key || isSensitiveToolInputKey(key) || !isPlainObject(source) || !Object.hasOwn(source, key)) return
  return source[key]
}

function outcome(tool: ToolTrace) {
  if (tool.status !== 'done' || tool.isError) return
  for (const row of tool.toolView?.spec.line ?? []) {
    if (!row.outcome) continue
    const value = parseNonEmptyLocalizedText(own(tool.presentationMeta, row.outcome))
    if (value) return value
  }
}

/** Only fields explicitly published by the contribution may reach a row or background preview. */
export function toolLineFields(tool: ToolTrace) {
  const spec = tool.toolView?.spec
  const input = actionToolInput(tool)
  let summary: LocalizedText | undefined
  let badge: { model: string; thinkingLevel?: ModelThinkingLevel } | undefined
  for (const row of spec?.line ?? []) {
    const source = row.source === 'meta' ? tool.presentationMeta : input
    if (!summary && row.summary) {
      const value = own(source, row.summary)
      summary = typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? `#${value}` : parseNonEmptyLocalizedText(value)
    }
    if (!badge && row.model) {
      const value = own(source, row.model)
      if (typeof value !== 'string' || !value.trim()) continue
      const { text, status } = redactDisplayText(value)
      if (status !== 'clean' || /[\r\n]/.test(text)) continue
      // Do not combine a resolved model with another source's requested effort.
      const level = own(source, row.thinkingLevel)
      badge = { model: text.trim().slice(0, 512), thinkingLevel: MODEL_THINKING_LEVELS.find(item => item === level) }
    }
  }
  return { summary, badge, outcome: outcome(tool) }
}

export const isToolFailed = (tool: ToolTrace): boolean => tool.isError || tool.status === 'error'

/** Unsettled answer cards remain inspectable in the process with their own row client. */
export function toolPlacement(tool: ToolTrace) {
  if (tool.toolName === 'ask_user' || outcome(tool)) return 'decision'
  const placement = tool.toolView?.spec.placement
  if (placement === 'log') return isToolFailed(tool) ? 'step' : 'log'
  if (!placement || placement === 'step') return 'step'
  if (placement === 'record') return placement
  return tool.status === 'done' && !tool.isError ? placement : 'process'
}

export type ToolPlacement = ReturnType<typeof toolPlacement>

export function isStepPlacement(placement: ToolPlacement): placement is 'step' | 'log' {
  return placement === 'step' || placement === 'log'
}

export function isAnswerPlacement(placement: ToolPlacement) {
  return placement === 'answer' || placement === 'after-answer'
}

export function replacesToolRow(placement: ToolPlacement, tool: ToolTrace) {
  return isAnswerPlacement(placement) || placement === 'process' || tool.toolView?.spec.replaceRow === true
}
