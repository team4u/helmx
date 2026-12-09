/**
 * `core:profiles` commands: Profile CRUD with model-enabled and in-use hooks — the one execution behind
 * `core:profiles.*` actions and the `/api/profiles*` routes. The two transports deliberately differ on
 * `update`: HTTP `PUT /:id` is a full replacement (`replaceProfile`), the action a partial merge (`patchProfile`).
 */
import { PROFILE_CORE_OPERATIONS } from '@helmx/protocol'
import { parseProfileBody } from '../../shared/request-validation.js'
import type { ProfileCatalogPort, ProfileMutationHooks } from '../../platform-ports.js'
import type { ConversationService } from '../conversation-service.js'
import type { ModelRegistry } from '../model-registry.js'
import type { CoreActionsRuntimeHost } from '../runtime-types.js'
import { registerCoreActionsFromOperations, type CoreOperationCommand, type CoreOperationCommands } from './from-operations.js'
import type { CoreActionRegistrar } from './shared.js'

export type ProfileCommandsDeps = {
  readonly profiles: Pick<
    ProfileCatalogPort,
    'list' | 'getEnriched' | 'createProfile' | 'patchProfile' | 'replaceProfile' | 'deleteProfile'
  >
  readonly conversations: Pick<ConversationService, 'listConversations' | 'alignProfileConversations'>
  readonly models: Pick<ModelRegistry, 'assertModelEnabled'>
}

function profileHooks(deps: ProfileCommandsDeps): ProfileMutationHooks {
  return {
    assertModelEnabled: (providerId, modelId) => deps.models.assertModelEnabled(providerId, modelId),
    alignProfileConversations: (profileId) => deps.conversations.alignProfileConversations(profileId),
    isProfileInUse: (profileId) => deps.conversations.listConversations().some((c) => c.profileId === profileId),
  }
}

export function createProfileCommands(deps: ProfileCommandsDeps): CoreOperationCommands<typeof PROFILE_CORE_OPERATIONS> {
  const hooks = profileHooks(deps)
  return {
    'profiles.list': () => deps.profiles.list(),

    'profiles.get': (input) => deps.profiles.getEnriched(input.id as string),

    'profiles.create': (input) => deps.profiles.createProfile(parseProfileBody(input, { requireId: true }), hooks),

    // Diverges from HTTP PUT full replacement: `core:profiles.update` performs a partial field merge via `patchProfile`.
    'profiles.update': (input) =>
      deps.profiles.patchProfile(input.id as string, input, parseProfileBody(input, { requireId: false }), hooks),

    'profiles.delete': async (input) => {
      await deps.profiles.deleteProfile(input.id as string, hooks)
      return { ok: true }
    },
  }
}

/** `PUT /api/profiles/:id` binds the path id to `profileId`; `body.id` stays for the store's match check. */
export function createProfileReplaceCommand(deps: ProfileCommandsDeps): CoreOperationCommand {
  const hooks = profileHooks(deps)
  return (input) => {
    const { profileId, ...body } = input
    return deps.profiles.replaceProfile(profileId as string, parseProfileBody(body, { requireId: false }), hooks)
  }
}

export function registerProfileCoreActions(runtime: CoreActionsRuntimeHost, pluginHost: CoreActionRegistrar): void {
  registerCoreActionsFromOperations(pluginHost, PROFILE_CORE_OPERATIONS, createProfileCommands(runtime))
}
