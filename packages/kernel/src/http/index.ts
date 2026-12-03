/**
 * Hub HTTP/SSE handler layer (Web Standard `Request` -> `Response`).
 *
 * - createHubHandler(kernel | options): authentication gate + CORS + core/plugin/product routing;
 *   static assets are served through an injected `StaticServePort` (built by the composition root).
 *
 * The node:http listener / Web Request-Response adapter and static asset serving live in `@helmx/hub-http`.
 */
export {
  createHubHandler,
  type HubHandlerOptions,
  type KernelHttpTarget,
  type ProductRouteContext,
  type ProductRouteHandler,
  type StaticServePort,
} from './hub.js'
export type { CoreRoutesTarget, HttpEventHub } from './routes.js'
export { verifyBearerToken, type AuthRoutesTarget, type VerifiedTokenAuth } from './auth-routes.js'
export type { AssetRoutesTarget, ConversationArtifactUploadTarget } from './asset-routes.js'
export type { ConversationRoutesTarget } from './conversation-routes.js'
export type { ModelRoutesTarget } from './model-routes.js'
export type { NodeRoutesTarget } from './node-routes.js'
export type { OmniboxRoutesTarget } from './omnibox-routes.js'
export type { PluginRoutesTarget, PluginRoutesHost, PluginRoutesStash } from './plugin-routes.js'
export type { ProfileRoutesTarget } from './profile-routes.js'
export type { SessionDocRoutesTarget } from './session-doc-routes.js'
export type { ConversationFileContent } from '../runtime/conversation-service.js'
export {
  DEFAULT_MAX_BODY_BYTES,
  jsonOk,
  errorResponse,
  errorToResponse,
  makeJsonRedactor,
  readBinaryBodyWithLimit,
  readJsonBody,
  readJsonValue,
  type JsonRedactor,
} from './http-utils.js'
export { decodeSegment, decodeSegments, PathDecodeError } from './route-match.js'
export { openSse } from './sse.js'
export {
  parseConversationCompactBody,
  parseConversationForkBody,
  parseConversationResetBody,
  parseDetailPagination,
  parseInputBody,
  ValidationError,
} from './validate.js'
