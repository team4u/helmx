/** Pure LCP delta codec and structural comparator for `ConversationLive` (browser-safe). */
import type {
  ConversationLive,
  ConversationLiveGeneration,
  ConversationLiveMessage,
  ConversationLiveModelIdentity,
} from './conversation.js'

export type TextPrefixPatch = readonly [prefix: number, append: string]

export type LiveContentBlockPatch =
  | { readonly op: 'same' }
  | { readonly op: 'text'; readonly patch: TextPrefixPatch }
  | { readonly op: 'thinking'; readonly patch: TextPrefixPatch }
  | { readonly op: 'replace'; readonly block: ConversationLiveMessage['content'][number] }

export type LiveGenerationDelta =
  | null
  | { readonly mode: 'replace'; readonly value: ConversationLiveGeneration }
  | {
      readonly mode: 'patch'
      readonly taskId: number
      readonly attempt: number
      readonly blocks?: ReadonlyArray<LiveContentBlockPatch> | null
      readonly usage?: { output: number } | null
    }

export interface ConversationLiveDelta {
  conversationId: number
  baseRev: number
  rev: number
  updatedAt: number
  text?: TextPrefixPatch
  thinking?: TextPrefixPatch | null
  tools?: ConversationLive['tools']
  queuedInputs?: ConversationLive['queuedInputs'] | null
  generation?: LiveGenerationDelta
}

function sameJsonLike(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return false
  if (Array.isArray(a) || Array.isArray(b)) {
    return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((v, i) => sameJsonLike(v, b[i]))
  }
  const recA = a as Record<string, unknown>
  const recB = b as Record<string, unknown>
  let countA = 0
  for (const k of Object.keys(recA)) {
    const va = recA[k]
    if (va === undefined) continue
    countA += 1
    if (!Object.hasOwn(recB, k) || recB[k] === undefined || !sameJsonLike(va, recB[k])) return false
  }
  return countA === Object.keys(recB).filter((k) => recB[k] !== undefined).length
}

export function sameQueuedInputs(a: ConversationLive['queuedInputs'], b: ConversationLive['queuedInputs']): boolean {
  const listA = a ?? []
  const listB = b ?? []
  return (listA.length === 0 && listB.length === 0) || sameJsonLike(listA, listB)
}

const sameGenerationModel = (a: ConversationLiveModelIdentity | undefined, b: ConversationLiveModelIdentity | undefined): boolean =>
  a === b || (a !== undefined && b !== undefined && a.provider === b.provider && a.model === b.model && a.thinkingLevel === b.thinkingLevel)

function sameGeneration(a: ConversationLiveGeneration | undefined, b: ConversationLiveGeneration | undefined): boolean {
  if (a === b) return true
  if (!a || !b || a.taskId !== b.taskId || a.attempt !== b.attempt || !sameGenerationModel(a.model, b.model)) return false
  const [msgA, msgB] = [a.message, b.message]
  if (msgA === msgB) return true
  if (!msgA || !msgB || msgA.usage?.output !== msgB.usage?.output || msgA.content.length !== msgB.content.length) return false
  return msgA.content.every((ba, i) => {
    const bb = msgB.content[i]!
    if (ba === bb) return true
    if (ba.type !== bb.type) return false
    if (ba.type === 'text' && bb.type === 'text') return ba.text === bb.text
    if (ba.type === 'thinking' && bb.type === 'thinking') return ba.thinking === bb.thinking
    return ba.type === 'toolCall' && bb.type === 'toolCall' && ba.name === bb.name && sameJsonLike(ba.arguments, bb.arguments)
  })
}

/** Structural content equality for two `ConversationLive` snapshots (ignores `updatedAt` and `rev`). */
export function sameConversationLiveContent(a: ConversationLive, b: ConversationLive): boolean {
  return (
    a === b ||
    (a.conversationId === b.conversationId &&
      a.text === b.text &&
      (a.thinking ?? '') === (b.thinking ?? '') &&
      sameGeneration(a.generation, b.generation) &&
      sameJsonLike(a.tools, b.tools) &&
      sameQueuedInputs(a.queuedInputs, b.queuedInputs))
  )
}

/** Compute an LCP prefix patch transforming `prev` into `next`. */
export function diffTextPrefix(prev: string, next: string): TextPrefixPatch {
  if (prev.length === 0) return [0, next]
  if (next.length >= prev.length && next.startsWith(prev)) return [prev.length, next.slice(prev.length)]
  const limit = Math.min(prev.length, next.length)
  let prefix = 0
  while (prefix < limit && prev.charCodeAt(prefix) === next.charCodeAt(prefix)) prefix += 1
  return [prefix, next.slice(prefix)]
}

/** Validate and apply an LCP prefix patch onto `prev`. */
export function applyTextPrefix(prev: string, patch: unknown, field: string): string {
  if (!Array.isArray(patch) || patch.length !== 2) throw new Error(`Invalid conversation.live.delta ${field} patch format`)
  const [prefix, append] = patch as [unknown, unknown]
  if (typeof prefix !== 'number' || !Number.isInteger(prefix) || prefix < 0 || prefix > prev.length || typeof append !== 'string') {
    throw new Error(`Invalid conversation.live.delta ${field} patch bounds`)
  }
  return prefix === prev.length ? (append === '' ? prev : prev + append) : prev.slice(0, prefix) + append
}

function diffGeneration(
  prev: ConversationLiveGeneration | undefined,
  next: ConversationLiveGeneration | undefined,
): LiveGenerationDelta | undefined {
  if (next === undefined) return prev === undefined ? undefined : null
  if (!prev || prev.taskId !== next.taskId || prev.attempt !== next.attempt || !sameGenerationModel(prev.model, next.model)) {
    return { mode: 'replace', value: next }
  }
  const [prevMsg, nextMsg] = [prev.message, next.message]
  if (!nextMsg) return !prevMsg ? undefined : { mode: 'patch', taskId: next.taskId, attempt: next.attempt, blocks: null }
  const prevBlocks = prevMsg?.content ?? []
  const nextBlocks = nextMsg.content
  let blocksChanged = !prevMsg || prevBlocks.length !== nextBlocks.length
  const patches: LiveContentBlockPatch[] = nextBlocks.map((nb, i) => {
    const pb = prevBlocks[i]
    if (pb && pb.type === nb.type) {
      if (nb.type === 'text' && pb.type === 'text') {
        if (pb.text === nb.text) return { op: 'same' }
        blocksChanged = true
        return { op: 'text', patch: diffTextPrefix(pb.text, nb.text) }
      }
      if (nb.type === 'thinking' && pb.type === 'thinking') {
        if (pb.thinking === nb.thinking) return { op: 'same' }
        blocksChanged = true
        return { op: 'thinking', patch: diffTextPrefix(pb.thinking, nb.thinking) }
      }
      if (nb.type === 'toolCall' && pb.type === 'toolCall' && pb.name === nb.name && sameJsonLike(pb.arguments, nb.arguments)) {
        return { op: 'same' }
      }
    }
    blocksChanged = true
    return { op: 'replace', block: nb }
  })
  const usageChanged = prevMsg?.usage?.output !== nextMsg.usage?.output
  if (!blocksChanged && !usageChanged) return undefined
  return {
    mode: 'patch',
    taskId: next.taskId,
    attempt: next.attempt,
    ...(blocksChanged ? { blocks: patches } : {}),
    ...(usageChanged ? { usage: nextMsg.usage ?? null } : {}),
  }
}

/** Build a compact LCP delta transforming `prev` (`baseRev`) into `next` (`rev`). */
export function diffConversationLive(prev: ConversationLive, next: ConversationLive, baseRev: number, rev: number): ConversationLiveDelta {
  const delta: ConversationLiveDelta = { conversationId: next.conversationId, baseRev, rev, updatedAt: next.updatedAt }
  if (next.text !== prev.text) delta.text = diffTextPrefix(prev.text, next.text)
  if (next.thinking === undefined) {
    if (prev.thinking !== undefined) delta.thinking = null
  } else if (next.thinking !== prev.thinking) {
    delta.thinking = diffTextPrefix(prev.thinking ?? '', next.thinking)
  }
  if (!sameJsonLike(prev.tools, next.tools)) delta.tools = next.tools
  if (next.queuedInputs === undefined) {
    if (prev.queuedInputs !== undefined) delta.queuedInputs = null
  } else if (!sameJsonLike(prev.queuedInputs, next.queuedInputs)) {
    delta.queuedInputs = next.queuedInputs
  }
  const genDelta = diffGeneration(prev.generation, next.generation)
  if (genDelta !== undefined) delta.generation = genDelta
  return delta
}

const isPosInt = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 1
const isObj = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v)

function isValidContentBlock(block: unknown): block is ConversationLiveMessage['content'][number] {
  if (!isObj(block)) return false
  if (block['type'] === 'text') return typeof block['text'] === 'string'
  if (block['type'] === 'thinking') return typeof block['thinking'] === 'string'
  return block['type'] === 'toolCall' && typeof block['name'] === 'string'
}

function isValidGenerationModel(model: unknown): model is ConversationLiveModelIdentity {
  if (!isObj(model)) return false
  return (
    typeof model['provider'] === 'string' && model['provider'].length > 0 &&
    typeof model['model'] === 'string' && model['model'].length > 0 &&
    (model['thinkingLevel'] === undefined || (typeof model['thinkingLevel'] === 'string' && model['thinkingLevel'].length > 0))
  )
}

function applyGenerationDelta(prev: ConversationLiveGeneration | undefined, genDelta: LiveGenerationDelta): ConversationLiveGeneration | undefined {
  if (genDelta === null) return undefined
  if (!isObj(genDelta)) throw new Error('Invalid conversation.live.delta generation format')
  if (genDelta.mode === 'replace') {
    const val = genDelta.value
    if (!val || typeof val !== 'object' || !isPosInt(val.taskId) || !isPosInt(val.attempt) || (val.model !== undefined && !isValidGenerationModel(val.model))) {
      throw new Error('Invalid conversation.live.delta generation replace value')
    }
    return val
  }
  if (genDelta.mode !== 'patch') throw new Error('Invalid conversation.live.delta generation mode')
  if (!prev || !isPosInt(genDelta.taskId) || !isPosInt(genDelta.attempt) || prev.taskId !== genDelta.taskId || prev.attempt !== genDelta.attempt) {
    throw new Error('Invalid conversation.live.delta generation patch baseline')
  }
  if (genDelta.blocks === null) {
    return { taskId: genDelta.taskId, attempt: genDelta.attempt, ...(prev.model !== undefined ? { model: prev.model } : {}) }
  }
  const prevBlocks = prev.message?.content ?? []
  let content: ConversationLiveMessage['content']
  if (genDelta.blocks === undefined) {
    if (!prev.message) throw new Error('Invalid conversation.live.delta generation patch missing message baseline')
    content = prevBlocks
  } else {
    if (!Array.isArray(genDelta.blocks)) throw new Error('Invalid conversation.live.delta generation blocks format')
    content = genDelta.blocks.map((patch, i): ConversationLiveMessage['content'][number] => {
      if (!patch || typeof patch !== 'object') throw new Error(`Invalid conversation.live.delta block[${i}]`)
      const existing = prevBlocks[i]
      if (patch.op === 'same') {
        if (!existing) throw new Error(`Invalid conversation.live.delta block[${i}] same reference out of range`)
        return existing
      }
      if (patch.op === 'text') {
        if (!existing || existing.type !== 'text') throw new Error(`Invalid conversation.live.delta block[${i}] text baseline mismatch`)
        return { type: 'text', text: applyTextPrefix(existing.text, patch.patch, `generation.blocks[${i}].text`) }
      }
      if (patch.op === 'thinking') {
        if (!existing || existing.type !== 'thinking') throw new Error(`Invalid conversation.live.delta block[${i}] thinking baseline mismatch`)
        return { type: 'thinking', thinking: applyTextPrefix(existing.thinking, patch.patch, `generation.blocks[${i}].thinking`) }
      }
      if (patch.op === 'replace') {
        if (!isValidContentBlock(patch.block)) throw new Error(`Invalid conversation.live.delta block[${i}] replace payload`)
        return patch.block
      }
      throw new Error(`Invalid conversation.live.delta block[${i}] op`)
    })
  }
  let usage: { output: number } | undefined
  if (genDelta.usage === undefined) usage = prev.message?.usage
  else if (genDelta.usage !== null) {
    if (typeof genDelta.usage !== 'object' || typeof genDelta.usage.output !== 'number' || !Number.isFinite(genDelta.usage.output) || genDelta.usage.output <= 0) {
      throw new Error('Invalid conversation.live.delta generation usage')
    }
    usage = { output: genDelta.usage.output }
  }
  return {
    taskId: genDelta.taskId,
    attempt: genDelta.attempt,
    ...(prev.model !== undefined ? { model: prev.model } : {}),
    message: { content, ...(usage !== undefined ? { usage } : {}) },
  }
}

/** Validate and apply a `ConversationLiveDelta` onto `prev` (throws on malformed payload or `baseRev` mismatch). */
export function applyConversationLiveDelta(prev: ConversationLive | undefined, delta: unknown): ConversationLive {
  if (!isObj(delta)) throw new Error('Invalid transient conversation.live.delta frame format')
  const d = delta as unknown as ConversationLiveDelta
  if (!isPosInt(d.conversationId) || !isPosInt(d.baseRev) || !isPosInt(d.rev) || d.rev <= d.baseRev || typeof d.updatedAt !== 'number' || !Number.isFinite(d.updatedAt)) {
    throw new Error('Invalid transient conversation.live.delta metadata')
  }
  if (!prev || prev.conversationId !== d.conversationId || prev.rev !== d.baseRev) {
    throw new Error('Transient conversation.live.delta revision mismatch; re-syncing')
  }
  const text = d.text !== undefined ? applyTextPrefix(prev.text, d.text, 'text') : prev.text
  const thinking = d.thinking === null ? undefined : d.thinking !== undefined ? applyTextPrefix(prev.thinking ?? '', d.thinking, 'thinking') : prev.thinking
  let tools = prev.tools
  if (d.tools !== undefined) {
    if (!Array.isArray(d.tools)) throw new Error('Invalid conversation.live.delta tools format')
    tools = d.tools
  }
  let queuedInputs = prev.queuedInputs
  if (d.queuedInputs === null) queuedInputs = undefined
  else if (d.queuedInputs !== undefined) {
    if (!Array.isArray(d.queuedInputs)) throw new Error('Invalid conversation.live.delta queuedInputs format')
    queuedInputs = d.queuedInputs
  }
  const generation = d.generation !== undefined ? applyGenerationDelta(prev.generation, d.generation) : prev.generation
  return {
    conversationId: d.conversationId,
    text,
    ...(thinking !== undefined ? { thinking } : {}),
    tools,
    ...(generation !== undefined ? { generation } : {}),
    ...(queuedInputs !== undefined ? { queuedInputs } : {}),
    updatedAt: d.updatedAt,
    rev: d.rev,
  }
}
