import { HELMX_CONTEXT_RESOLVER_CAPABILITY_ID, HelmxError, s, type HelmxPluginContext, type Infer, type PluginContextResolver } from '@helmx/protocol'
import { projectConversationIdSchema as cid, projectIdSchema, projectNameSchema, projectReferenceSchema, PROJECTS_PLUGIN_ID } from './contracts.js'
import { caller, member } from './member.js'
import type { ProjectStore } from './ports.js'

export const DISCUSSION_TOOL = 'projects_suggest_discussion'
export const DISCUSSION_ACTION = 'suggest_discussion'
const item = s.object({
  title: projectNameSchema, draft: s.string({ pattern: /\S/, maxLength: 2000 }),
  targetConversationId: s.optional(cid),
})
const fields = {
  projectId: projectIdSchema, conversationId: cid,
  suggestions: s.array(item, { minItems: 1, maxItems: 5 }),
}
const suggestion = s.object(fields)
const output = s.object({
  ...fields, reference: projectReferenceSchema,
  profileId: s.string(), nodeId: s.optional(s.string()), cwd: s.optional(s.string()),
})
export type DiscussionSuggestion = Infer<typeof suggestion>
export type DiscussionDestination = Infer<typeof output>

// A saved draft may outlive either membership. Check before joining and again when resolving the reference.
export function discussionSource(store: ProjectStore, projectId: string | null | undefined, referenceId: string): number {
  const [scope, rawId, extra] = referenceId.split('/')
  const id = Number(rawId)
  if (!projectId || scope !== projectId || extra !== undefined || !Number.isSafeInteger(id) || id <= 0 || String(id) !== rawId
    || !store.get(projectId) || store.membership(id)?.projectId !== projectId) {
    throw new HelmxError('project_membership_changed', '讨论来源已失效或与当前项目不符。请移除原会话引用，核对草稿后重新发送。', 409)
  }
  return id
}

/** A proposal is a read. The Web client resolves the destination again when the user chooses it. */
export function registerDiscussion(ctx: HelmxPluginContext, store: ProjectStore) {
  ctx.provide<PluginContextResolver>(HELMX_CONTEXT_RESOLVER_CAPABILITY_ID, {
    async resolve({ reference, conversation }) {
      const source = discussionSource(store, store.membership(conversation.id)?.projectId, reference.id)
      return { content: `Discussion source: conversation:${source}. Check project membership before reading earlier messages. Prior suggestions do not authorize implementation.` }
    },
  })
  ctx.action<DiscussionSuggestion, DiscussionDestination>({
    id: DISCUSSION_ACTION, scope: { topLevelOnly: true }, readOnly: true, idempotent: true, exposeToPrompt: false,
    description: 'Offer 1–5 optional project discussions together. Pass the current conversationId and a suggestions array, even for one topic. Give each a short title and editable draft covering the question, relevant decisions and open issues. Include targetConversationId only for a verified match. The user chooses each discussion. Creates no conversation, assignment or message.',
    inputSchema: suggestion, outputSchema: output, presentationMetaSchema: suggestion,
    exposeAsTool: {
      name: DISCUSSION_TOOL, replay: 'safe',
      formatOutput: (_, result) => `Suggested discussions: ${result.suggestions.map(item => item.title).join(' · ')}. The user chooses which to open. Nothing was sent or started.`,
    },
    projectPresentationMeta: (_, { projectId, conversationId, suggestions }) => ({ projectId, conversationId, suggestions }),
    handler({ projectId, conversationId, suggestions }, context) {
      const id = caller(conversationId, context)
      const project = store.require(projectId)
      const source = member(ctx, store, projectId, id)
      if (project.archivedAt !== undefined) throw new HelmxError('project_archived', 'Restore the project before suggesting a discussion.', 409)
      const checked = suggestions.map(({ title, draft, targetConversationId }) => {
        if (!title.trim() || draft.trimStart().startsWith('/')) throw new HelmxError('validation_error', 'Supply a title and a plain-text question or brief. Slash commands are not discussion drafts.', 400)
        if (id === targetConversationId) throw new HelmxError('validation_error', 'Choose a different conversation or continue here.', 400)
        if (targetConversationId !== undefined) member(ctx, store, projectId, targetConversationId)
        return { title: title.trim(), draft: draft.trim(), ...(targetConversationId !== undefined && { targetConversationId }) }
      })
      const workspace = project.resources.find(r => r.id === project.defaultWorkspaceId)
      return {
        projectId, conversationId: id, suggestions: checked,
        profileId: project.defaultProfileId ?? source.profileId,
        ...(workspace?.kind === 'workspace' && { nodeId: workspace.nodeId, cwd: workspace.cwd }),
        reference: {
          provider: PROJECTS_PLUGIN_ID, id: `${projectId}/${id}`, icon: 'message-square', target: `conversation:${id}`,
          label: source.title.replace(/[\x00-\x1f\x7f]+/g, ' ').trim().slice(0, 180).trimEnd() || `#${id}`,
        },
      }
    },
  })
}
