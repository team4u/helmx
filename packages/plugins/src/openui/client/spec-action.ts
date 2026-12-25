import { evaluate } from '@openuidev/lang-core'
import { ACTION_KEY, ACTION_KEY_HINT, actionKey } from '../data-contract.js'
import { checkPublicInput } from '../secret.js'
import { parseNavigationTarget, type PluginClientActionPort, type usePluginContext } from '@helmx/plugin-client'
import type { EvalScope, SpecRenderContext } from './primitive-context.ts'
import { downloadExport, serializeExport } from './data-export.ts'
import { eventValues } from './events.ts'
import { measureData } from '../state-data.js'
import type { SequenceGate } from './card-runtime.ts'
import { checkAction, singleStep, type ActionCatalog, type ReadyProgram } from '../program.js'

export function createClientCatalog(getActionManifest: PluginClientActionPort['getActionManifest']): ActionCatalog {
  return {
    getActionManifest(id) {
      const manifest = getActionManifest(id)
      return manifest && actionKey(manifest) === id ? manifest : undefined
    },
    validTarget: target => !!parseNavigationTarget(target),
  }
}

const safeConversationId = (v: unknown): number | null => (typeof v === 'number' && Number.isSafeInteger(v) && v > 0 ? v : null)

/** Resolve `@Send` target (omitted / explicit `'current'` -> defaultConversationId; invalid -> null). */
export function parseSendTarget(target: unknown, defaultConversationId?: number): number | null {
  if (target === undefined) return safeConversationId(defaultConversationId)
  if (typeof target === 'number') return safeConversationId(target)
  if (typeof target !== 'string') return null
  const trimmed = target.trim()
  if (!trimmed) return null
  if (trimmed === 'current' || trimmed === 'conversation:current') return safeConversationId(defaultConversationId)
  if (trimmed.startsWith('conversation:')) {
    const parsed = parseNavigationTarget(trimmed)
    return parsed?.kind === 'conversation' && !parsed.entryId ? parsed.conversationId : null
  }
  return /^\d+$/.test(trimmed) ? safeConversationId(Number(trimmed)) : null
}

export async function executeAction(
  raw: unknown,
  scope: EvalScope,
  program: ReadyProgram,
  host: ReturnType<typeof usePluginContext>,
  getAction: PluginClientActionPort['getActionManifest'],
  conversationId: number | undefined,
  locale: SpecRenderContext['locale'],
  gate: SequenceGate,
  active: () => boolean,
): Promise<void> {
  const step = singleStep(raw)
  const secret = scope['$secret'] === true
  const manifest = checkAction(step, program.defaults, createClientCatalog(getAction), secret)
  const seq = gate.issue()
  if (step.type === 'set') {
    const value = evaluate(step.valueAST, program.view.evaluationContext)
    program.write(step.target.slice(1), eventValues(value, scope))
    gate.claim(step.target, seq)
    return
  }
  if (step.type === 'reset') {
    for (const name of step.targets) {
      program.write(name.slice(1), program.defaults[name])
      gate.claim(name, seq)
    }
    return
  }
  if (step.type !== 'custom_action') throw new Error('Invalid card action')
  const p = eventValues(step.params, scope) as Record<string, unknown>
  switch (step.name) {
    case 'Call':
    case 'Refresh': {
      const id = p['actionId']
      const match = typeof id === 'string' && ACTION_KEY.exec(id)
      if (!match || !match[1] || !match[2]) throw new Error(ACTION_KEY_HINT)
      const [, pluginId, actionId] = match
      const input = p['input'] === undefined ? {} : p['input']
      if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Action input must be an object')
      if (!secret) checkPublicInput(input, manifest)
      measureData(input)
      const key = p['resultKey']
      if (key !== undefined) gate.claim(`$${key}`, seq)
      const output = await host.callAction(actionId, input as Record<string, unknown>, {
        pluginId,
        conversationId,
        ...(step.name === 'Refresh' ? { intent: 'query' as const } : {}),
      })
      if (active() && key !== undefined && gate.claim(`$${key}`, seq)) program.write(key, output ?? null)
      return
    }
    case 'Send': {
      const target = parseSendTarget(p['target'], conversationId)
      if (target === null || typeof p['text'] !== 'string' || !p['text'].trim()) throw new Error('Invalid message or conversation target')
      await host.submitInput(p['text'], { conversationId: target, whenBusy: p['whenBusy'] as 'steer' | 'followUp' | 'reject' | undefined })
      return
    }
    case 'Open': {
      const target = p['target']
      const link = typeof target === 'string' && parseNavigationTarget(target)
      if (!link || typeof target !== 'string') throw new Error('Invalid Helmx target')
      if (link.kind === 'artifact') host.openArtifact(link.artifactId)
      else if (p['split']) host.openSplitScreen(target)
      else host.openScreen(target)
      return
    }
    case 'Export': {
      const output = serializeExport(p['data'], { ...p, locale } as Parameters<typeof serializeExport>[1])
      downloadExport(output)
      return
    }
    default:
      throw new Error('Unsupported card action')
  }
}
