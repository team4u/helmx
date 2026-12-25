import { CORE_CONVERSATION_REF_PROVIDER, HelmxError, s, type HelmxPluginContext, type Infer } from '@helmx/protocol'
import { projectConversationIdSchema as cid, projectIdSchema, projectNameSchema, projectReferenceSchema, PROJECTS_PLUGIN_ID, PROJECTS_SCREEN_ID } from './contracts.js'
import { caller, member } from './member.js'
import type { ProjectStore } from './ports.js'

export const DISCUSSION_TOOL = 'projects_suggest_discussion'
const fields = {
  projectId: projectIdSchema, title: projectNameSchema, draft: s.string({ pattern: /\S/, maxLength: 2000 }),
  targetConversationId: s.optional(cid),
}
const input = s.object({ ...fields, conversationId: s.optional(cid) })
const suggestion = s.object({ ...fields, conversationId: cid })
const output = s.object({
  ...fields, conversationId: cid, target: s.string(), reference: projectReferenceSchema,
  profileId: s.string(), nodeId: s.optional(s.string()), cwd: s.optional(s.string()),
})
export type DiscussionSuggestion = Infer<typeof suggestion>
export type DiscussionDestination = Infer<typeof output>

/** A proposal is a read. The Web client resolves the destination again when the user chooses it. */
export function registerDiscussion(ctx: HelmxPluginContext, store: ProjectStore) {
  ctx.action<Infer<typeof input>, DiscussionDestination>({
    id: 'suggest_discussion', scope: { topLevelOnly: true }, readOnly: true, idempotent: true, exposeToPrompt: false,
    description: 'Offer an optional project discussion in the timeline. Include a short title and an editable draft with the question, relevant decisions and open issues. For a verified existing thread, also pass targetConversationId. Creates no conversation, assignment or message.',
    inputSchema: input, outputSchema: output, presentationMetaSchema: suggestion,
    exposeAsTool: {
      name: DISCUSSION_TOOL, replay: 'safe',
      formatOutput: (_, result) => `Discussion suggested: ${result.title}. The user decides whether to open it. Nothing was sent or started.`,
    },
    projectPresentationMeta: (_, { projectId, conversationId, title, draft, targetConversationId }) => ({
      projectId, conversationId, title, draft, ...(targetConversationId && { targetConversationId }),
    }),
    handler({ projectId, conversationId, targetConversationId, title, draft }, context) {
      const id = caller(conversationId, context)
      const project = store.require(projectId)
      const source = member(ctx, store, projectId, id)
      if (project.archivedAt !== undefined) throw new HelmxError('project_archived', 'Restore the project before suggesting a discussion.', 409)
      if (!title.trim() || draft.trimStart().startsWith('/')) throw new HelmxError('validation_error', 'Supply a title and a plain-text question or brief. Slash commands are not discussion drafts.', 400)
      if (id === targetConversationId) throw new HelmxError('validation_error', 'Choose a different conversation or continue here.', 400)
      if (targetConversationId) member(ctx, store, projectId, targetConversationId)
      const workspace = project.resources.find(r => r.id === project.defaultWorkspaceId)
      return {
        projectId, conversationId: id, title: title.trim(), draft: draft.trim(),
        ...(targetConversationId && { targetConversationId }),
        target: targetConversationId ? `conversation:${targetConversationId}` : `screen:${PROJECTS_PLUGIN_ID}/${PROJECTS_SCREEN_ID}?projectId=${projectId}`,
        profileId: project.defaultProfileId ?? source.profileId,
        ...(workspace?.kind === 'workspace' && { nodeId: workspace.nodeId, cwd: workspace.cwd }),
        reference: {
          provider: CORE_CONVERSATION_REF_PROVIDER, id: String(id), icon: 'message-square', target: `conversation:${id}`,
          label: source.title.replace(/[\x00-\x1f\x7f]+/g, ' ').trim().slice(0, 180) || `#${id}`,
        },
      }
    },
  })
}
