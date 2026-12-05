/**
 * Barrel for the built-in kernel tools: implementations are split by responsibility under `./tools/`
 * (one module per tool family, each documented in place); this file is the import path shared by `runtime.ts`,
 * `spawn.ts`, `runtime-agent-spawn.ts`, `tool-registry.ts`, `node-manager/remote-exec.ts`, `runtime-services.ts`,
 * `@helmx/kernel/testing`, and tests. Remote guards (`tools/guards.ts`) fail explicitly with `node_offline`
 * (the execution substrate is always injected; nothing ever falls back silently to Hub-local disk).
 *
 * File path contract (`read` / `write` / `edit`, aligned with `pi`): conversation `cwd` is only used as
 * the base for relative paths; absolute paths and `../` parent traversals are always permitted (matching
 * `bash` privileges, without a cwd sandbox — permissions are enforced by the OS). `timeoutMs` must be
 * a positive finite integer `<= MAX_TIMEOUT_MS`; invalid values reject explicitly with `invalid_timeout`.
 * `SecretStash` redaction runs across the full aggregated text (concatenate first, then redact so split
 * secrets across chunks still match completely) and never reverses redaction.
 */
export { resolveTargetPath } from './tools/target-path.js'
export { runShell, runGate, createBashTool, MAX_TIMEOUT_MS } from './tools/shell-exec.js'
export { buildToolEnv, buildManagedEnv, executionScopeHash } from './tools/managed-env.js'
export { createReadTool } from './tools/read-tool.js'
export { createWriteTool, createEditTool } from './tools/file-ops.js'
export {
  createRegisterArtifactTool,
  createReadArtifactTool,
  readArtifactBytesFromHandle,
  type ArtifactReadHandle,
} from './tools/artifact-tools.js'
export {
  ASK_USER_OWNER_ID,
  ASK_USER_PROMPT_SNIPPET,
  ASK_USER_TOOL_NAME,
  createAskUserTool,
} from './tools/ask-tools.js'
export { createLoadSkillTool } from './tools/skill-tools.js'
// Shape detection and pure lexical helpers live in `@helmx/protocol` (browser-safe, shared by kernel and
// `@helmx/plugins`); re-exported for the relative imports above.
export { isAbsoluteTargetPath, targetPathShape } from '@helmx/protocol'
