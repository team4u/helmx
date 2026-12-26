import { PLAN_PLUGIN_ID, PLAN_SESSION_DOC } from '../../../plugins/src/plan/client/types.js'
import { makeConversation, makeSpyHost, type SpyHostOverrides } from './fixtures.js'
import { createSessionDocHost } from './plugin-session-doc.js'

export const makeSpyCtx = (overrides: SpyHostOverrides = {}) =>
  makeSpyHost({ pluginId: PLAN_PLUGIN_ID, conversationId: 10, theme: 'dark', locale: 'en', ...overrides })

export const makeConv = (id: number, overrides?: Parameters<typeof makeConversation>[1]) =>
  makeConversation(id, { title: `Conversation #${id}`, profileId: 'assistant', cwd: '/repo', model: 'openai/gpt-5', ...overrides })

export function planHost(docs: Record<number, unknown> = {}) {
  const host = createSessionDocHost(PLAN_PLUGIN_ID, PLAN_SESSION_DOC)
  host.hostPort.getAuthenticated = () => false
  for (const [id, value] of Object.entries(docs)) host.setDocValue(Number(id), value)
  return host
}
