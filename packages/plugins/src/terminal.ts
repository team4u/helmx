/**
 * `builtin:terminal`: persistent cross-node interactive Web terminals backed by
 * per-Hub isolated `tmux`/`psmux` control mode over EnvFabric `openPipeProcess`
 * and transport-neutral `ctx.channel`.
 */
import { existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  HELMX_CONTEXT_RESOLVER_CAPABILITY_ID,
  HELMX_SEARCH_CAPABILITY_ID,
  HelmxError,
  NODE_DETAIL_SECTION_SLOT,
  type ConversationSummary,
  type HelmxPluginContext,
  type PluginActionContext,
  type PluginContextResolver,
  type PluginDefinition,
  type PluginSearchItem,
  type PluginSearchProvider,
  type Profile,
} from '@helmx/protocol'
import { loadManagedSkillAsset, resolvePluginClientAssets } from './asset-paths.js'
import { createWorkspaceFileCache, posixBasename, rankWorkspaceFiles, scanWorkspaceFiles, workspaceFileIcon } from './mentions/workspace-files.js'
import { compactOneLine, descendingSuggestScore, normalizeSearchLimit, rankSearchCandidates } from './search-utils.js'
import { TERMINAL_WORKSPACE_RESOLVER_CAPABILITY_ID, type TerminalWorkspaceResolverCapability } from './contracts.js'
import { getConversationOrUndefined } from './shared-helpers.js'
import { MAX_TERMINAL_ATTACHMENT_BYTES, TERMINAL_ATTACHMENT_ROUTE_PATH, TerminalAttachmentStore, readAttachmentUploadStreamWithLimit } from './terminal/attachments.js'
import { TerminalManager, type TerminalExecResult, type TerminalNodeDescriptor, type TerminalPipeProvider } from './terminal/actor.js'
import * as C from './terminal/contracts.js'
import type {
  CreateTerminalInput,
  DuplicateTerminalInput,
  PresetSaveInput,
  ReadTerminalInput,
  SendTerminalInput,
  TerminalChannelGrantedScope,
  TerminalClearResult,
  TerminalCompletionItem,
  TerminalIdentityDoc,
  TerminalLaunchDoc,
  TerminalPreferencesDoc,
  TerminalPreferencesSaveInput,
  TerminalPublicPreset,
  TerminalPresetModelsResult,
  TerminalPresetsDoc,
  TerminalProbeNodeResult,
  TerminalPruneExitedResult,
  TerminalReadResult,
  TerminalRecentWorkspaceItem,
  TerminalRecentWorkspaceSource,
  TerminalRecentWorkspacesResult,
  TerminalSessionsDoc,
  TerminalSummaryDoc,
  TerminalViewItem,
  TerminalWaitResult,
  TerminalWorkspaceFileItem,
  WaitTerminalInput,
} from './terminal/contracts.js'
import { applyPreferencesSave, extractTerminalFolderName, filterTerminalsByScope, normalizePreferencesDoc, normalizeWorkspaceCwd, type TerminalScopeGuardContext } from './terminal/presets.js'
import { streamTerminalPreview, TERMINAL_PREVIEW_ROUTE } from './terminal/preview-stream.js'
import { TERMINAL_SHORTCUTS } from './terminal/shortcuts.js'
import { clampCols, clampRows } from './terminal/tmux-commands.js'

export * from './terminal/contracts.js'

const TERMINAL_XTERM_NPM_SPECS = ['@xterm/xterm', '@xterm/addon-fit', '@xterm/addon-search', '@xterm/addon-web-links', '@xterm/addon-webgl'] as const
const MAX_EXEC_OUTPUT_BYTES = 2 * 1024 * 1024
const MAX_DIAGNOSTIC_LOG_READ_BYTES = 256 * 1024
const DEFAULT_DIAGNOSTIC_LOG_TAIL_BYTES = 4096

const PROPAGATED_EXEC_ERROR_CODES = new Set([
  'node_offline', 'node_draining', 'node_capability_unsupported', 'not_found', 'validation_error',
  'not_supported', 'node_pipe_timeout', 'node_pipe_open_failed', 'node_pipe_closed', 'node_pipe_protocol_error', 'aborted',
])

const defaultExecCwdForPlatform = (nodeId: string, platform: string | undefined): string =>
  platform === 'win32' ? (nodeId === 'local' ? (process.env['SystemRoot'] || 'C:\\') : 'C:\\Windows') : '/'

function resolvePluginsPackageRoot(): string {
  let root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
  for (;;) {
    if (existsSync(join(root, 'node_modules', '@xterm', 'xterm', 'package.json'))) return root
    const parent = dirname(root)
    if (parent === root) break
    root = parent
  }
  throw new HelmxError('terminal_dependency_missing', 'the built-in Terminal plugin frontend @xterm/xterm build dependency is not installed', 500)
}

function buildSourceModeNpmDependencies(): Record<string, string> {
  const pkgRoot = resolvePluginsPackageRoot()
  return Object.fromEntries(TERMINAL_XTERM_NPM_SPECS.map((spec) => [spec, pkgRoot]))
}

const buildTerminalDeepLink = (id: string) => `screen:${C.TERMINAL_PLUGIN_ID}/${C.TERMINAL_SCREEN_ID}?id=${encodeURIComponent(id)}`

function truncateUtf8ToBudget(text: string, maxBytes: number): { content: string; truncated: boolean } {
  if (maxBytes <= 0) return { content: '', truncated: text.length > 0 }
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return { content: text, truncated: false }
  const lines = text.split('\n')
  const kept: string[] = []
  let used = 0
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i]!
    const lineBytes = Buffer.byteLength(line, 'utf8') + (kept.length > 0 ? 1 : 0)
    if (used + lineBytes > maxBytes) {
      if (kept.length === 0) kept.unshift(Buffer.from(line, 'utf8').subarray(0, maxBytes).toString('utf8'))
      break
    }
    kept.unshift(line)
    used += lineBytes
  }
  return { content: kept.join('\n'), truncated: true }
}

function collectBoundedStream(stream: NodeJS.ReadableStream & { readableEnded?: boolean; destroyed?: boolean }) {
  const chunks: Buffer[] = []
  let bytes = 0
  stream.on('data', (chunk: Buffer | Uint8Array | string) => {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    if (bytes < MAX_EXEC_OUTPUT_BYTES) { chunks.push(buf); bytes += buf.length }
  })
  const done: Promise<void> = stream.readableEnded || stream.destroyed
    ? Promise.resolve()
    : new Promise<void>((resolveDone) => {
        let settled = false
        const finish = (): void => {
          if (settled) return
          settled = true
          clearTimeout(drainTimer)
          stream.removeListener('end', finish)
          stream.removeListener('close', finish)
          stream.removeListener('error', finish)
          resolveDone()
        }
        const drainTimer = setTimeout(finish, 1_000)
        drainTimer.unref?.()
        stream.once('end', finish)
        stream.once('close', finish)
        stream.once('error', finish)
      })
  return { done, toString: () => Buffer.concat(chunks).toString('utf8') }
}

export function createHostTerminalPipeProvider(ctx: HelmxPluginContext): TerminalPipeProvider {
  const getNodeInfo = (nodeId: string): TerminalNodeDescriptor | undefined => {
    const listed = ctx.host.nodeIpc.listNodes?.()
    if (listed !== undefined) {
      const match = listed.find((n) => n.id === nodeId)
      if (match !== undefined) {
        return {
          id: match.id,
          online: match.online,
          platform: match.platform ?? ctx.host.nodeIpc.nodePlatform?.(nodeId) ?? (nodeId === 'local' ? process.platform : undefined),
        }
      }
      return nodeId === 'local' ? { id: 'local', online: true, platform: process.platform } : undefined
    }
    if (nodeId === 'local') return { id: 'local', online: true, platform: process.platform }
    const online = ctx.host.nodeIpc.isOnline(nodeId)
    const platform = ctx.host.nodeIpc.nodePlatform?.(nodeId)
    return !online && platform === undefined ? undefined : { id: nodeId, online, platform }
  }

  const exec: TerminalPipeProvider['exec'] = async (nodeId, command, args, options): Promise<TerminalExecResult> => {
    const timeoutMs = Math.max(1_000, Math.min(60_000, options?.timeoutMs ?? 15_000))
    const cwd = options?.cwd ?? defaultExecCwdForPlatform(nodeId, getNodeInfo(nodeId)?.platform)
    let pipe
    try {
      pipe = await ctx.host.openPipeProcess(nodeId, {
        command, args, cwd,
        ...(options?.env !== undefined ? { env: options.env } : {}),
        ...(options?.unsetEnv?.length ? { unsetEnv: options.unsetEnv } : {}),
        detached: options?.detached === true,
        ...(options?.detachable === true ? { detachable: true } : {}),
        timeoutMs,
      })
    } catch (err) {
      if (err instanceof HelmxError && PROPAGATED_EXEC_ERROR_CODES.has(err.code)) throw err
      return { stdout: '', stderr: err instanceof Error ? err.message : String(err), exitCode: 127 }
    }

    const out = collectBoundedStream(pipe.stdout)
    const errStream = collectBoundedStream(pipe.stderr)
    try { pipe.stdin.end() } catch { /* ignore already-ended stdin */ }

    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      try { pipe.kill('SIGKILL') } catch { /* ignore */ }
      pipe.close()
    }, timeoutMs)
    timer.unref?.()

    try {
      const exit = await pipe.exited
      clearTimeout(timer)
      if (!timedOut) await Promise.all([out.done, errStream.done])
      const stderr = errStream.toString()
      return {
        stdout: out.toString(),
        stderr: timedOut ? `${stderr}\ncommand timed out after ${timeoutMs}ms`.trim() : stderr,
        exitCode: timedOut ? null : exit.exitCode,
      }
    } catch (err) {
      clearTimeout(timer)
      const stderr = errStream.toString()
      const msg = err instanceof Error ? err.message : String(err)
      return { stdout: out.toString(), stderr: stderr.length > 0 ? `${stderr}\n${msg}` : msg, exitCode: null }
    }
  }

  return {
    getNodeInfo,
    openPipeProcess: (nodeId, input) => ctx.host.openPipeProcess(nodeId, input),
    exec,
    execEnv: (req, opts) => ctx.host.execEnv({
      command: req.command,
      ...(req.nodeId !== undefined ? { nodeId: req.nodeId } : {}),
      ...(req.cwd !== undefined ? { cwd: req.cwd } : {}),
      ...(req.timeoutMs !== undefined ? { timeoutMs: req.timeoutMs } : {}),
    }, opts),
    canonicalizePath: (nodeId, targetPath) => ctx.host.scopedFs({ nodeId, rootPath: targetPath }).canonicalRoot(),
    readTextFileTail: async (nodeId, dirPath, fileName, maxBytes = DEFAULT_DIAGNOSTIC_LOG_TAIL_BYTES) => {
      try {
        const budget = Math.max(256, Math.min(MAX_DIAGNOSTIC_LOG_READ_BYTES, Math.floor(maxBytes)))
        const { content } = await ctx.host.scopedFs({ nodeId, rootPath: dirPath }).readTextTail(fileName, { maxBytes: budget })
        const trimmed = content.trim()
        return trimmed.length > 0 ? trimmed : undefined
      } catch {
        return undefined
      }
    },
    redactText: (text: string) => (typeof ctx.host.redact === 'function' ? ctx.host.redact(text) : text),
  }
}

function searchPriorityOf(item: TerminalViewItem): number {
  if (item.agentSignal.kind === 'needs_attention') return 0
  if (item.unreadAttention) return 1
  if (item.processState === 'running' && item.agentSignal.kind === 'working') return 2
  if (item.processState === 'running') return 3
  if (item.processState === 'error') return 4
  if (item.processState === 'exited') return 5
  return 6
}

const TERMINAL_COMMANDS = [
  { id: 'new-terminal', title: { en: 'New Terminal', 'zh-CN': '新建终端' }, description: { en: 'Open the drawer to launch a persistent terminal on a local or remote compute node.', 'zh-CN': '打开抽屉在本地或远端计算节点上新建持久终端。' }, icon: 'terminal', target: `screen:${C.TERMINAL_PLUGIN_ID}/${C.TERMINAL_SCREEN_ID}?create=1`, keywords: ['terminal', 'new', 'create', 'shell', 'tmux', 'agy', 'claude', 'codex', '新建终端', '终端'] },
  { id: 'next-attention-terminal', title: { en: 'Jump to Next Attention Terminal', 'zh-CN': '跳至下一个待确认终端' }, description: { en: 'Jump directly to the next terminal awaiting approval or carrying unread attention updates.', 'zh-CN': '直接跳转到下一个等待人工确认或有未读更新的终端。' }, icon: 'bell', target: `screen:${C.TERMINAL_PLUGIN_ID}/${C.TERMINAL_SCREEN_ID}?attention=next`, keywords: ['terminal', 'attention', 'unread', 'jump', 'next', 'approval', '终端', '待确认', '跳转'] },
  { id: 'search-terminal', title: { en: 'Search Terminal Output', 'zh-CN': '搜索终端输出' }, description: { en: 'Open the in-terminal scrollback search bar for the active terminal.', 'zh-CN': '在当前终端打开输出回溯搜索栏。' }, icon: 'search', keywords: ['terminal', 'search', 'find', 'scrollback', '终端', '搜索', '查找'] },
  { id: 'toggle-sendbox', title: { en: 'Toggle Quick Input Box', 'zh-CN': '切换快捷输入框' }, description: { en: 'Toggle the multiline Quick Input SendBox below the active terminal.', 'zh-CN': '展开或收起当前终端下方的多行快捷输入框。' }, icon: 'message-square', keywords: ['terminal', 'sendbox', 'input', 'compose', '终端', '输入框'] },
  { id: 'open-macros', title: { en: 'Open Terminal Macros', 'zh-CN': '打开终端快捷宏' }, description: { en: 'Open the desktop shortcut macro palette for the active terminal.', 'zh-CN': '打开当前终端的快捷宏命令面板。' }, icon: 'zap', keywords: ['terminal', 'macros', 'shortcuts', 'keybindings', '终端', '快捷宏', '快捷键'] },
  { id: 'clear-terminal', title: { en: 'Clear Terminal', 'zh-CN': '清屏终端' }, description: { en: 'Clear the active terminal screen and tmux scrollback buffer.', 'zh-CN': '清空当前终端屏幕与 tmux 回溯缓冲区。' }, icon: 'eraser', keywords: ['terminal', 'clear', 'scrollback', 'reset', '终端', '清屏'] },
] as const

const TERMINAL_PREVIEW_CLIENT = { module: 'screen.tsx', export: 'TerminalActivityPreview' }

export function createTerminalPlugin(): PluginDefinition {
  const assets = resolvePluginClientAssets(C.TERMINAL_PLUGIN_ID, 'terminal', 'terminal_plugin_client_missing')
  return {
    id: C.TERMINAL_PLUGIN_ID,
    name: { en: 'Terminals', 'zh-CN': '终端' },
    description: {
      en: 'Persistent cross-node interactive Web terminals (tmux control mode) for shells and CLI agents (agy, claude, codex, and custom presets).',
      'zh-CN': '基于跨节点持久 tmux 控制模式的交互式 Web 终端，支持本地与远端节点运行 Shell 及 agy / claude / codex 等 CLI Agent。',
    },
    icon: 'terminal',
    version: '0.1.0',
    ...assets,
    clientEntries: [TERMINAL_PREVIEW_CLIENT],
    ...(assets.prebuiltClientDir === undefined ? { npmDependencies: buildSourceModeNpmDependencies() } : {}),
    definePlugin(ctx) {
      const identityDoc = ctx.doc<TerminalIdentityDoc>(C.TERMINAL_IDENTITY_DOC, { ownerId: '', createdAt: 0 }, { public: false, durable: true })
      const sessionsDoc = ctx.doc<TerminalSessionsDoc>(C.TERMINAL_SESSIONS_DOC, { items: [] }, { public: true, durable: true })
      const presetsDoc = ctx.doc<TerminalPresetsDoc>(C.TERMINAL_PRESETS_DOC, { items: [] }, { public: true, durable: true })
      const launchDoc = ctx.doc<TerminalLaunchDoc>(C.TERMINAL_LAUNCH_DOC, { sessions: {}, presets: {} }, { public: false, durable: true })
      const summaryDoc = ctx.doc<TerminalSummaryDoc>(C.TERMINAL_SUMMARY_DOC, { attentionCount: 0, attentionTone: 'neutral', hasWorking: false, terminals: [] }, { public: true, durable: false })
      const preferencesDoc = ctx.doc<TerminalPreferencesDoc>(C.TERMINAL_PREFERENCES_DOC, C.DEFAULT_TERMINAL_PREFERENCES_DOC, { public: true, durable: true })
      let preferencesWriteTail: Promise<unknown> = Promise.resolve()

      const workspaceFileCache = createWorkspaceFileCache()
      const provider = createHostTerminalPipeProvider(ctx)
      const attachmentStore = new TerminalAttachmentStore({
        localDataDir: ctx.dataDir,
        getNodeInfo: (nodeId) => provider.getNodeInfo(nodeId),
        scopedFs: (target) => ctx.host.scopedFs(target),
        exec: (nodeId, command, args, options) => provider.exec(nodeId, command, args, options),
      })
      const manager = new TerminalManager({
        provider, identityDoc, sessionsDoc, presetsDoc, launchDoc, summaryDoc,
        redact: (text) => ctx.host.redact(text),
        onSessionsRemoved: (removed) => attachmentStore.cleanupSessions(removed),
      })

      const resolveScopeGuardForConversation = async (conv: ConversationSummary): Promise<TerminalScopeGuardContext | undefined> => {
        let profile: Profile | undefined
        try {
          profile = await ctx.host.profiles.get(conv.profileId)
        } catch (err) {
          throw new HelmxError('path_outside_workspace', `path_outside_workspace: failed to load profile '${conv.profileId}' for conversation #${conv.id}; refusing to operate with an unverified scope (${err instanceof Error ? err.message : String(err)})`, 403, { conversationId: conv.id, profileId: conv.profileId })
        }
        if (profile === undefined) {
          throw new HelmxError('path_outside_workspace', `path_outside_workspace: profile '${conv.profileId}' for conversation #${conv.id} no longer exists; refusing to operate with an unverified scope`, 403, { conversationId: conv.id, profileId: conv.profileId })
        }
        if (profile.restrictToCwd !== true) return undefined
        const convNodeId = conv.nodeId ?? 'local'
        const rawPlatform = ctx.host.nodeIpc.nodePlatform?.(convNodeId) ?? (convNodeId === 'local' ? process.platform : 'linux')
        return { restricted: true, conversationNodeId: convNodeId, conversationCwd: conv.cwd, platform: rawPlatform === 'win32' ? 'win32' : 'posix' }
      }

      const resolveScopeGuard = async (context: Pick<PluginActionContext, 'conversationId'>): Promise<TerminalScopeGuardContext | undefined> => {
        if (context.conversationId === undefined) return undefined
        const conv = getConversationOrUndefined(ctx.host, context.conversationId)
        if (conv === undefined) {
          throw new HelmxError('path_outside_workspace', `path_outside_workspace: conversation #${context.conversationId} not found; refusing to operate with an unverified scope`, 403, { conversationId: context.conversationId })
        }
        return resolveScopeGuardForConversation(conv)
      }

      const assertGlobalConfigWriteAllowed = async (context: PluginActionContext, actionName: string): Promise<void> => {
        const scope = await resolveScopeGuard(context)
        if (scope?.restricted === true) {
          throw new HelmxError('path_outside_workspace', `path_outside_workspace: ${actionName} modifies global terminal configuration and is not allowed under Profile.restrictToCwd (conversation #${context.conversationId})`, 403, { conversationId: context.conversationId, action: actionName })
        }
      }

      const assertNodeOnlineForSession = (session: { id: string; nodeId: string }, reason: string): void => {
        const nodeInfo = provider.getNodeInfo(session.nodeId)
        if (!nodeInfo?.online || (session.nodeId !== 'local' && !ctx.host.nodeIpc.isOnline(session.nodeId))) {
          throw new HelmxError('node_offline', `Compute node '${session.nodeId}' is offline; ${reason}`, 409, { nodeId: session.nodeId, id: session.id })
        }
      }

      // Interactive WebSocket Channel (`builtin:terminal` / `attach`)
      ctx.channel<TerminalChannelGrantedScope>({
        id: C.TERMINAL_CHANNEL_ID,
        authorizeTicket(rawScope) {
          if (rawScope === null || typeof rawScope !== 'object' || Array.isArray(rawScope)) {
            throw new HelmxError('validation_error', 'channel ticket scope must be an object containing terminalId', 400)
          }
          const rec = rawScope as Record<string, unknown>
          if (Object.keys(rec).some((k) => k !== 'terminalId' && k !== 'cols' && k !== 'rows')) {
            throw new HelmxError('validation_error', 'channel ticket scope only accepts terminalId, cols, and rows', 400)
          }
          const terminalId = typeof rec['terminalId'] === 'string' ? rec['terminalId'].trim() : ''
          if (terminalId.length === 0) throw new HelmxError('validation_error', 'terminalId is required in channel scope', 400)
          const rawCols = rec['cols']
          const rawRows = rec['rows']
          let initialSize: { cols: number; rows: number } | undefined
          if (rawCols !== undefined || rawRows !== undefined) {
            if (typeof rawCols !== 'number' || !Number.isFinite(rawCols) || rawCols <= 0 || typeof rawRows !== 'number' || !Number.isFinite(rawRows) || rawRows <= 0) {
              throw new HelmxError('validation_error', 'channel ticket scope cols and rows must both be positive numbers when provided', 400)
            }
            initialSize = { cols: clampCols(rawCols), rows: clampRows(rawRows) }
          }
          return { ...manager.authorizeTerminalChannel(terminalId), ...(initialSize ?? {}) }
        },
        onConnect(conn, grantedScope) {
          try {
            const initialSize = grantedScope.cols !== undefined && grantedScope.rows !== undefined
              ? { cols: grantedScope.cols, rows: grantedScope.rows } : undefined
            manager.attachClient(grantedScope.terminalId, conn, initialSize)
          } catch (err) {
            conn.close(err instanceof HelmxError && err.status === 404 ? 4004 : 4003, err instanceof HelmxError ? err.code : 'terminal_attach_rejected')
          }
        },
      })

      // Lifecycle Service
      ctx.service({
        id: 'terminal',
        prepare() { /* pure local prep */ },
        async start() {
          await manager.start()
          manager.trackUnsubscribe(ctx.host.onEvent('node.changed', async (raw) => {
            if (raw === null || typeof raw !== 'object') return
            const ev = raw as { node?: { id?: unknown; online?: unknown }; removed?: unknown }
            const nodeId = typeof ev.node?.id === 'string' ? ev.node.id : ''
            if (nodeId === '') return
            const online = ev.removed === true ? false : ev.node?.online === true
            if (!online) attachmentStore.onNodeOffline(nodeId)
            await manager.onNodeChanged(nodeId, online).catch(() => undefined)
          }))
          manager.trackUnsubscribe(() => workspaceFileCache.clear())
          await ctx.host.skills.ensureSkill(loadManagedSkillAsset({
            pluginId: C.TERMINAL_PLUGIN_ID, skillId: C.TERMINAL_SKILL_ID, relativeDir: 'terminal/skill', missingErrorCode: 'terminal_skill_missing',
          }))
        },
        async reconcile() {
          await manager.reconcile()
          await attachmentStore.pruneLocalOrphans(manager.getSessionIds()).catch(() => undefined)
        },
        async stop() {
          await manager.stop()
          await preferencesWriteTail.catch(() => undefined)
          await preferencesDoc.flush()
        },
        liveTasks: () => manager.liveTasks(),
        inUse: () => manager.inUse(),
        nodeBusyReason: (nodeId) => manager.nodeBusyReason(nodeId),
      })

      // 21 Public Actions (`visibility: 'public'`, `exposeToPrompt: false`)
      type ActionTuple<TIn, TOut> = [
        id: string, cliSub: string, idempotent: boolean,
        description: string, cliDescription: string,
        inputSchema: Record<string, unknown>, outputSchema: Record<string, unknown>,
        handler: (input: TIn, scope: TerminalScopeGuardContext | undefined, context: PluginActionContext) => Promise<TOut> | TOut,
        scoped?: boolean,
      ]
      const reg = <TIn, TOut>(...t: ActionTuple<TIn, TOut>): void => {
        const [id, cliSub, idempotent, description, cliDescription, inputSchema, outputSchema, handler, scoped = true] = t
        ctx.action<TIn, TOut>({
          id, description, visibility: 'public', exposeToPrompt: false, idempotent, inputSchema, outputSchema,
          cli: { command: ['terminal', cliSub], description: cliDescription },
          handler: scoped
            ? async (input, context) => handler(input, await resolveScopeGuard(context), context)
            : (input, context) => handler(input, undefined, context),
        })
      }

      reg<{ nodeId?: string; conversationId?: number }, { items: TerminalViewItem[] }>(
        'list', 'list', true,
        'List persistent terminals with live three-axis runtime status',
        'List persistent terminals with live runtime status',
        C.LIST_INPUT_SCHEMA, C.LIST_OUTPUT_SCHEMA,
        (input, scope) => ({
          items: manager.list(input, scope).items.map((item) => ({
            ...item,
            title: ctx.host.redact(item.title),
            ...(item.paneTitle !== undefined ? { paneTitle: ctx.host.redact(item.paneTitle) } : {}),
            ...(item.errorMessage !== undefined ? { errorMessage: ctx.host.redact(item.errorMessage) } : {}),
            agentSignal: {
              ...item.agentSignal,
              ...(item.agentSignal.summary !== undefined ? { summary: ctx.host.redact(item.agentSignal.summary) } : {}),
            },
          })),
        }),
      )

      reg<{ id?: string; all?: boolean }, { cleared: number }>(
        'mark_read', 'mark-read', true, 'Clear terminal unread badge', 'Clear unread attention indicator on one or all terminals',
        C.MARK_READ_INPUT_SCHEMA, C.MARK_READ_OUTPUT_SCHEMA, (input, scope) => manager.markRead(input, scope),
      )

      reg<{ nodeId: string; refresh?: boolean }, TerminalProbeNodeResult>(
        'probe_node', 'probe', true,
        'Probe a compute node for terminal multiplexer capabilities (tmux on POSIX, psmux on Windows) and installed CLI presets',
        'Probe a compute node for terminal multiplexer capabilities and installed CLI presets',
        C.PROBE_NODE_INPUT_SCHEMA, C.PROBE_NODE_OUTPUT_SCHEMA,
        (input, scope) => {
          if (scope?.restricted === true && scope.conversationNodeId !== undefined && input.nodeId.trim() !== scope.conversationNodeId) {
            throw new HelmxError('path_outside_workspace', `path_outside_workspace: probing node '${input.nodeId}' is outside conversation node '${scope.conversationNodeId}'`, 403, { nodeId: input.nodeId, conversationNodeId: scope.conversationNodeId })
          }
          return manager.probeNode(input)
        },
      )

      reg<CreateTerminalInput, { item: TerminalViewItem; deduplicated: boolean }>(
        'create', 'create', false,
        'Create a persistent terminal on a local or remote compute node (tmux on POSIX, psmux on Windows)',
        'Create a persistent terminal on a local or remote compute node',
        C.CREATE_INPUT_SCHEMA, C.CREATE_OUTPUT_SCHEMA,
        (input, scope, context) => manager.create(
          { ...input, ...(input.conversationId === undefined && context.conversationId !== undefined ? { conversationId: context.conversationId } : {}) },
          scope,
        ),
      )

      reg<ReadTerminalInput, TerminalReadResult>(
        'read', 'read', true,
        'Read terminal scrollback with deterministic pagination, linear substring grep, and alternateScreen detection (live tmux when online, cached tail offline for plain tail reads)',
        'Read or search scrollback output from a persistent terminal',
        C.READ_INPUT_SCHEMA, C.READ_OUTPUT_SCHEMA,
        async (input, scope) => {
          const res = await manager.read(input, scope)
          return { ...res, content: ctx.host.redact(res.content) }
        },
      )

      reg<SendTerminalInput, { id: string; accepted: boolean; deduplicated: boolean; generation: number }>(
        'send', 'send', false,
        'Send literal text (with safe auto bracketed paste and submit delay), allowlisted named keys, or controlled multi-step sequences to a terminal',
        'Send literal text, allowlisted named keys, or multi-step input sequences to a persistent terminal',
        C.SEND_INPUT_SCHEMA, C.SEND_OUTPUT_SCHEMA,
        (input, scope, context) => manager.send(input, scope, context.signal),
      )

      reg<WaitTerminalInput, TerminalWaitResult>(
        'wait', 'wait', true,
        'Wait for a terminal to match linear substring matchText or reach needs_attention, idle_hint, exited, or offline',
        'Wait until a persistent terminal matches output text, reaches a target state, or times out',
        C.WAIT_INPUT_SCHEMA, C.WAIT_OUTPUT_SCHEMA,
        async (input, scope, context) => {
          const res = await manager.wait(input, scope, context.signal)
          return {
            ...res,
            ...(res.matchedLine !== undefined ? { matchedLine: ctx.host.redact(res.matchedLine) } : {}),
            ...(res.tail !== undefined ? { tail: ctx.host.redact(res.tail) } : {}),
            agentSignal: {
              ...res.agentSignal,
              ...(res.agentSignal.summary !== undefined ? { summary: ctx.host.redact(res.agentSignal.summary) } : {}),
            },
          }
        },
      )

      reg<{ id: string; expectedGeneration?: number }, { item: TerminalViewItem }>(
        'restart', 'restart', false, 'Restart a terminal pane and increment generation', 'Restart a persistent terminal and increment its generation counter',
        C.RESTART_INPUT_SCHEMA, C.RESTART_OUTPUT_SCHEMA, (input, scope) => manager.restart(input, scope),
      )

      reg<{ id: string; title: string }, { item: TerminalViewItem }>(
        'rename', 'rename', false, 'Rename a terminal title', 'Update the display title of a persistent terminal',
        C.RENAME_INPUT_SCHEMA, C.RENAME_OUTPUT_SCHEMA, (input, scope) => manager.rename(input, scope),
      )

      reg<{ id: string }, { id: string; closed: boolean; tombstoned: boolean }>(
        'close', 'close', false, 'Close a terminal and destroy its isolated tmux session', 'Close a persistent terminal and terminate its tmux session',
        C.CLOSE_INPUT_SCHEMA, C.CLOSE_OUTPUT_SCHEMA, (input, scope) => manager.close(input, scope),
      )

      reg<Record<string, never>, { items: TerminalPublicPreset[] }>(
        'presets_list', 'presets', true, 'List built-in and custom terminal presets', 'List effective built-in and custom terminal presets',
        C.PRESETS_LIST_INPUT_SCHEMA, C.PRESETS_LIST_OUTPUT_SCHEMA, () => manager.presetsList(), false,
      )

      reg<PresetSaveInput, { item: TerminalPublicPreset }>(
        'preset_save', 'preset-save', false, 'Save or override a declarative CLI terminal preset', 'Save or override a declarative terminal preset',
        C.PRESET_SAVE_INPUT_SCHEMA, C.PRESET_SAVE_OUTPUT_SCHEMA,
        async (input, _scope, context) => { await assertGlobalConfigWriteAllowed(context, 'preset_save'); return manager.presetSave(input) }, false,
      )

      reg<{ id: string }, { id: string; deleted: boolean; resetToBuiltin: boolean }>(
        'preset_delete', 'preset-delete', false, 'Delete a custom preset or reset a built-in override', 'Delete a custom terminal preset or reset a built-in override',
        C.PRESET_DELETE_INPUT_SCHEMA, C.PRESET_DELETE_OUTPUT_SCHEMA,
        async (input, _scope, context) => { await assertGlobalConfigWriteAllowed(context, 'preset_delete'); return manager.presetDelete(input) }, false,
      )

      reg<{ query?: string; limit?: number; nodeId?: string; conversationId?: number }, { items: TerminalCompletionItem[] }>(
        'complete_terminals', 'complete', true,
        'List terminals for @ composer context reference completion',
        'List structured @ reference completion candidates for active terminals',
        C.COMPLETE_TERMINALS_INPUT_SCHEMA, C.COMPLETE_TERMINALS_OUTPUT_SCHEMA,
        async (input, _scope, context) => {
          const effCtx = context.conversationId !== undefined ? context
            : input.conversationId !== undefined ? { ...context, conversationId: input.conversationId } : context
          const scope = await resolveScopeGuard(effCtx)
          return {
            items: manager.completeTerminals(input, scope).items.map((item) => ({
              ...item,
              label: ctx.host.redact(item.label),
              hint: ctx.host.redact(item.hint),
              reference: { ...item.reference, label: ctx.host.redact(item.reference.label), hint: ctx.host.redact(item.reference.hint) },
            })),
          }
        }, false,
      )

      reg<{ presetId: string; nodeId?: string; refresh?: boolean }, TerminalPresetModelsResult>(
        'preset_models', 'preset-models', true,
        'List static and live-probed CLI model options for a terminal preset',
        'List static and live-probed CLI models available for a terminal preset',
        C.PRESET_MODELS_INPUT_SCHEMA, C.PRESET_MODELS_OUTPUT_SCHEMA, (input, scope) => manager.presetModels(input, scope),
      )

      reg<{ id: string; query?: string; limit?: number }, { items: TerminalWorkspaceFileItem[] }>(
        'list_workspace_files', 'workspace-files', true,
        'List workspace files in a terminal directory',
        'List workspace files in a persistent terminal working directory',
        C.LIST_WORKSPACE_FILES_INPUT_SCHEMA, C.LIST_WORKSPACE_FILES_OUTPUT_SCHEMA,
        async (input, scope, context) => {
          const session = manager.getOpenSession(input.id, scope)
          assertNodeOnlineForSession(session, 'cannot list workspace files')
          const rawLimit = input.limit ?? 20
          const limit = Math.max(1, Math.min(50, Math.floor(Number.isFinite(rawLimit) ? rawLimit : 20)))
          let files = workspaceFileCache.get(session.nodeId, session.cwd)
          if (files === undefined) {
            files = await scanWorkspaceFiles(
              (nodeId, rootPath, opts, sig) => ctx.host.scanNodeTree(nodeId, rootPath, opts, sig),
              session.nodeId, session.cwd,
              {
                ...(context.signal !== undefined ? { signal: context.signal } : {}),
                ...(typeof ctx.host.redact === 'function' ? { redact: (t: string) => ctx.host.redact(t) } : {}),
              },
            )
            workspaceFileCache.set(session.nodeId, session.cwd, files)
          }
          return {
            items: rankWorkspaceFiles(files, input.query ?? '', limit).map((relPath) => {
              const idx = relPath.lastIndexOf('/')
              return { path: relPath, name: posixBasename(relPath), dir: idx >= 0 ? relPath.slice(0, idx) : '', icon: workspaceFileIcon(relPath) }
            }),
          }
        },
      )

      reg<Record<string, never>, TerminalPreferencesDoc>(
        'preferences_get', 'preferences', true,
        'Get terminal keybindings and mobile toolbar preferences',
        'Get server-synced terminal keybindings and mobile toolbar preferences',
        C.PREFERENCES_GET_INPUT_SCHEMA, C.PREFERENCES_OUTPUT_SCHEMA, () => normalizePreferencesDoc(preferencesDoc.get()), false,
      )

      reg<TerminalPreferencesSaveInput, TerminalPreferencesDoc>(
        'preferences_save', 'preferences-save', false,
        'Save terminal keybindings and mobile toolbar preferences',
        'Save server-synced terminal keybindings and mobile toolbar preferences',
        C.PREFERENCES_SAVE_INPUT_SCHEMA, C.PREFERENCES_OUTPUT_SCHEMA,
        async (input, _scope, context) => {
          await assertGlobalConfigWriteAllowed(context, 'preferences_save')
          const run = preferencesWriteTail.then(async () => {
            const next = applyPreferencesSave(preferencesDoc.get(), input, Date.now())
            preferencesDoc.set(next)
            await preferencesDoc.flush()
            return normalizePreferencesDoc(next)
          })
          preferencesWriteTail = run.catch(() => undefined)
          return run
        }, false,
      )

      reg<{ id: string }, TerminalClearResult>(
        'clear', 'clear', false,
        'Clear terminal viewport and tmux scrollback history (redraws only when alternate screen is active)',
        'Clear screen and tmux scrollback history for a persistent terminal',
        C.CLEAR_INPUT_SCHEMA, C.CLEAR_OUTPUT_SCHEMA, (input, scope) => manager.clear(input, scope),
      )

      reg<{ nodeId?: string; onlyClean?: boolean }, TerminalPruneExitedResult>(
        'prune_exited', 'prune-exited', false,
        'Close all exited persistent terminals (optionally filtered by nodeId or clean exitCode === 0)',
        'Close exited persistent terminals and destroy their isolated tmux sessions',
        C.PRUNE_EXITED_INPUT_SCHEMA, C.PRUNE_EXITED_OUTPUT_SCHEMA, (input, scope) => manager.pruneExited(input, scope),
      )

      reg<DuplicateTerminalInput, { item: TerminalViewItem; deduplicated: boolean }>(
        'duplicate', 'duplicate', false,
        'Duplicate an existing open terminal in the same node and working directory, preserving its preset, model, and private launch configuration with a unique auto-generated title',
        'Duplicate an existing persistent terminal with the same node, directory, preset, and launch config',
        C.DUPLICATE_INPUT_SCHEMA, C.DUPLICATE_OUTPUT_SCHEMA, (input, scope, context) => manager.duplicate(input, scope, context.conversationId),
      )

      reg<{ nodeId?: string; limit?: number }, TerminalRecentWorkspacesResult>(
        'recent_workspaces', 'workspaces', true,
        'List deduplicated workspace directories discovered from active terminals and agent profiles',
        'List recent workspace directories across active terminals and profiles',
        C.RECENT_WORKSPACES_INPUT_SCHEMA, C.RECENT_WORKSPACES_OUTPUT_SCHEMA,
        async (input, scope) => {
          const filterNode = input.nodeId?.trim() || undefined
          const rawLimit = input.limit ?? 20
          const limit = Math.max(1, Math.min(50, Math.floor(Number.isFinite(rawLimit) ? rawLimit : 20)))
          const byKey = new Map<string, { id: string; nodeId: string; cwd: string; sources: Set<TerminalRecentWorkspaceSource>; lastUsedAt: number; activeTerminalCount: number }>()
          const add = (rawNodeId: string | undefined, rawCwd: string | undefined, source: TerminalRecentWorkspaceSource, ts: number, isActive: boolean): void => {
            const nodeId = rawNodeId?.trim() || 'local'
            if (filterNode !== undefined && nodeId !== filterNode) return
            const cwd = normalizeWorkspaceCwd(rawCwd ?? '')
            if (cwd.length === 0) return
            const key = `${nodeId}\0${cwd}`
            const ex = byKey.get(key)
            if (ex) {
              ex.sources.add(source)
              if (ts > ex.lastUsedAt) ex.lastUsedAt = ts
              if (isActive) ex.activeTerminalCount += 1
            } else {
              byKey.set(key, { id: key, nodeId, cwd, sources: new Set([source]), lastUsedAt: ts, activeTerminalCount: isActive ? 1 : 0 })
            }
          }
          for (const term of manager.list(filterNode !== undefined ? { nodeId: filterNode } : undefined, scope).items) {
            add(term.nodeId, term.cwd, 'terminal', Math.max(term.lastActivityAt ?? 0, term.createdAt), true)
          }
          for (const profile of await ctx.host.profiles.list()) add(profile.nodeId, profile.cwd, 'profile', 0, false)
          const scoped = filterTerminalsByScope(scope, Array.from(byKey.values())).sort(
            (a, b) => b.lastUsedAt - a.lastUsedAt || b.activeTerminalCount - a.activeTerminalCount || a.cwd.localeCompare(b.cwd),
          )
          const items: TerminalRecentWorkspaceItem[] = scoped.slice(0, limit).map((e) => {
            const cwd = ctx.host.redact(e.cwd)
            return { nodeId: e.nodeId, cwd, folder: extractTerminalFolderName(cwd), sources: Array.from(e.sources), lastUsedAt: e.lastUsedAt, activeTerminalCount: e.activeTerminalCount }
          })
          return { items }
        },
      )

      ctx.route({
        method: 'GET',
        path: TERMINAL_PREVIEW_ROUTE,
        async handler(req, { params }) {
          const id = params['id'] ?? ''
          const session = manager.getOpenSession(id)
          const scope = await resolveScopeGuard({ conversationId: session.conversationId })
          return streamTerminalPreview(manager.openPreview(id, scope), req.signal)
        },
      })

      // Binary Route: Uploaded / Pasted / Dropped Attachment
      ctx.route({
        method: 'POST',
        path: TERMINAL_ATTACHMENT_ROUTE_PATH,
        async handler(req, { params }) {
          const id = (params['id'] ?? '').trim()
          if (id.length === 0) throw new HelmxError('validation_error', 'Terminal ID is required for attachment upload', 400)
          const rawFilename = new URL(req.url, 'http://localhost').searchParams.get('name') ?? undefined
          const session = manager.getOpenSession(id)
          const requireConv = (convId: number): ConversationSummary => {
            const conv = getConversationOrUndefined(ctx.host, convId)
            if (!conv) throw new HelmxError('path_outside_workspace', `path_outside_workspace: conversation #${convId} not found; refusing to store attachment with an unverified scope`, 403, { conversationId: convId, id: session.id })
            return conv
          }
          let resolvedScope: TerminalScopeGuardContext | undefined
          if (session.conversationId !== undefined) {
            resolvedScope = await resolveScopeGuardForConversation(requireConv(session.conversationId))
            manager.getOpenSession(id, resolvedScope)
          }
          assertNodeOnlineForSession(session, 'cannot store attachment')
          const bytes = await readAttachmentUploadStreamWithLimit(req, MAX_TERMINAL_ATTACHMENT_BYTES, { allowEmpty: rawFilename !== undefined && rawFilename.trim().length > 0 })
          const result = await attachmentStore.writeAttachment({
            session, bytes,
            ...(rawFilename !== undefined ? { filename: rawFilename } : {}),
            ...(req.headers.get('content-type') !== null ? { contentType: req.headers.get('content-type')! } : {}),
            restricted: resolvedScope?.restricted === true,
            signal: req.signal,
            assertSessionStillOpen: () => {
              if (session.conversationId !== undefined) requireConv(session.conversationId)
              manager.getOpenSession(id, resolvedScope)
            },
          })
          return new Response(JSON.stringify(result), { status: 201, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' } })
        },
      })

      // Ecosystem Capabilities
      ctx.provide<TerminalWorkspaceResolverCapability>(TERMINAL_WORKSPACE_RESOLVER_CAPABILITY_ID, {
        resolveWorkspace: (terminalId) => manager.resolveWorkspace(terminalId),
      })

      ctx.provide<PluginContextResolver>(HELMX_CONTEXT_RESOLVER_CAPABILITY_ID, {
        async resolve({ reference, conversation, maxBytes, signal }) {
          if (signal?.aborted) throw new HelmxError('aborted', 'Terminal context resolution aborted', 499)
          const scope = await resolveScopeGuardForConversation(conversation)
          const result = await manager.read({ id: reference.id, lines: C.DEFAULT_READ_LINES, ansi: false }, scope)
          const redacted = ctx.host.redact(result.content)
          const header = `[Terminal ${result.id} | state=${result.processState} | source=${result.source}]\n`
          const full = `${header}${redacted}`
          const totalBytes = Buffer.byteLength(full, 'utf8')
          const readMoreHint = `Use run_action with builtin:terminal.read ${JSON.stringify({ id: result.id, lines: 300 })} to read more terminal scrollback.`
          if (totalBytes <= maxBytes) return { content: full, totalBytes, readMoreHint }
          const truncated = truncateUtf8ToBudget(redacted, Math.max(0, maxBytes - Buffer.byteLength(header, 'utf8')))
          return { content: `${header}${truncated.content}`, totalBytes, readMoreHint }
        },
      })

      const toTerminalSearchItem = (item: TerminalViewItem, score: number): PluginSearchItem => {
        const title = compactOneLine(ctx.host.redact(item.title)) ?? item.id
        const signalSummary = item.agentSignal.summary ? compactOneLine(ctx.host.redact(item.agentSignal.summary), 80) : undefined
        const subtitleParts = [item.nodeId, item.cwd, item.presetId, ...(signalSummary ? [signalSummary] : [])]
        const subtitle = compactOneLine(ctx.host.redact(subtitleParts.join(' · ')), 160)
        const badge = item.agentSignal.kind === 'needs_attention' ? { en: 'Attention', 'zh-CN': '待确认' }
          : item.unreadAttention ? { en: 'Unread', 'zh-CN': '未读' }
          : item.processState === 'running' && item.agentSignal.kind === 'working' ? { en: 'Working', 'zh-CN': '运行中' }
          : item.processState === 'exited' ? { en: 'Exited', 'zh-CN': '已退出' }
          : item.processState === 'offline' ? { en: 'Offline', 'zh-CN': '离线' }
          : { en: 'Running', 'zh-CN': '在线' }
        return {
          id: `terminal:${item.id}`, kind: 'resource', title,
          ...(subtitle !== undefined ? { subtitle } : {}),
          breadcrumb: [{ en: 'Terminals', 'zh-CN': '终端' }],
          icon: 'terminal', badge, target: buildTerminalDeepLink(item.id), score,
        }
      }

      const resolveSearchScope = async (conversationId: number | undefined): Promise<TerminalScopeGuardContext | undefined> => {
        if (conversationId === undefined) return undefined
        const conv = getConversationOrUndefined(ctx.host, conversationId)
        if (conv !== undefined) {
          try { return await resolveScopeGuardForConversation(conv) } catch { /* fall through to fail-closed */ }
        }
        return { restricted: true }
      }

      ctx.provide<PluginSearchProvider>(HELMX_SEARCH_CAPABILITY_ID, {
        meta: { label: { en: 'Terminals', 'zh-CN': '终端' }, icon: 'terminal', surfaces: ['nodes', 'conversation'] },
        async search(input, signal) {
          if (signal.aborted) return []
          const scope = await resolveSearchScope(input.surface?.conversationId ?? input.conversationId)
          if (signal.aborted) return []
          const activeNodeId = input.surface?.kind === 'nodes' ? input.surface.entityId : undefined
          return rankSearchCandidates<TerminalViewItem, PluginSearchItem>({
            query: input.query, limit: input.limit, signal, items: manager.list(undefined, scope).items,
            fields: (item) => ({
              primary: [compactOneLine(ctx.host.redact(item.title)), item.id],
              secondary: [item.nodeId, item.cwd, item.presetId, item.foregroundCommand, item.agentSignal.summary ? ctx.host.redact(item.agentSignal.summary) : undefined],
              keywords: ['terminal', 'tmux', 'shell', 'cli', 'agy', 'claude', 'codex', '终端', '命令行'],
            }),
            tieBreaker: (item) => `${item.title}:${item.id}`,
            scoreBoost: (item) => (activeNodeId !== undefined && item.nodeId === activeNodeId ? 6 : 0) + (item.agentSignal.kind === 'needs_attention' ? 8 : item.unreadAttention ? 4 : 0),
            toResult: toTerminalSearchItem,
          })
        },
        async suggest(input, signal) {
          if (signal.aborted) return []
          const maxResults = normalizeSearchLimit(input.limit)
          if (maxResults === 0) return []
          const scope = await resolveSearchScope(input.surface.conversationId ?? input.conversationId)
          if (signal.aborted) return []
          const activeNodeId = input.surface.kind === 'nodes' ? input.surface.entityId : undefined
          const ordered = [...manager.list(undefined, scope).items].sort((a, b) => {
            const prioDiff = searchPriorityOf(a) - searchPriorityOf(b)
            if (prioDiff !== 0) return prioDiff
            if (activeNodeId !== undefined) {
              const d = (a.nodeId === activeNodeId ? 0 : 1) - (b.nodeId === activeNodeId ? 0 : 1)
              if (d !== 0) return d
            }
            return b.createdAt - a.createdAt || a.id.localeCompare(b.id)
          })
          const results: PluginSearchItem[] = []
          for (let i = 0; i < ordered.length && results.length < maxResults; i += 1) {
            if (signal.aborted) return []
            results.push(toTerminalSearchItem(ordered[i]!, descendingSuggestScore(results.length)))
          }
          return results
        },
      })

      // 7 UI Surfaces
      const label = { en: 'Terminals', 'zh-CN': '终端' }
      ctx.ui.sidebarItem({
        id: 'terminal', label, icon: 'terminal', target: `screen:${C.TERMINAL_PLUGIN_ID}/${C.TERMINAL_SCREEN_ID}`, order: 20, quickEntry: true,
        badge: { doc: C.TERMINAL_SUMMARY_DOC, countField: 'attentionCount', toneField: 'attentionTone', dotField: 'hasWorking' },
      })
      ctx.ui.screen({
        id: C.TERMINAL_SCREEN_ID, label, icon: 'terminal',
        description: { en: 'Persistent cross-node interactive Web terminals with tmux session recovery, CLI agent presets, and mobile touch controls.', 'zh-CN': '跨节点持久交互式 Web 终端工作区，支持 tmux 会话保活、CLI Agent 预设、三轴状态与移动端触控操作。' },
        keywords: ['terminal', 'tmux', 'shell', 'agy', 'claude', 'codex', 'tty', 'pty', '终端', '命令行'],
        workspaceTabs: {
          keyParams: ['id'], requiredKeyParams: ['id'], itemIcon: 'terminal', titleParam: 'id',
          itemStatus: {
            doc: C.TERMINAL_SUMMARY_DOC, itemsField: 'terminals', keyParam: 'id', pruneMissing: true,
            markRead: { actionId: 'mark_read', itemIdParam: 'id', tones: ['done'] },
          },
        },
        activityPreview: { export: TERMINAL_PREVIEW_CLIENT.export, screenParam: 'id', workbenchPanel: C.TERMINAL_PANEL_ID },
        client: { module: 'screen.tsx', export: 'TerminalWorkspaceScreen' },
      })
      ctx.ui.workbenchPanel({
        id: C.TERMINAL_PANEL_ID, label: { en: 'Terminal', 'zh-CN': '终端' }, icon: 'terminal', order: 30, layout: 'full-bleed', preferredWidth: 'wide',
        client: { module: 'workbench.tsx', export: 'TerminalWorkbenchPanel' },
      })
      ctx.ui.slot({ id: 'node-detail-terminals', target: NODE_DETAIL_SECTION_SLOT, order: 25, client: { module: 'slots.tsx', export: 'NodeTerminalsSection' } })
      ctx.ui.settingsPanel({
        id: 'terminal-settings', label,
        description: { en: 'Overview of active persistent terminals, attention counts, font size preferences, and CLI preset management.', 'zh-CN': '查看活跃持久终端统计、待确认计数、字体大小偏好与 CLI 预设管理入口。' },
        keywords: ['terminal', 'tmux', 'preset', 'shell', '终端', '预设'], order: 50,
        client: { module: 'slots.tsx', export: 'TerminalSettingsPanel' },
      })
      ctx.ui.composerCompleter({ id: 'terminal-references', label, icon: 'terminal', trigger: '@', priority: 70, source: { kind: 'action', actionId: 'complete_terminals' } })
      for (const cmd of TERMINAL_COMMANDS) {
        ctx.ui.command({
          id: cmd.id, title: cmd.title, description: cmd.description, icon: cmd.icon, shortcut: TERMINAL_SHORTCUTS[cmd.id],
          ...('target' in cmd ? { target: cmd.target } : { target: `command:${cmd.id}`, screenIds: [C.TERMINAL_SCREEN_ID] }),
          keywords: [...cmd.keywords],
        })
      }
    },
  }
}
