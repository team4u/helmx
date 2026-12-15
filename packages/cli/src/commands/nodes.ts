/** Compute node management commands: list / endpoints / dirs / issue / remove / upgrade / forward*. */
import {
  NODE_CORE_OPERATIONS,
  formatHubListenSummary,
  isPlainObject,
  isValidForwardId,
  type HubAccessInfo,
  type NodeAutoUpgradeStatus,
  type NodeConnectGuide,
  type NodeDirectoryListing,
  type NodeForwardSession,
  type NodeInfo,
  type NodeIssuedToken,
  type NodeUpgradeCheckResult,
  type NodeUpgradeResult,
} from '@helmx/protocol'
import { flagValue, type FlagSpec } from '../args.js'
import { CliError } from '../errors.js'
import type { Io } from '../options.js'
import { formatTableHuman, printTableColumns, printText } from '../output.js'
import { runWithSignalAbort, type StreamRunResult } from '../stream.js'
import { commandsFromOperations, requestCoreRoute } from './from-operations.js'
import { schemaFlag } from './schema-flag-overrides.js'
import type { CommandContext, CommandSpec } from './shared.js'
import { assertArrayResponse, assertNoExtraPositionals, errMessage, printResult, requirePositional } from './shared.js'

const formatGiB = (bytes: number): string => {
  const gib = bytes / 1024 ** 3
  return gib >= 10 ? `${Math.round(gib)}G` : `${gib.toFixed(1)}G`
}

function formatNodeHealth(node: NodeInfo): string {
  if (!node.online) return '-'
  const h = node.health
  if (!h) return 'ok'
  const parts: string[] = []
  if (Array.isArray(h.loadAvg) && Number.isFinite(h.loadAvg[0])) parts.push(`load ${h.loadAvg[0].toFixed(2)}`)
  if (Number.isFinite(h.memTotalBytes) && h.memTotalBytes > 0 && Number.isFinite(h.memFreeBytes)) {
    parts.push(`mem ${formatGiB(Math.max(0, h.memTotalBytes - h.memFreeBytes))}/${formatGiB(h.memTotalBytes)}`)
  }
  if (typeof h.diskTotalBytes === 'number' && h.diskTotalBytes > 0 && typeof h.diskFreeBytes === 'number') {
    parts.push(`disk ${formatGiB(Math.max(0, h.diskTotalBytes - h.diskFreeBytes))}/${formatGiB(h.diskTotalBytes)}`)
  }
  return parts.length > 0 ? parts.join(' | ') : 'ok'
}

const GUIDE_STRING_KEYS = ['hubUrl', 'installCommand', 'oneLineCommand', 'connectCommand', 'startDaemonCommand', 'serviceInstallCommand', 'doctorCommand'] as const

function printIssuedToken(io: Io, issued: NodeIssuedToken): void {
  const guide = issued.connectGuide as unknown as Record<string, unknown>
  if (!isPlainObject(guide) || typeof guide['loopbackWarning'] !== 'boolean' || GUIDE_STRING_KEYS.some((k) => typeof guide[k] !== 'string')) {
    throw new CliError('Hub issue response is missing a valid connectGuide', 'invalid_response')
  }
  const g = issued.connectGuide as NodeConnectGuide
  const primaryKey = g.hubUrl.replace(/\/+$/, '').toLowerCase()
  const otherUrls = (issued.hubAccess?.endpoints ?? []).filter(
    (ep) => ep.kind !== 'loopback' && ep.url.replace(/\/+$/, '').toLowerCase() !== primaryKey,
  )
  const lines = [
    `Access token for node ${issued.nodeId} (shown once; server only stores its digest):`, '', `  ${issued.token}`, '',
    'Install on the managed machine (first time only, requires Node.js >= 24.12):', `  ${g.installCommand}`, '',
    'Enroll and install as a boot-start OS service (recommended):', `  ${g.serviceInstallCommand}`,
    '  (Linux headless servers: service install attempts to enable lingering automatically; if warned, run "sudo loginctl enable-linger <user>")', '',
    'Or start as a background daemon only (no OS service):', `  ${g.oneLineCommand}`,
  ]
  if (otherUrls.length > 0) {
    const maxLen = Math.max(...otherUrls.map((ep) => ep.url.length))
    lines.push(
      '',
      issued.hubAccess ? `Other reachable Hub URLs (listening on ${formatHubListenSummary(issued.hubAccess)}):` : 'Other reachable Hub URLs:',
      ...otherUrls.map((ep) => `  ${ep.url.padEnd(maxLen + 2)}(${ep.interface ? `${ep.kind}, ${ep.interface}` : ep.kind})`),
    )
  }
  lines.push('', 'Optional diagnostics on the managed machine:', `  ${g.doctorCommand.padEnd(27)}# verify identity permissions and Hub reachability`)
  if (g.loopbackWarning) {
    lines.push(
      '',
      `Warning: ${g.hubUrl} is a loopback address and is unreachable from remote machines.`,
      'Replace --hub with a reachable Hub URL (e.g. start the Hub with HELMX_HOST=0.0.0.0 or front it with a TLS reverse proxy).',
    )
  }
  printText(io, lines.join('\n'))
}

const NODE_UPGRADE_SPEC = NODE_CORE_OPERATIONS.find((op) => op.key === 'nodes.upgrade')!
const UPGRADE_FLAGS: readonly FlagSpec[] = [
  { name: 'check', type: 'boolean', help: 'check for available updates only (mutually exclusive with --version/--force)' },
  schemaFlag(NODE_UPGRADE_SPEC, 'version', { help: 'target version (strict SemVer, optional v prefix; defaults to latest)' }),
  schemaFlag(NODE_UPGRADE_SPEC, 'registry', { help: 'npm registry URL (http/https)' }),
  schemaFlag(NODE_UPGRADE_SPEC, 'force', { help: 'force upgrade (ignore canary quarantine; mutually exclusive with --check)' }),
  { name: 'current', type: 'boolean', help: 'read HELMX_NODE_ID as the target node' },
]

function resolveNodeTarget(flags: Map<string, unknown>, positionalId: string | undefined, env: NodeJS.ProcessEnv): string {
  const current = flags.get('current') === true
  if (positionalId !== undefined && current) throw new CliError('nodeId and --current are mutually exclusive', 'invalid_flag_value')
  if (positionalId !== undefined) {
    if (positionalId.trim() === '') throw new CliError('nodeId must be a non-empty node ID', 'invalid_id')
    return positionalId
  }
  if (current) {
    const raw = env['HELMX_NODE_ID']
    if (!raw?.trim()) throw new CliError('--current requires HELMX_NODE_ID to be set', 'current_node_missing')
    return raw.trim()
  }
  throw new CliError('missing node target: provide <nodeId> or --current (reads HELMX_NODE_ID)', 'missing_node_target')
}

function parseEndpoint(raw: string, what: string, allowBarePort: boolean): { host?: string; port: number } {
  const trimmed = raw.trim()
  if (!trimmed) throw new CliError(`${what} must be in host:port format (e.g. 127.0.0.1:8080)`, 'invalid_flag_value')
  let host: string | undefined
  let portText: string
  const bracket = trimmed.match(/^\[(.+)\]:(\d+)$/)
  if (bracket) {
    host = bracket[1]
    portText = bracket[2]!
  } else {
    const lastColon = trimmed.lastIndexOf(':')
    if (lastColon === -1) {
      if (!allowBarePort) throw new CliError(`${what} must be in host:port format (e.g. 127.0.0.1:8080)`, 'invalid_flag_value')
      if (!/^\d+$/.test(trimmed)) throw new CliError(`${what} must be a port number or host:port`, 'invalid_flag_value')
      portText = trimmed
    } else {
      host = trimmed.slice(0, lastColon)
      portText = trimmed.slice(lastColon + 1)
      if (!host || !portText || !/^\d+$/.test(portText)) {
        throw new CliError(`${what} must be in host:port format (e.g. 127.0.0.1:8080; use [::1]:8080 for IPv6)`, 'invalid_flag_value')
      }
    }
  }
  const port = Number(portText)
  if (port < 1 || port > 65535) throw new CliError(`${what} port must be in 1..65535`, 'invalid_flag_value')
  return host !== undefined ? { host, port } : { port }
}

async function runNodesUpgrade(ctx: CommandContext): Promise<void> {
  assertNoExtraPositionals(ctx.positionals, 1)
  const nodeId = resolveNodeTarget(ctx.flags, ctx.positionals[0], ctx.env)
  const check = ctx.flags.get('check') === true
  const version = flagValue<string>(ctx.flags, 'version')
  const registryUrl = flagValue<string>(ctx.flags, 'registry')
  const force = ctx.flags.get('force') === true
  if (check && version !== undefined) throw new CliError('--check and --version are mutually exclusive', 'invalid_flag_value')
  if (check && force) throw new CliError('--check and --force are mutually exclusive', 'invalid_flag_value')
  const hub = await ctx.hub()
  if (check) {
    const checked = await requestCoreRoute<NodeUpgradeCheckResult>(hub, 'nodes.upgrade_check', {
      id: nodeId,
      ...(registryUrl !== undefined ? { registryUrl } : {}),
    })
    if (!isPlainObject(checked) || typeof checked.currentVersion !== 'string' || typeof checked.latestVersion !== 'string' || typeof checked.updateAvailable !== 'boolean') {
      throw new CliError('Hub upgrade check response is missing fields (currentVersion/latestVersion/updateAvailable)', 'invalid_response')
    }
    if (ctx.json) return printResult(ctx, checked)
    return printText(
      ctx.io,
      [
        `Node ${nodeId}: current ${checked.currentVersion}, latest ${checked.latestVersion}`,
        checked.updateAvailable ? 'Update available' : 'Up to date',
        ...(checked.blocked ? [`Quarantined version ${checked.blocked.version} (${checked.blocked.reason}, ${checked.blocked.at})`] : []),
      ].join('\n'),
    )
  }
  if (version !== undefined && version.trim() === '') {
    throw new CliError('--version must be a non-empty version (omit to upgrade to latest)', 'invalid_flag_value')
  }
  const upgraded = await requestCoreRoute<NodeUpgradeResult>(
    hub,
    'nodes.upgrade',
    { id: nodeId, ...(version !== undefined ? { targetVersion: version } : {}), ...(registryUrl !== undefined ? { registryUrl } : {}), ...(force ? { force: true } : {}) },
    { timeoutMs: 0 },
  )
  if (!upgraded || typeof upgraded !== 'object' || typeof upgraded.ok !== 'boolean') throw new CliError('Hub upgrade response is invalid', 'invalid_response')
  if (!upgraded.ok) throw new CliError(`node ${nodeId} upgrade did not complete (${upgraded.previousVersion} -> ${upgraded.targetVersion})`, 'node_upgrade_failed')
  if (ctx.json) return printResult(ctx, upgraded)
  if (!upgraded.upgraded) return printText(ctx.io, `Node ${nodeId} does not need an upgrade (current ${upgraded.previousVersion}, target ${upgraded.targetVersion})`)
  printText(ctx.io, [`Node ${nodeId} upgraded: ${upgraded.previousVersion} -> ${upgraded.targetVersion}`, ...(upgraded.pid !== undefined ? [`New daemon pid ${upgraded.pid}`] : [])].join('\n'))
}

const NODE_FORWARD_COMMAND: CommandSpec = {
  path: ['nodes', 'forward'],
  description: 'Foreground Hub-host TCP port forwarding to a node (POST /api/nodes/:id/forward; press Ctrl-C to close)',
  flags: [{ name: 'current', type: 'boolean', help: 'read HELMX_NODE_ID as the target node' }],
  positional: '[<nodeId>] <[listenHost:]listenPort> <[targetHost:]targetPort>',
  async run(ctx: CommandContext) {
    const useCurrent = ctx.flags.get('current') === true
    const first = ctx.positionals[0]
    const explicitNodeId = ctx.positionals.length >= 3 ? first : useCurrent || !first || first.includes(':') || /^\d+$/.test(first) ? undefined : first
    const nodeId = resolveNodeTarget(ctx.flags, explicitNodeId, ctx.env)
    const listenIndex = useCurrent ? 0 : 1
    const listen = parseEndpoint(requirePositional(ctx.positionals, listenIndex, '[listenHost:]listenPort'), '<[listenHost:]listenPort>', true)
    const target = parseEndpoint(requirePositional(ctx.positionals, listenIndex + 1, '[targetHost:]targetPort'), '<[targetHost:]targetPort>', true)
    assertNoExtraPositionals(ctx.positionals, listenIndex + 2)
    const hub = await ctx.hub()
    const forward = await hub.post<NodeForwardSession>(`/api/nodes/${encodeURIComponent(nodeId)}/forward`, {
      listenHost: listen.host ?? '127.0.0.1',
      listenPort: listen.port,
      targetPort: target.port,
      ...(target.host !== undefined ? { targetHost: target.host } : {}),
    })
    if (!forward || typeof forward !== 'object' || typeof forward.forwardId !== 'string') {
      throw new CliError('Hub forward create response is missing forwardId', 'invalid_response')
    }
    let hubStopped = false
    let cleanupError: unknown
    if (!ctx.json) {
      printText(
        ctx.io,
        `Forwarding established on Hub host (${hub.baseUrl}): ${forward.listenHost}:${forward.listenPort} -> node ${nodeId} ${target.host ?? '127.0.0.1'}:${target.port}\nPress Ctrl-C to exit and close forwarding.`,
      )
    }
    let outcome: StreamRunResult
    try {
      outcome = await runWithSignalAbort(
        (stream) =>
          hub.streamNdjson('GET', `/api/nodes/forward/${encodeURIComponent(forward.forwardId)}/events`, {
            signal: stream.signal,
            onLine: (value: unknown) => {
              const ev = value as { type?: string; count?: number; message?: string }
              if (ev?.type !== 'connection' && ev?.type !== 'error' && ev?.type !== 'stopped') return
              if (ev.type === 'stopped') hubStopped = true
              if (ctx.json) ctx.io.out(`${JSON.stringify(value)}\n`)
              else if (ev.type === 'connection') printText(ctx.io, `Connection established (active ${ev.count ?? 0})`)
              else if (ev.type === 'error') printText(ctx.io, `Forwarding error: ${ev.message ?? 'unknown'}`)
              else printText(ctx.io, 'Hub stopped forwarding')
            },
          }),
        { swallowOnlyOnSignal: true },
      )
    } finally {
      try {
        await requestCoreRoute(hub, 'nodes.forward_stop', { id: forward.forwardId }).catch((err: unknown) => {
          if (err instanceof CliError && err.code === 'not_found') return
          throw err
        })
      } catch (err) {
        cleanupError = err
      }
    }
    if (cleanupError !== undefined) throw new CliError(`forwarding ended, but cleanup failed: ${errMessage(cleanupError)}`, 'forward_cleanup_failed')
    if (!outcome.cancelled && !hubStopped) throw new CliError('forwarding event stream ended (Hub may have stopped forwarding)', 'forward_stream_ended')
  },
}

const assertValidForwardId = (input: Record<string, unknown>): void => {
  if (!isValidForwardId(input['id'])) throw new CliError('forwardId must be in fwd-<uuid> format', 'invalid_id')
}

export function nodesCommands(): CommandSpec[] {
  return commandsFromOperations(NODE_CORE_OPERATIONS, {
    validateInput: { 'nodes.forward_inspect': assertValidForwardId, 'nodes.forward_stop': assertValidForwardId },
    validateResponse: {
      'nodes.list': (v) => assertArrayResponse(v, 'Hub node list must be an array'),
      'nodes.endpoints': (v) => {
        if (!isPlainObject(v) || typeof v['listenHost'] !== 'string' || typeof v['listenPort'] !== 'number' || !Array.isArray(v['endpoints'])) {
          throw new CliError('Hub endpoints response is invalid', 'invalid_response')
        }
      },
      'nodes.dirs': (v) => {
        if (!isPlainObject(v) || typeof v['nodeId'] !== 'string' || typeof v['path'] !== 'string' || (v['parent'] !== null && typeof v['parent'] !== 'string') || !Array.isArray(v['entries']) || typeof v['truncated'] !== 'boolean') {
          throw new CliError('Hub directory listing response is invalid', 'invalid_response')
        }
      },
      'nodes.issue': (v, input) => {
        const issued = v as Partial<NodeIssuedToken> | null | undefined
        if (!issued || typeof issued !== 'object' || issued.nodeId !== input['nodeId'] || typeof issued.token !== 'string' || !issued.token.startsWith(`${String(input['nodeId'])}:`)) {
          throw new CliError('Hub issue response is missing a valid node token', 'invalid_response')
        }
      },
      'nodes.forwards': (v) => assertArrayResponse(v, 'Hub forward list must be an array'),
      'nodes.auto_upgrade_retry': (v) => {
        const au = isPlainObject(v) && v['ok'] === true && isPlainObject(v['autoUpgrade']) ? v['autoUpgrade'] : undefined
        if (!au || typeof au['status'] !== 'string' || typeof au['targetVersion'] !== 'string') {
          throw new CliError('Hub auto-upgrade retry response is invalid', 'invalid_response')
        }
      },
    },
    formatHuman: {
      'nodes.list': formatTableHuman<NodeInfo>([
        { label: 'id', value: (n) => n.id },
        { label: 'kind', value: (n) => n.kind },
        { label: 'online', value: (n) => String(n.online) },
        { label: 'version', value: (n) => n.version ?? '' },
        { label: 'hostname', value: (n) => n.hostname ?? '' },
        { label: 'platform', value: (n) => n.platform ?? '' },
        { label: 'health', value: formatNodeHealth },
      ]),
      'nodes.endpoints': (ctx, result) => {
        const info = result as HubAccessInfo
        printText(ctx.io, `Listening on ${formatHubListenSummary(info)}${info.loopbackOnly ? ' (loopback only)' : ''}`)
        printTableColumns(ctx.io, info.endpoints, [
          { label: 'url', value: (ep) => ep.url },
          { label: 'kind', value: (ep) => ep.kind },
          { label: 'interface', value: (ep) => ep.interface ?? '' },
          { label: 'host', value: (ep) => ep.host },
        ])
      },
      'nodes.dirs': (ctx, result, input) => {
        const listing = result as NodeDirectoryListing
        printText(ctx.io, `${listing.nodeId}:${listing.path}${listing.truncated ? ' (truncated)' : ''}`)
        if (listing.entries.length === 0) printText(ctx.io, input['includeFiles'] === true ? '  (empty)' : '  (no subdirectories)')
        else for (const e of listing.entries) printText(ctx.io, `  ${e.name}${e.kind === 'file' ? '' : '/'}${e.isSymlink ? ' @' : ''}`)
      },
      'nodes.issue': (ctx, result) => printIssuedToken(ctx.io, result as NodeIssuedToken),
      'nodes.auto_upgrade_retry': (ctx, result, input) => {
        const s = (result as { autoUpgrade: NodeAutoUpgradeStatus }).autoUpgrade
        printText(ctx.io, [`Node ${String(input['id'])} auto-upgrade retry: ${s.status} (target ${s.targetVersion})`, ...(s.reason ? [s.reason] : [])].join('\n'))
      },
      'nodes.forwards': formatTableHuman<NodeForwardSession>([
        { label: 'forwardId', value: (f) => f.forwardId },
        { label: 'node', value: (f) => f.nodeId },
        { label: 'listen', value: (f) => f.listenHost },
        { label: 'port', value: (f) => String(f.listenPort) },
        { label: 'target', value: (f) => f.targetHost },
        { label: 'port', value: (f) => String(f.targetPort) },
        { label: 'active', value: (f) => String(f.activeConnections) },
      ]),
      'nodes.forward_inspect': (ctx, result) => {
        const f = result as NodeForwardSession
        printText(
          ctx.io,
          [
            `Forward ${f.forwardId}`,
            `Listening ${f.listenHost}:${f.listenPort} -> node ${f.nodeId} ${f.targetHost}:${f.targetPort}`,
            `Active connections ${f.activeConnections} (total ${f.totalConnections})`,
            ...(f.lastError !== undefined ? [`Last error ${f.lastError}`] : []),
          ].join('\n'),
        )
      },
    },
    customHandlers: {
      'nodes upgrade': { description: 'Check or execute a node upgrade (GET/POST /api/nodes/:id/upgrade)', flags: UPGRADE_FLAGS, positional: '[<nodeId>]', run: runNodesUpgrade },
    },
    extraCommands: [NODE_FORWARD_COMMAND],
  })
}
