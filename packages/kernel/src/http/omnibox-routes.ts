/**
 * Omnibox domain routes:
 * - `GET /api/omnibox/search?q=<query>&...`
 * - `GET /api/omnibox/suggest?surface=<kind>&...`
 *
 * Driven by `@helmx/protocol` `OMNIBOX_CORE_OPERATIONS` via `createCoreOperationRouter`;
 * composes `ConversationService.search` and active `helmx.search` plugin capability providers
 * without coupling `ConversationService` to `PluginHost`.
 */
import {
  HelmxError,
  OMNIBOX_CORE_OPERATIONS,
  type HelmxLocale,
  type OmniboxSearchQuery,
  type OmniboxSuggestQuery,
  type OmniboxSurfaceKind,
} from '@helmx/protocol'
import type { PluginHost } from '../plugins/index.js'
import type { ConversationService } from '../runtime/conversation-service.js'
import { parseSearchTerms } from '../runtime/fts-search.js'
import {
  parseSurfaceParams,
  runOmniboxSearch,
  runOmniboxSuggest,
} from '../runtime/omnibox-search.js'
import type { SecretStash } from '../services/index.js'
import { createCoreOperationRouter } from './core-operation-router.js'
import { errorResponse, type JsonRedactor } from './http-utils.js'
import type { RouteContext } from './route-context.js'

export interface OmniboxRoutesTarget {
  readonly conversations: Pick<ConversationService, 'search'>
  readonly plugins: Partial<Pick<PluginHost, 'consumeCapability'>>
  readonly stash?: Pick<SecretStash, 'redact'>
}

function extractContextQueryFields(
  input: Record<string, unknown>,
): Omit<OmniboxSearchQuery, 'q' | 'contextOnly'> {
  return {
    ...(input.limit !== undefined ? { limit: input.limit as number } : {}),
    ...(input.locale !== undefined ? { locale: input.locale as HelmxLocale } : {}),
    ...(input.conversationId !== undefined ? { conversationId: input.conversationId as number } : {}),
    ...(input.surface !== undefined ? { surface: input.surface as OmniboxSurfaceKind } : {}),
    ...(input.pluginId !== undefined ? { pluginId: input.pluginId as string } : {}),
    ...(input.screenId !== undefined ? { screenId: input.screenId as string } : {}),
    ...(input.profileId !== undefined ? { profileId: input.profileId as string } : {}),
    ...(input.entityId !== undefined ? { entityId: input.entityId as string } : {}),
    ...(input.surfaceParams !== undefined ? { surfaceParams: input.surfaceParams as string } : {}),
  }
}

function dispatchOmniboxJsonRoutes(
  kernel: OmniboxRoutesTarget,
): (ctx: RouteContext, redactor: JsonRedactor | undefined) => Promise<Response | undefined> {
  return createCoreOperationRouter(OMNIBOX_CORE_OPERATIONS, {
    'omnibox.search': {
      validate: (input) => {
        const q = input.q as string
        if (parseSearchTerms(q).terms.length === 0) {
          throw new HelmxError('validation_error', 'q cannot be empty', 400)
        }
        if (input.surfaceParams !== undefined) {
          parseSurfaceParams(input.surfaceParams as string)
        }
      },
      handle: (input, { route, redactor }) => {
        const consumeCapability = kernel.plugins.consumeCapability
        if (consumeCapability === undefined) {
          return errorResponse(
            redactor,
            501,
            'not_supported',
            'Current kernel does not support Omnibox capability search',
          )
        }
        const query: OmniboxSearchQuery = {
          q: input.q as string,
          ...extractContextQueryFields(input),
          ...(input.contextOnly !== undefined ? { contextOnly: input.contextOnly as boolean } : {}),
        }
        return runOmniboxSearch(
          {
            conversations: kernel.conversations,
            plugins: { consumeCapability: consumeCapability.bind(kernel.plugins) },
          },
          query,
          {
            signal: route.request.signal,
            ...(kernel.stash !== undefined ? { redact: (text) => kernel.stash!.redact(text) } : {}),
          },
        )
      },
    },
    'omnibox.suggest': {
      validate: (input) => {
        if (input.surfaceParams !== undefined) {
          parseSurfaceParams(input.surfaceParams as string)
        }
      },
      handle: (input, { route, redactor }) => {
        const consumeCapability = kernel.plugins.consumeCapability
        if (consumeCapability === undefined) {
          return errorResponse(
            redactor,
            501,
            'not_supported',
            'Current kernel does not support Omnibox capability suggestions',
          )
        }
        const query: OmniboxSuggestQuery = {
          ...extractContextQueryFields(input),
          surface: input.surface as OmniboxSurfaceKind,
        }
        return runOmniboxSuggest(
          {
            plugins: { consumeCapability: consumeCapability.bind(kernel.plugins) },
          },
          query,
          {
            signal: route.request.signal,
            ...(kernel.stash !== undefined ? { redact: (text) => kernel.stash!.redact(text) } : {}),
          },
        )
      },
    },
  })
}

export async function handleOmniboxDomain(
  ctx: RouteContext,
  kernel: OmniboxRoutesTarget,
  redactor: JsonRedactor | undefined,
): Promise<Response> {
  const matched = await dispatchOmniboxJsonRoutes(kernel)(ctx, redactor)
  if (matched !== undefined) return matched
  return errorResponse(redactor, 404, 'not_found', 'route not found')
}
