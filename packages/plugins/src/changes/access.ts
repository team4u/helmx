import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
import {
  HelmxError, boundWorkspaceFileRef, computeCrossOsPosixRelative, pathRulesForShape, targetPathShape,
  workspaceBinding, workspaceRootRef, type HelmxPluginContext,
} from '@helmx/protocol'
import { TERMINAL_WORKSPACE_RESOLVER_CAPABILITY_ID, type TerminalWorkspaceResolverCapability } from '../contracts.js'
import { parseNameStatusZ, parseNumstatZ, parsePorcelainV2Z, validateRelativeGitPath } from '../git-diff/git-diff-parser.js'
import type { GitDiffNodePorts } from '../git-diff/git-diff-probe.js'

function terminalWorkspace(ctx: HelmxPluginContext, terminalId: string) {
  for (const { pluginId, impl } of ctx.consume<TerminalWorkspaceResolverCapability>(TERMINAL_WORKSPACE_RESOLVER_CAPABILITY_ID)) {
    const terminal = impl.resolveWorkspace(terminalId)
    if (!terminal) continue
    ctx.host.assertResourceAccess([{ provider: pluginId, kind: 'terminal', id: terminal.id }], 'read')
    return { ...terminal, impl }
  }
  throw new HelmxError('not_found', `Terminal '${terminalId}' was not found or has no working directory configured`, 404, { terminalId })
}

function workspaceSource(ctx: HelmxPluginContext, terminalId: string | undefined, conversationId?: number) {
  if (terminalId) {
    const terminal = terminalWorkspace(ctx, terminalId)
    return { location: terminal, current() {
      const current = terminalWorkspace(ctx, terminalId)
      if (current.impl !== terminal.impl || current.id !== terminal.id) throw changed()
      return current
    } }
  }
  if (conversationId === undefined || !Number.isSafeInteger(conversationId) || conversationId < 1) {
    throw new HelmxError('validation_error', 'Provide a positive conversationId, terminalId or --current', 400)
  }
  const assertRead = ctx.host.guardConversationAccess(conversationId, 'read')
  const location = ctx.host.getConversation(conversationId)
  if (!location.cwd?.trim()) throw new HelmxError('validation_error', `Conversation ${conversationId} has no working directory configured`, 400, { conversationId })
  return { location, current() {
    assertRead()
    return ctx.host.getConversation(conversationId)
  } }
}

const changed = () => new HelmxError('workspace_changed', 'Workspace changed. Inspect again.', 409)

export function guardWorkspace(ctx: HelmxPluginContext, terminalId: string | undefined, conversationId?: number) {
  const source = workspaceSource(ctx, terminalId?.trim(), conversationId)
  const { nodeId = 'local', cwd } = source.location
  const binding = workspaceBinding(source.location)
  const root = workspaceRootRef(binding)
  const check = () => {
    if (workspaceBinding(source.current()) !== binding) throw changed()
    ctx.host.assertResourceAccess([{ provider: 'core:nodes', kind: 'node', id: nodeId }], 'read')
    ctx.host.assertResourceAccess([root], 'read')
  }
  check()
  return { nodeId, cwd, binding, root, check }
}

// dirtyFileCount includes tracked changes outside the selected commit or diff range.
function collectStatusPaths(output: string, paths: Set<string>) {
  const records = output.split('\0').values()
  for (const record of records) {
    if (record.startsWith('? ')) paths.add(record.slice(2))
    const fields = record.startsWith('1 ') ? 8 : record.startsWith('2 ') ? 9 : record.startsWith('u ') ? 10 : 0
    if (!fields) continue
    paths.add(record.split(' ').slice(fields).join(' '))
    if (record.startsWith('2 ')) paths.add(records.next().value ?? '')
  }
}

/** Git reports paths relative to its own root, even when the selected workspace is a subdirectory. */
export function guardGitProbe(ctx: HelmxPluginContext, ports: GitDiffNodePorts, source: ReturnType<typeof guardWorkspace>,
  repoRoot: string, file?: { filePath: string; oldPath?: string }) {
  const { nodeId, cwd } = source
  const binding = workspaceBinding({ nodeId, cwd: repoRoot })
  const root = workspaceRootRef(binding)
  const shape = targetPathShape(repoRoot)!
  const rules = pathRulesForShape(shape)
  const checkFile = (path: string) => {
    ctx.host.assertResourceAccess([boundWorkspaceFileRef(binding, path), root], 'read')
    if (binding === source.binding) return
    const relative = computeCrossOsPosixRelative(cwd, rules.join(repoRoot, path), shape)
    if (relative) ctx.host.assertResourceAccess([boundWorkspaceFileRef(source.binding, relative), source.root], 'read')
  }
  const requested = new Set<string>()
  if (file) {
    requested.add(validateRelativeGitPath(file.filePath))
    if (file.oldPath !== undefined) requested.add(validateRelativeGitPath(file.oldPath, 'oldPath'))
  }
  const check = () => {
    source.check()
    if (binding !== source.binding) ctx.host.assertResourceAccess([root], 'read')
    for (const path of requested) checkFile(path)
  }
  check()

  // Check the probe's paths before the 500-file cutoff. The totals cover the entire set.
  const paths = new Set<string>()
  let untrackedPath: string | undefined
  async function checkUntracked(path: string) {
    const result = await ports.executionEnv(nodeId, repoRoot).canonicalPath(rules.join(repoRoot, path), BACKGROUND_CONTEXT)
    if (!result.ok) throw changed()
    const relative = computeCrossOsPosixRelative(repoRoot, result.value, shape)
    if (relative) checkFile(relative)
    return result.value
  }
  const guarded: GitDiffNodePorts = {
    ...ports,
    async exec(node, dir, args, options) {
      check()
      const result = await ports.exec(node, dir, ['git', '--literal-pathspecs', ...args.slice(1)], options)
      check()
      if (!result.ok) return result
      const flags = args.slice(0, args.includes('--') ? args.indexOf('--') : args.length)
      if (flags.includes('--porcelain=v2')) {
        if (!file) collectStatusPaths(result.output, paths)
        else if (parsePorcelainV2Z(result.output).untrackedPaths.includes(file.filePath)) {
          untrackedPath = await checkUntracked(file.filePath)
        }
      }
      const entries = flags.includes('--name-status') ? parseNameStatusZ(result.output) : flags.includes('--numstat') ? parseNumstatZ(result.output) : []
      for (const { path, oldPath } of entries) {
        // Even a literal Git pathspec can name a directory. Never send a multi-file patch for it.
        if (file && (!requested.has(path) || (oldPath && !requested.has(oldPath)))) {
          throw new HelmxError('validation_error', 'Expected an exact changed file path', 400)
        }
        paths.add(path)
        if (oldPath) paths.add(oldPath)
      }
      return result
    },
  }
  return {
    ports: guarded,
    async finish() {
      if (file && untrackedPath !== undefined && await checkUntracked(file.filePath) !== untrackedPath) throw changed()
      check()
      for (const path of paths) checkFile(path)
    },
  }
}
