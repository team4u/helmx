import { HelmxError, s, type HelmxPluginContext, type Infer } from '@helmx/protocol'
import { artifactOptions, artifactOutput, readArtifacts, type ConversationArtifactPage } from '../collaboration/artifacts.js'
import { guardProjectRoots } from './activity.js'
import { projectIdSchema } from './contracts.js'
import type { ProjectStore } from './store.js'

export type ProjectArtifactPage = ConversationArtifactPage
const inputSchema = s.extend(artifactOptions, { projectId: projectIdSchema })

export function registerProjectArtifacts(ctx: HelmxPluginContext, store: Pick<ProjectStore, 'require' | 'members' | 'membership'>) {
  ctx.action<Infer<typeof inputSchema>, ProjectArtifactPage>({
    id: 'artifacts', idempotent: true, readOnly: true, exposeToPrompt: false, inputSchema, outputSchema: artifactOutput,
    description: 'List project files newest first, including execution descendants. Excludes tool spills. Source distinguishes generated files, user attachments, registrations and unattributed uploads. entryId is present only for verified references.',
    handler: input => readArtifacts(ctx, input, guardProjectRoots(ctx, store, input.projectId),
      () => new HelmxError('project_membership_changed', '项目成员已变更，请重新查询', 409)),
  })
}
