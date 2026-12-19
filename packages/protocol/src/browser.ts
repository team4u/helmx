/**
 * `@helmx/protocol/browser` — browser-safe contract entry.
 *
 * Re-exports only the cross-runtime DTOs, pure helpers and UI contracts that carry
 * no `node:*` and no `@earendil-works/pi-*` dependency, for browser consumers
 * such as `@helmx/web` and `@helmx/plugin-client`.
 */

export * from './shared-exports.js'
export * from './plugin-dto.js'
export type * from './plugin-manifest.js'
