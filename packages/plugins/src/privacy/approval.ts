import { randomUUID } from 'node:crypto'
import { HelmxError, type ContentUse, type HelmxPluginContext } from '@helmx/protocol'

/** The decision applies to this command or destination, on this node, for this exact set of values. */
export async function confirmUse(ctx: HelmxPluginContext, use: ContentUse, references: readonly string[]): Promise<boolean> {
  const { conversationId, signal, target, nodeId } = use
  const id = randomUUID()
  const destination = target.kind === 'file' ? target.path : `${target.cwd}\n${target.command}`
  const description = `${nodeId} · ${destination}\n${references.join(' ')}`
  if (description.includes('```') || description.length > 8000 || ctx.host.redact(description) !== description) {
    throw new HelmxError('privacy_target_unavailable', 'Cannot show the complete protected operation for approval.', 403)
  }
  const cancel = () => { void ctx.host.cancelAsk(id, 'cancelled').catch(() => {}) }
  signal?.throwIfAborted()
  const unsubscribe = ctx.host.onEvent('ask.upsert', event => {
    if (signal?.aborted && event.ask.id === id) cancel()
  })
  signal?.addEventListener('abort', cancel, { once: true })
  try {
    const result = await ctx.host.createAsk({
      id, conversationId, ownerPluginId: ctx.pluginId, kind: 'approval', cancelOnRestart: true,
      expectedStateSeq: ctx.host.getConversation(conversationId).stateChangeSeq,
      title: target.kind === 'file'
        ? { en: 'Write private values to this file?', 'zh-CN': '允许将敏感原值写入这个文件吗？' }
        : { en: 'Let this command and its children use private values?', 'zh-CN': '允许这条命令及其子进程使用敏感原值吗？' },
      description,
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      decisions: [
        { value: 'once', label: { en: 'Allow once', 'zh-CN': '仅允许一次' }, validateAnswers: true },
        { value: 'session', label: { en: 'Allow this use in this conversation', 'zh-CN': '本会话允许相同用途' }, validateAnswers: true },
        { value: 'deny', label: { en: 'Deny', 'zh-CN': '拒绝' }, validateAnswers: false },
      ],
    })
    signal?.throwIfAborted()
    if (result.id !== id || result.status !== 'answered' || (result.decision !== 'once' && result.decision !== 'session')) {
      throw new HelmxError('privacy_use_denied', 'Use of protected values was not authorized. Nothing was executed.', 403)
    }
    return result.decision === 'session'
  } finally {
    unsubscribe()
    signal?.removeEventListener('abort', cancel)
  }
}
