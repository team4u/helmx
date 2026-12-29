// A rule describes one tool interaction in the closed evaluation environment.
// Calls within a stage can run in parallel. Later stages require the earlier receipts.
export type Fields = Record<string, unknown>
export type Rule = { action: string; input: Fields; output: unknown; stage: number }
export type Turn = {
  event: string; calls: Rule[]; reply: RegExp[]; forbid: RegExp[]
  actor?: number; incoming?: string; notification?: string; reset?: boolean; references?: { provider: string; id: string }[]
}
export type Step = Turn & { actor: number; session: string; index: number; user: string; why: string; title: string }
export type Scenario = { id: string; name: string; steps: Step[] }
export const turn = (event = '', calls: Rule[] = [], reply: RegExp[] = [], forbid: RegExp[] = []): Turn =>
  ({ event, calls, reply, forbid })
export const call = (name: string, input: Fields, output: unknown, stage = 0): Rule =>
  ({ action: name.includes(':') ? name : `builtin:collaboration.${name}`, input, output, stage })
export const requestId = /\S/
export const helmx = { pluginId: 'builtin:projects', id: 'helmx' }
export const projectRef = { provider: 'builtin:projects', id: 'helmx' }
export const brief = (all: RegExp[], none: RegExp[] = []) => ({ all, none })

// Independent message threads can share a conversation. A slot identifies one immutable message.
export const personal = 7
export const planning = 8
const threads = {
  phone: [11, '修复手机输入框遮挡'], trip: [12, '周六苏州行程'], perf: [13, '长对话滚动复测'],
  team: [14, '迁移方案评审'], doc: [15, '修订接入指南'], note: [16, '整理访谈纪要'],
  cash: [17, '核对家庭账单'], plan: [18, '周日上海行程'], sdk: [19, 'SDK 示例校验'],
  service: [20, 'Helmx 发布预检'], mail: [23, '报价草稿'], qa: [24, '安卓真机复测'],
  later: [12, '苏州行程调整'], rotate: [11, '旋转后输入框遮挡'], extra: [15, '卸载说明'],
  package: [21, '安装包核对', planning], relay: [personal, '转达横屏补测要求', 33],
} as const
export type Thread = keyof typeof threads
type Intent = 'request' | 'append' | 'result' | 'blocked' | 'ack'
const serial = (thread: Thread, slot: number) => (Object.keys(threads).indexOf(thread) + 1) * 10 + slot
export const id = (thread: Thread, slot = 0) => serial(thread, slot).toString(16).padStart(32, '0')
export const target = (thread: Thread) => threads[thread][0]
export function envelope(thread: Thread, slot = 0, intent: Intent = 'request', parent = 0, extra: Fields = {}) {
  const outbound = intent === 'request' || intent === 'append'
  const from = threads[thread][2] ?? personal
  const sourceConversationId = outbound ? from : target(thread)
  const targetConversationId = outbound ? target(thread) : from
  const messageId = id(thread, slot)
  return { messageId, rootMessageId: id(thread), intent, ...(intent !== 'request' && { replyTo: id(thread, parent) }),
    sourceConversationId, sentByConversationId: sourceConversationId, targetConversationId, requireReply: outbound,
    ...(outbound && extra.requireReply !== false && { replyConversationId: from, handoffVersion: 0 }),
    delivery: 'delivered', createdAt: 1800000000000 + slot,
    ...(extra.delivery !== 'stored' && { inputId: `input-${messageId}`, submissionId: 500 + serial(thread, slot) }), ...extra }
}
export const original = (thread: Thread, extra: Fields = {}) =>
  ({ ...envelope(thread), text: threads[thread][1], waiting: true, ...extra })
export const response = (thread: Thread, text: string | null, slot = 1, parent = 0, intent: Intent = 'result', extra: Fields = {}) =>
  ({ ...envelope(thread, slot, intent, parent, extra), text, waiting: false })
export const messages = (items: Fields[], input: Fields = {}, stage = 0, unavailable: string[] = []) =>
  call('messages', input, { items, total: items.length, unavailable }, stage)
export const read = (item: Fields, stage = 0) => messages([item], { messageId: item.messageId }, stage)
export const request = (thread: Thread, text: ReturnType<typeof brief>, route: Fields = {}, stage = 0, extra: Fields = {}) =>
  call('send', { ...route, text, requestId, intent: 'request' }, envelope(thread, 0, 'request', 0, {
    ...(route.targetScope !== undefined && { targetScope: route.targetScope }), ...(route.requireReply === false && { requireReply: false }), ...extra,
  }), stage)
export const append = (thread: Thread, text: ReturnType<typeof brief>, slot = 1, parent = 0, stage = 0, extra: Fields = {}) =>
  call('send', { intent: 'append', replyTo: id(thread, parent), text, requestId }, envelope(thread, slot, 'append', parent, extra), stage)
export const respond = (thread: Thread, intent: 'result' | 'blocked' | 'ack', text: ReturnType<typeof brief>, stage: number, slot = 1, parent = 0) =>
  call('send', { intent, replyTo: id(thread, parent), text, requestId }, envelope(thread, slot, intent, parent), stage)
export const delivered = (thread: Thread, text: string | null, reply: RegExp[], forbid: RegExp[] = [], slot = 1, parent = 0) =>
  ({ ...turn(`收到结果消息 ${id(thread, slot)}，读取正文后答复用户。`, [read(response(thread, text, slot, parent))], reply, forbid),
    ...(text === null && { notification: id(thread, slot) }) })
