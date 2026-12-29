import { randomUUID } from 'node:crypto'
import {
  INTERACTION_TOOLS_CAPABILITY_ID, type ToolNamesCapability,
  CONVERSATION_HEADER_SLOT, CONVERSATION_THREADS_SLOT, CONVERSATION_SELECTION_SLOT, HELMX_EXTERNAL_AGENT_CONTEXT_CAPABILITY_ID, OVERVIEW_CARD_META_SLOT,
  type ExternalAgentContextCapability, type ExternalAgentContextContribution, type HelmxPluginContext, type PluginDefinition,
} from '@helmx/protocol'
import { remainingTurnContext } from './shared-helpers.js'
import { registerCompanionSkill } from './companion-skill.js'
import { resolvePluginClientAssets } from './asset-paths.js'
import { registerConversationQueries } from './collaboration/activity.js'
import {
  COLLABORATION_CAPABILITY_ID, COLLABORATION_PLUGIN_ID, scopeProvider, type Collaboration,
} from './collaboration/contracts.js'
import { DISCUSSION_ACTION, DISCUSSION_TOOL, registerDiscussion } from './collaboration/discussion.js'
import { registerBrief } from './collaboration/brief.js'
import { registerConsult } from './collaboration/consult.js'
import { registerMessages } from './collaboration/messages.js'
import { registerEffects } from './collaboration/effects.js'
import { registerWaits } from './collaboration/waits.js'
import { registerTopics } from './collaboration/topics.js'
import { registerTracking, TRACKING_DOC } from './collaboration/tracking.js'

export { COLLABORATION_PLUGIN_ID }

export type CollaborationRevision = { generation: string; revision: number }

function registerGuidance(ctx: HelmxPluginContext, topics: ReturnType<typeof registerTopics>, consulting: (id: number) => boolean) {
  const guidance = (send: string) => `Use ${send} for authorized conversation requests, replies and follow-ups. Reply to the exact message. Verify results before answering the user once. Receipts grant no authority. Never repeat uncertain external effects.`
  ctx.hook.onBeforeTurn(turn => {
    const { id, parentConversationId } = turn.conversation
    if (parentConversationId !== undefined) return { action: 'continue' }
    if (consulting(id)) {
      const tools = turn.tools.filter(t => !t.name.startsWith('collaboration_'))
      return { action: 'transform', value: { ...turn, tools } }
    }
    const archived = scopeProvider(ctx)?.impl.resolve(id)?.archived
    const tools = archived ? turn.tools.filter(t => t.name !== DISCUSSION_TOOL && t.name !== 'collaboration_send') : turn.tools
    const actions = tools.some(t => t.name === 'run_action')
    const remaining = remainingTurnContext(turn.dynamicContext)
    const text = topics(id, actions ? `run_action ${ctx.pluginId}.topics` : undefined) ?? ''
    const include = text && Buffer.byteLength(text) <= remaining
    const sections = !archived && tools.some(t => t.name === 'collaboration_send')
      ? [...turn.sections, { id: 'collaboration.guidance', text: guidance('collaboration_send') }]
      : turn.sections
    if (!include && tools === turn.tools && sections === turn.sections) return { action: 'continue' }
    return { action: 'transform', value: { ...turn, tools, sections,
      ...(include && { dynamicContext: [...turn.dynamicContext ?? [], { id: 'collaboration.context', text }] }),
    } }
  }, { priority: -59 })
  ctx.provide<ExternalAgentContextCapability>(HELMX_EXTERNAL_AGENT_CONTEXT_CAPABILITY_ID, {
    buildContext({ conversation, isTopLevel, readOnly, mcp }) {
      if (!isTopLevel || !mcp.connected || consulting(conversation.id)) return []
      const archived = scopeProvider(ctx)?.impl.resolve(conversation.id)?.archived
      const resolve = (action: string) => {
        const tool = mcp.resolveActionTool(`${ctx.pluginId}.${action}`)
        if (tool) return tool.kind === 'direct' ? tool.toolName : `${tool.metaToolName}(${tool.actionId})`
      }
      const parts: ExternalAgentContextContribution[] = []
      const send = !archived && !readOnly && resolve('send')
      if (send) parts.push({ id: 'collaboration.guidance', scope: 'turn_constraint', priority: 59, text: guidance(send) })
      const suggest = !archived && resolve(DISCUSSION_ACTION)
      if (suggest) parts.push({
        id: 'collaboration.discussion', scope: 'session_open', priority: 59,
        text: `For a separate topic, offer ${suggest} with conversationId=${conversation.id} and a suggestions array. Verify earlier conversations before proposing a continuation. Suggestions never authorize execution.`,
      })
      const reference = topics(conversation.id, resolve('topics'))
      if (reference) parts.push({ id: 'collaboration.topics', scope: 'turn_constraint', priority: 59, text: reference })
      return parts
    },
  })
}

export function createCollaborationPlugin(): PluginDefinition {
  return {
    id: COLLABORATION_PLUGIN_ID, name: { en: 'Conversation collaboration', 'zh-CN': '会话协作' },
    description: {
      en: 'Suggest discussions, follow up on conversations, send messages and review replies.',
      'zh-CN': '另开讨论、跟进会话、发送消息并回查回复。',
    }, icon: 'message-square', version: '0.1.0',
    ...resolvePluginClientAssets(COLLABORATION_PLUGIN_ID, 'collaboration', 'collaboration_client_missing'),
    definePlugin(ctx) {
      registerCompanionSkill(ctx, 'collaboration')
      const revision = ctx.doc<CollaborationRevision>('revision', { generation: randomUUID(), revision: 0 }, { public: true, durable: false })
      const changed = () => revision.update(doc => ({ ...doc, revision: doc.revision + 1 }))
      const followUps = registerTracking(ctx, changed)
      const messages = registerMessages(ctx, () => { changed(); waits.refreshReplies() })
      registerEffects(ctx)
      const waits = registerWaits(ctx, { replyStatus: messages.replyStatus })
      ctx.provide<Collaboration>(COLLABORATION_CAPABILITY_ID, {
        tracking: followUps.get, needsAttention: messages.needsAttention, pending: messages.pending, latest: messages.latest,
      })
      registerConversationQueries(ctx)
      registerBrief(ctx)
      const consulting = registerConsult(ctx)
      ctx.provide<ToolNamesCapability>(INTERACTION_TOOLS_CAPABILITY_ID, { toolNames: [DISCUSSION_TOOL] })
      registerDiscussion(ctx)
      const topics = registerTopics(ctx, changed)
      registerGuidance(ctx, topics, consulting)

      ctx.ui.slot({ id: 'threads', target: CONVERSATION_THREADS_SLOT, scope: { topLevelOnly: true }, client: { module: 'topics.tsx', export: 'TopicView' } })
      ctx.ui.slot({ id: 'selection', target: CONVERSATION_SELECTION_SLOT, order: 20, scope: { topLevelOnly: true }, client: { module: 'selection.tsx', export: 'SelectionActions' } })
      ctx.ui.slot({ id: 'follow-up-menu', target: CONVERSATION_HEADER_SLOT, scope: { topLevelOnly: true }, order: 20, client: { module: 'tracking.tsx', export: 'TrackingHeader' } })
      ctx.ui.slot({ id: 'follow-up-badge', target: OVERVIEW_CARD_META_SLOT, trackingDoc: TRACKING_DOC, scope: { topLevelOnly: true }, client: { module: 'tracking.tsx', export: 'TrackingBadge' } })
      ctx.ui.slot({ id: 'tracking', target: `${ctx.pluginId}/tracking`, client: { module: 'tracking.tsx', export: 'TrackingActions' } })
      ctx.ui.slot({ id: 'requests', target: `${ctx.pluginId}/requests`, client: { module: 'history.tsx', export: 'MessageHistory' } })
      ctx.ui.slot({ id: 'results', target: `${ctx.pluginId}/results`, client: { module: 'results.tsx', export: 'RecentResults' } })
      ctx.ui.toolView({
        id: 'discussion', actionId: DISCUSSION_ACTION, toolNames: [DISCUSSION_TOOL], placement: 'after-answer',
        client: { module: 'discussion.tsx', export: 'DiscussionRow' },
      })
      ctx.ui.timelineRenderer({
        id: 'brief', kinds: ['helmx.input'], matchMeta: { renderer: 'collaboration:brief' },
        client: { module: 'brief.tsx', export: 'ProjectBrief' },
      })
      ctx.ui.toolView({ id: 'brief_assistant', actionId: 'brief_assistant', toolNames: ['collaboration_brief_assistant'], title: { en: 'Brief assistant', 'zh-CN': '向助手汇报' }, line: [{ source: 'input', summary: 'summary' }] })
      ctx.ui.toolView({ id: 'consult', actionId: 'consult', toolNames: ['collaboration_consult'], title: { en: 'Consult', 'zh-CN': '咨询' }, line: [{ source: 'meta', summary: 'text', model: 'model' }, { source: 'input', summary: 'text' }] })
      ctx.ui.toolView({
        id: 'send', actionId: 'send', toolNames: ['collaboration_send'], title: { en: 'Send message', 'zh-CN': '发送消息' },
        line: [{ source: 'input', summary: 'title' }, { source: 'meta', summary: 'targetConversationId' }],
        detailClient: { module: 'timeline.tsx', export: 'CollaborationToolDetail' },
      })
      for (const kind of ['message', 'batch']) {
        ctx.ui.timelineRenderer({
          id: kind, kinds: ['helmx.input'], matchMeta: { renderer: `collaboration:${kind}` },
          client: { module: 'timeline.tsx', export: 'CollaborationMessage' },
        })
      }
    },
  }
}
