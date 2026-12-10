/**
 * `@helmx/hub-http`: Hub HTTP transport boundary (Web Standard `Request` -> `Response`) and node adapter.
 *
 * - `createHubHandler(kernel | options)`: Bearer gate + CORS + `503 hub_starting` + core/plugin/product routing
 *   (domain routes under `routes.ts`, shared matcher/validation/auth/process-auth primitives); static assets are
 *   served through an injected `StaticServePort`.
 * - `startHub(options)`: node:http listener (defaults to 3202 / 127.0.0.1; tests should pass `port: 0`) wrapping
 *   `createHubHandler`; attaches the `/ws/node` and node tunnel gateways through the kernel's EnvFabric
 *   `control` port (`nodeControl.attach`) when the kernel exposes one, and hosts `webDistDir` static assets.
 * - `createStaticServe(dir)`: path-contained static file server (SPA fallback + on-demand cached gzip).
 *
 * - SSE event streams: the kernel's `EventHub` / `SessionDocEventHub` expose transport-neutral stream ports
 *   (`openStream(sink, resume?)`); `sse.ts` is the only place that frames SSE bytes, sets response headers, runs the idle
 *   keepalive, binds `Request.signal` abort and enforces stream byte budgets (`HubHandlerOptions.sse` tunes the budgets).
 *
 * The kernel runtime structurally satisfies the `*RoutesTarget` ports below; this package is its only
 * consumer of those ports and never reaches into kernel state beyond the public `@helmx/kernel` API
 * (event bus state, snapshot/replay windows and validation stay in the kernel).
 */
export {
  createHubHandler,
  type HubHandlerOptions,
  type KernelHttpTarget,
  type ProductRouteContext,
  type ProductRouteHandler,
  type StaticServePort,
} from './hub.js'
export { handleApi, parseEventResumeQuery, type CoreRoutesTarget, type HandleApiOptions, type HttpEventHub } from './routes.js'
export { verifyBearerToken, type AuthRoutesTarget, type VerifiedTokenAuth } from './auth-routes.js'
export {
  handleArtifactsDomain,
  handleSkillsDomain,
  type AssetRoutesTarget,
  type ConversationArtifactUploadTarget,
} from './asset-routes.js'
export {
  handleAsksDomain,
  handleConversationsDomain,
  handleSearchDomain,
  type ConversationRoutesTarget,
} from './conversation-routes.js'
export { createCoreOperationRouter, type CoreOperationHttpHandlerContext } from './core-operation-router.js'
export {
  handleCredentialsDomain,
  handleModelsDomain,
  handleProvidersDomain,
  type ModelRoutesTarget,
} from './model-routes.js'
export { handleEnvExecDomain, handleNodeDomain, type NodeRoutesTarget } from './node-routes.js'
export { handleOmniboxDomain, type OmniboxRoutesTarget } from './omnibox-routes.js'
export {
  handleActionsDomain,
  handlePluginsDomain,
  PLUGIN_ROUTE_JSON_REDACT_MAX_BYTES,
  type PluginRoutesHost,
  type PluginRoutesTarget,
  type PluginRoutesStash,
} from './plugin-routes.js'
export {
  handleMcpDomain,
  MCP_DIRECT_TOOL_LIMIT,
  MCP_META_TOOL_NAME,
  type McpRoutesTarget,
} from './mcp.js'
export {
  assertProcessAuth,
  assertProcessRequestAuth,
  assertScopedProcessActionAllowed,
  isActionAllowedByProcessScope,
  isScopedProcessToken,
} from './process-auth.js'
export { handleProfilesDomain, type ProfileRoutesTarget } from './profile-routes.js'
export { handlePreferencesDomain, type PreferenceRoutesTarget } from './preference-routes.js'
export {
  DEFAULT_KEEPALIVE_MS,
  DEFAULT_MAX_PENDING_BYTES,
  SseStreamController,
  encodeSseFrame,
  eventStreamResponse,
  type SseTransportOptions,
} from './sse.js'
export { handleTemplatesDomain, type TemplateRoutesTarget } from './template-routes.js'
export { handleSessionDocsDomain, type SessionDocRoutesTarget } from './session-doc-routes.js'
export {
  DEFAULT_MAX_BODY_BYTES,
  isStrictSameOriginAllowed,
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
export {
  startHub,
  writeWebResponse,
  type StartHubOptions,
  type HubHandle,
  type NodeServerKernelTarget,
} from './node-server.js'
export {
  attachPluginChannelGateway,
  isWsOriginAllowed,
  PLUGIN_WS_FIRST_FRAME_MAX_BYTES,
  PLUGIN_WS_FIRST_FRAME_TIMEOUT_MS,
  type PluginChannelGatewayHandle,
  type PluginChannelGatewayOptions,
  type PluginChannelGatewayTarget,
} from './ws-plugin-gateway.js'
export { createStaticServe, StaticServe } from './static.js'
