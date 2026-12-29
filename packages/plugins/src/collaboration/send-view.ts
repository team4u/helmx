import type { ToolViewSpec } from '@helmx/protocol'

const message = { en: 'Send message', 'zh-CN': '发送消息' }
const intentTitles = [
  { field: 'intent', equals: 'append', title: { en: 'Follow up', 'zh-CN': '追加要求' } },
  { field: 'intent', equals: 'result', title: { en: 'Reply', 'zh-CN': '回复' } },
  { field: 'intent', equals: 'blocked', title: { en: 'Report blocker', 'zh-CN': '报告阻塞' } },
  { field: 'intent', equals: 'ack', title: message },
]

export const sendView: ToolViewSpec = {
  id: 'send', actionId: 'send', toolNames: ['collaboration_send'],
  // Both intent and requireReply default to a request expecting a reply.
  title: { en: 'Dispatch', 'zh-CN': '派工' },
  line: [
    { source: 'meta', titleBy: intentTitles },
    { source: 'input', titleBy: [...intentTitles, { field: 'requireReply', equals: false, title: message }], summary: 'title' },
    { source: 'input', summary: 'text' },
    { source: 'meta', summary: 'targetConversationId' },
    { source: 'input', summary: 'targetConversationId' },
  ],
  detailClient: { module: 'timeline.tsx', export: 'CollaborationToolDetail' },
}
