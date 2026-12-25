import {
  CONVERSATION_HEADER_SLOT, HELMX_EXTERNAL_AGENT_CONTEXT_CAPABILITY_ID, OVERVIEW_CARD_META_SLOT,
  type ExternalAgentContextCapability, type HelmxPluginContext, type PluginDefinition,
} from '@helmx/protocol'
import { loadManagedSkillAsset, resolvePluginClientAssets } from './asset-paths.js'
import { registerConversationQueries } from './collaboration/activity.js'
import {
  COLLABORATION_CAPABILITY_ID, COLLABORATION_PLUGIN_ID, scopeProvider, type Collaboration, type Coordination,
} from './collaboration/contracts.js'
import { registerDiscussion } from './collaboration/discussion.js'
import { registerCoordination } from './collaboration/dispatch.js'
import { registerTracking } from './collaboration/tracking.js'

export { COLLABORATION_PLUGIN_ID }

function registerGuidance(ctx: HelmxPluginContext, work: Coordination) {
  const instructions = (id: number, tool: (action: string) => string | undefined) => {
    const suggest = tool('suggest_discussion')
    const report = tool('report')
    const pending = report && work.instruction(id)
    return [
      suggest && `For a separate topic, offer ${suggest} with conversationId=${id} and a suggestions array. Verify earlier conversations before proposing a continuation. Suggestions never authorize execution.`,
      pending && `${pending} Use ${report} with dispatchId, kind and summary.`,
    ].filter(Boolean).join('\n')
  }
  ctx.hook.onBeforeTurn(turn => {
    const { id, parentConversationId } = turn.conversation
    if (parentConversationId !== undefined) return { action: 'continue' }
    const archived = scopeProvider(ctx)?.impl.resolve(id)?.archived
    const tools = archived ? turn.tools.filter(t => t.name !== 'collaboration_suggest_discussion' && t.name !== 'collaboration_dispatch') : turn.tools
    const text = instructions(id, action => tools.find(t => t.name === `collaboration_${action}`)?.name)
    if (!text && tools === turn.tools) return { action: 'continue' }
    const sections = text ? [...turn.sections, { id: 'collaboration.context', text }] : turn.sections
    return { action: 'transform', value: { ...turn, tools, sections } }
  }, { priority: -59 })
  ctx.provide<ExternalAgentContextCapability>(HELMX_EXTERNAL_AGENT_CONTEXT_CAPABILITY_ID, {
    buildContext({ conversation, isTopLevel, mcp }) {
      if (!isTopLevel || !mcp.connected) return []
      const archived = scopeProvider(ctx)?.impl.resolve(conversation.id)?.archived
      const text = instructions(conversation.id, action => {
        if (archived && action === 'suggest_discussion') return
        const tool = mcp.resolveActionTool(`${ctx.pluginId}.${action}`)
        if (tool) return tool.kind === 'direct' ? tool.toolName : `${tool.metaToolName}(${tool.actionId})`
      })
      return text ? [{ id: 'collaboration.context', scope: 'turn_constraint', priority: 59, text }] : []
    },
  })
}

export function createCollaborationPlugin(): PluginDefinition {
  return {
    id: COLLABORATION_PLUGIN_ID, name: { en: 'Conversation collaboration', 'zh-CN': '会话协作' },
    description: {
      en: 'Suggest discussions, follow up on conversations, delegate work and review results.',
      'zh-CN': '另开讨论、跟进会话、委托工作并回查结果。',
    }, icon: 'message-square', version: '0.1.0',
    ...resolvePluginClientAssets(COLLABORATION_PLUGIN_ID, 'collaboration', 'collaboration_client_missing'),
    definePlugin(ctx) {
      ctx.service({
        id: 'collaboration-skill', stop() {},
        async start() {
          await ctx.host.skills.ensureSkill(loadManagedSkillAsset({
            pluginId: ctx.pluginId, skillId: 'collaboration', relativeDir: 'collaboration/skill', missingErrorCode: 'collaboration_skill_missing',
          }))
        },
      })
      const revision = ctx.doc('revision', { revision: 0 }, { public: true, durable: false })
      const changed = () => revision.update(doc => ({ revision: doc.revision + 1 }))
      const followUps = registerTracking(ctx, changed)
      const work = registerCoordination(ctx, followUps, changed)
      ctx.provide<Collaboration>(COLLABORATION_CAPABILITY_ID, { ...work, tracking: id => followUps.get(id) })
      registerConversationQueries(ctx)
      registerDiscussion(ctx)
      registerGuidance(ctx, work)

      ctx.ui.slot({ id: 'follow-up-menu', target: CONVERSATION_HEADER_SLOT, scope: { topLevelOnly: true }, order: 20, client: { module: 'tracking.tsx', export: 'TrackingHeader' } })
      ctx.ui.slot({ id: 'follow-up-badge', target: OVERVIEW_CARD_META_SLOT, scope: { topLevelOnly: true }, client: { module: 'tracking.tsx', export: 'TrackingBadge' } })
      ctx.ui.slot({ id: 'tracking', target: `${ctx.pluginId}/tracking`, client: { module: 'tracking.tsx', export: 'TrackingActions' } })
      ctx.ui.slot({ id: 'requests', target: `${ctx.pluginId}/requests`, client: { module: 'history.tsx', export: 'DispatchHistory' } })
      ctx.ui.toolView({
        id: 'discussion', actionId: 'suggest_discussion', toolNames: ['collaboration_suggest_discussion'], replaceRow: true,
        client: { module: 'discussion.tsx', export: 'DiscussionRow' },
      })
      for (const kind of ['dispatch', 'report']) {
        ctx.ui.toolView({
          id: kind, actionId: kind, toolNames: [`collaboration_${kind}`], replaceRow: true,
          client: { module: 'timeline.tsx', export: 'DispatchRow' },
        })
        ctx.ui.timelineRenderer({
          id: kind, kinds: ['helmx.input'], matchMeta: { renderer: `collaboration:${kind}` },
          client: { module: 'timeline.tsx', export: 'CollaborationMessage' },
        })
      }
    },
  }
}
