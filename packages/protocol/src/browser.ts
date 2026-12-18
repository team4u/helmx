/**
 * `@helmx/protocol/browser` — browser-safe contract entry.
 *
 * Re-exports only the cross-runtime DTOs, pure helpers and UI contracts that carry
 * no `node:*` and no `@earendil-works/pi-*` dependency, for browser consumers
 * such as `@helmx/web` and `@helmx/plugin-client`.
 */

export * from './conversation.js'
export * from './context-reference.js'
export * from './external-agent-context.js'
export * from './timing.js'
export * from './live-delta.js'
export * from './activity.js'
export * from './ask.js'
export * from './artifact.js'
export * from './assets.js'
export * from './profile-validation.js'
export * from './template-validation.js'
export * from './namespace.js'
export * from './skill-contract.js'
export * from './skill-kits.js'
export * from './env-rpc.js'
export * from './node-connect.js'
export * from './node-forward.js'
export * from './events.js'
export * from './error.js'
export * from './model-errors.js'
export * from './http.js'
export * from './locale.js'
export * from './plugin-dto.js'
export type * from './plugin-manifest.js'
export * from './plugin-build.js'
export * from './doctor-target.js'
export * from './redact.js'
export * from './json-safe.js'
export * from './target-path.js'
export * from './navigation-target.js'
export * from './http-body.js'
export * from './ui.js'
export * from './ui-preferences.js'
export * from './shortcut.js'
export * from './search.js'
export * from './semver.js'
export * from './meta.js'
export * from './utils.js'
export * from './tool-presentation.js'
export * from './template-slots.js'
export * from './schema-builder.js'
export * from './schema-form-contract.js'
export * from './schema-date-range.js'
export * from './core-rpc-routes.js'
export * from './core-rpc-client.js'
export * from './core-input-rules.js'
export {
  NODE_ID_PATTERN,
  NODE_ID_REGEX,
  isValidNodeId,
  isAbsoluteAgentPath,
  sanitizeAgentExecutionInfo,
  sanitizeAgentGateResult,
  agentGateResultMissingError,
} from './agent-exec.js'
