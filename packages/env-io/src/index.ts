/**
 * @helmx/env-io: shared execution I/O primitives used by `@helmx/kernel`, `@helmx/node`, and
 * `@helmx/plugin-build`, plus the shared self-update engine under `update/` (npm registry
 * access, immutable release staging, atomic state records, and the update transaction), the
 * cross-process control channel (`control.ts`), and OS startup service management
 * (`os-service.ts`) — all re-exported from this root.
 *
 * `@helmx/protocol` keeps only serializable RPC shapes (`NodePathUsage`, etc.); actual filesystem
 * and procfs access, case-aware environment variable primitives, host shell probing, atomic
 * file writes with contextual safe reads (`FileNotFoundError` / `FileParseError`) and path-keyed
 * in-process / cross-process file locks, the locked JSON config file mechanism (`JsonConfigFile`:
 * in-lock read / read-modify-write over `atomicWriteJson`, plus a process-wide write generation for
 * derived caches), and the tolerant directory scanner (entries whose
 * metadata cannot be read are skipped) live here so the Hub host, the remote node daemon, and the
 * plugin compiler share a single implementation.
 *
 * Plugin loading primitives shared by the Hub host (`@helmx/kernel`) and the external plugin
 * management implementation (`@helmx/plugin-build`) also live here because neither may depend on
 * the other: the process-wide backend TypeScript module loader (one ref-counted hook instance)
 * and the prebuilt `dist-client/` directory reader.
 */
export * from './atomic-write.js'
export * from './bounded-file-reader.js'
export * from './file-io.js'
export * from './file-lock.js'
export * from './json-config-file.js'
export * from './plugin-ts-loader.js'
export * from './prebuilt-client-dir.js'
export * from './path-usage.js'
export * from './node-path-usage-io.js'
export * from './process-env.js'
export * from './shell-config.js'
export * from './node-shell-config-io.js'
export * from './control.js'
export * from './os-service.js'
export * from './process-utils.js'
export * from './dir-scan.js'
export * from './tree-scan.js'
export * from './keyed-mutex.js'
export {
  buildSafeContentDisposition,
  isInlineSafeMime,
  sniffBinaryMime,
  type SniffedBinaryMime,
} from '@helmx/protocol'
export * from './path-containment.js'
export * from './pipe-framing.js'
export * from './ws-keepalive.js'
export * from './text-edit.js'
export * from './update/index.js'
// NOTE: `hub-payload.ts` (tarball unpacking + payload staging + update-ready state, tar-dependent)
// is exported ONLY via the './hub-payload' subpath so the node daemon bundle keeps `tar` out of its
// closure (its only external runtime dependencies are `birpc` and `ws`).