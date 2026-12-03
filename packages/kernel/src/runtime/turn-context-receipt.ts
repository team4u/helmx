/**
 * Content-free turn context receipt builder (`conversation.turn_context`).
 *
 * Extracts structural sizes, SHA-256 digests, and estimated token buckets directly from the
 * converged model request messages right before dispatch to the provider. Never exposes raw
 * prompt prose, tool schemas, or unredacted secrets.
 */
import { createHash } from 'node:crypto'
import { getCurrentSystemMessage, type Message } from '@earendil-works/pi-ai'
import { getCurrentTools } from '@earendil-works/pi-ai/utils/transcript'
import type { ConversationTurnContextEvent, ConversationTurnContextSection } from '@helmx/protocol'
import { estimateMessageChars, estimateTokens, textAndImageContentChars } from './context-usage.js'
import { systemSectionsOf } from './hook-projection.js'

function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

function isWarnSectionId(id: string): boolean {
  return id.endsWith('.assets-missing') || id.endsWith('-unavailable')
}

export interface BuildTurnContextEventParams {
  readonly conversationId: number
  readonly taskId: number
  readonly attempt: number
  readonly model: string
  readonly at: number
  readonly finalMessages: readonly Message[]
  readonly redact: (text: string) => string
}

/**
 * Build a validated, redacted, content-free `ConversationTurnContextEvent` from the
 * converged model request messages produced at the end of `HookBridge.transformBeforeTurn`.
 */
export function buildTurnContextEvent(params: BuildTurnContextEventParams): ConversationTurnContextEvent {
  const { redact, finalMessages } = params
  const currentSystem = getCurrentSystemMessage(finalMessages as Message[])
  const baseSystemChars = currentSystem === undefined ? 0 : textAndImageContentChars(currentSystem.content)
  const baseSystemCanonical =
    currentSystem === undefined
      ? ''
      : typeof currentSystem.content === 'string'
        ? redact(currentSystem.content)
        : redact(JSON.stringify(currentSystem.content))
  const baseSystemSha256 = sha256Hex(baseSystemCanonical)

  const rawSections = systemSectionsOf(finalMessages as unknown as ReadonlyArray<{ role?: string; sections?: unknown }>)
  let sectionsChars = 0
  const sections: ConversationTurnContextSection[] = rawSections.map((section) => {
    const safeId = redact(section.id) || 'unknown'
    const safeText = redact(section.text)
    const chars = section.text.length
    sectionsChars += chars
    return {
      id: safeId,
      chars,
      sha256: sha256Hex(safeText),
      ...(isWarnSectionId(section.id) ? { tone: 'warn' as const } : {}),
    }
  })
  const sectionsSha256 = sha256Hex(JSON.stringify(sections.map((section) => [section.id, section.sha256])))

  // Only hash & measure SDK tool declarations actually delivered to the model (name, description, parameters),
  // intentionally excluding Helmx internal schemas like `structuredOutputSchema` / `presentationMetaSchema`.
  const deliveredTools = getCurrentTools(finalMessages as Message[]).map((tool) => ({
    name: tool.name,
    description: tool.description,
    parameters: tool.parameters,
  }))
  const serializedTools = deliveredTools.length === 0 ? '' : JSON.stringify(deliveredTools)
  const toolsChars = serializedTools.length
  const toolsSha256 = sha256Hex(redact(serializedTools))
  const toolCount = deliveredTools.length
  const toolNames = deliveredTools.map((tool) => redact(tool.name) || 'unknown')

  const prefixSha256 = sha256Hex(JSON.stringify([baseSystemSha256, sectionsSha256, toolsSha256]))

  let historyMessageCount = 0
  let historyChars = 0
  let historyEstimatedTokens = 0
  for (const message of finalMessages) {
    if (message.role === 'system') continue
    historyMessageCount += 1
    historyChars += estimateMessageChars(message)
    historyEstimatedTokens += estimateTokens(message)
  }

  const totalEstimatedTokens = Math.ceil((baseSystemChars + sectionsChars + toolsChars) / 4) + historyEstimatedTokens
  const model = redact(params.model).trim() || 'unknown'
  const at = Number.isFinite(params.at) && params.at >= 0 ? params.at : Date.now()

  return {
    type: 'conversation.turn_context',
    conversationId: params.conversationId,
    taskId: params.taskId,
    attempt: params.attempt,
    model,
    at,
    baseSystemChars,
    baseSystemSha256,
    sections,
    sectionsChars,
    sectionsSha256,
    toolCount,
    toolNames,
    toolsChars,
    toolsSha256,
    prefixSha256,
    historyMessageCount,
    historyChars,
    historyEstimatedTokens,
    totalEstimatedTokens,
  }
}
