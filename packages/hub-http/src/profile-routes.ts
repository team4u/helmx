/**
 * Profile domain routes: `/api/profiles` CRUD executing the kernel `core:profiles` commands (the same
 * execution behind `core:profiles.*` actions) via `createCoreOperationRouter`; only `PUT /:id` swaps the
 * action's partial merge for the full replacement the HTTP contract promises.
 */
import { PROFILE_CORE_OPERATIONS } from '@helmx/protocol'
import {
  createProfileCommands,
  createProfileReplaceCommand,
  type ProfileCommandsDeps,
} from '@helmx/kernel'
import {
  bindCoreOperationCommands,
  createCoreOperationRouter,
  httpOperationCaller,
} from './core-operation-router.js'
import type { JsonRedactor } from './http-utils.js'
import { dispatchOrNotFound, type RouteContext } from './route-context.js'

export type ProfileRoutesTarget = ProfileCommandsDeps

const dispatchProfileRoutes = createCoreOperationRouter(PROFILE_CORE_OPERATIONS, (kernel: ProfileCommandsDeps) => {
  const commands = createProfileCommands(kernel)
  const replace = createProfileReplaceCommand(kernel)
  return {
    ...bindCoreOperationCommands(commands),
    'profiles.update': (input, ctx) => replace(input, httpOperationCaller(ctx)),
  }
})

export async function handleProfilesDomain(
  ctx: RouteContext,
  kernel: ProfileCommandsDeps,
  redactor: JsonRedactor | undefined,
): Promise<Response> {
  return dispatchOrNotFound(dispatchProfileRoutes, kernel, ctx, redactor)
}
