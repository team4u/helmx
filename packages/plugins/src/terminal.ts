/**
 * `builtin:terminal`: persistent cross-node interactive Web terminals backed by
 * per-Hub isolated `tmux`/`psmux` control mode over EnvFabric `openPipeProcess`
 * and transport-neutral `ctx.channel`.
 */
import { truncateUtf8 } from '@helmx/env-io'
import { AsyncLocalStorage } from 'node:async_hooks'
import { finished } from 'node:stream/promises'
import type { Readable } from 'node:stream'
import { existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  errorMessageOf,
  isWorkspaceRelativePath,
  pickDefinedFields,
  HELMX_CONTEXT_RESOLVER_CAPABILITY_ID,
  HELMX_SEARCH_CAPABILITY_ID,
  HelmxError,
  NODE_DETAIL_SECTION_SLOT,
  type ConversationSummary,
  type HelmxPluginContext,
  type PluginActionContext,
  type PluginActionSpec,
  type ResourceDelegation,
  type PluginContextResolver,
  type PluginDefinition,
  type PluginSearchItem,
  type PluginSearchProvider,
  type Profile,
  type Schema,
} from '@helmx/protocol'
import { loadManagedSkillAsset, resolvePluginClientAssets } from './asset-paths.js'
import { createWorkspaceFileCache, posixBasename, rankWorkspaceFiles, scanWorkspaceFiles, workspaceFileIcon } from './mentions/workspace-files.js'
import { compactOneLine, descendingSuggestScore, normalizeSearchLimit, rankSearchCandidates } from './search-utils.js'
import { PROJECT_CONTEXT_CAPABILITY_ID, PROJECTS_PLUGIN_ID, type ProjectContextCapability, TERMINAL_WORKSPACE_RESOLVER_CAPABILITY_ID, type TerminalWorkspaceResolverCapability } from './contracts.js'
import { createSerialQueue, getConversationOrUndefined } from './shared-helpers.js'
import { canAccess } from './resource-access.js'
import { TerminalAccess, modelResource, nodeResource, preferencesResource, presetResource, terminalResource, validateTerminalReference } from './terminal/access.js'
import { MAX_TERMINAL_ATTACHMENT_BYTES, TERMINAL_ATTACHMENT_ROUTE_PATH, TerminalAttachmentStore, readAttachmentSource, readAttachmentUploadStreamWithLimit, type TerminalAttachmentSource } from './terminal/attachments.js'
import { TerminalManager, type TerminalExecResult, type TerminalNodeDescriptor, type TerminalPipeProvider } from './terminal/actor.js'
import * as C from './terminal/contracts.js'
import { applyPreferencesSave, assertCreateAllowedByScope, extractTerminalFolderName, filterTerminalsByScope, normalizePreferencesDoc, normalizeWorkspaceCwd, type TerminalScopeGuardContext } from './terminal/presets.js'
import { BUILTIN_DEFAULT_PRESETS } from './terminal/public-presets.js'
import { TERMINAL_SHORTCUTS } from './terminal/shortcuts.js'
import { summarizeTerminals } from './terminal/state-machine.js'
import { clampCols, clampRows } from './terminal/tmux-commands.js'

export * from './terminal/contracts.js'

const TERMINAL_XTERM_NPM_SPECS = ['@xterm/xterm', '@xterm/addon-fit', '@xterm/addon-search', '@xterm/addon-web-links', '@xterm/addon-webgl'] as const
const MAX_EXEC_OUTPUT_BYTES = 2 * 1024 * 1024
const MAX_DIAGNOSTIC_LOG_READ_BYTES = 256 * 1024
const DEFAULT_DIAGNOSTIC_LOG_TAIL_BYTES = 4096

const PROPAGATED_EXEC_ERROR_CODES = new Set([
  'node_offline', 'node_draining', 'node_capability_unsupported', 'not_found', 'validation_error', 'resource_forbidden', 'config_corrupt',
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

function terminalExcerpt(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return ''
  let start = text.lastIndexOf('\n') + 1
  let remaining = maxBytes - Buffer.byteLength(text.slice(start))
  if (remaining < 0) return truncateUtf8(text.slice(start), maxBytes)
  while (start > 0) {
    const prev = start > 1 ? text.lastIndexOf('\n', start - 2) + 1 : 0
    remaining -= Buffer.byteLength(text.slice(prev, start))
    if (remaining < 0) break
    start = prev
  }
  return text.slice(start)
}

function collectBoundedStream(stream: Readable, signal: AbortSignal) {
  const chunks: Buffer[] = []
  let bytes = 0
  const collect = (chunk: Uint8Array | string) => {
    if (bytes >= MAX_EXEC_OUTPUT_BYTES) return
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    chunks.push(buf.subarray(0, MAX_EXEC_OUTPUT_BYTES - bytes))
    bytes += buf.length
  }
  stream.on('data', collect)
  const done = finished(stream, { signal, writable: false, cleanup: true }).catch(() => undefined)
  return { done, text: () => Buffer.concat(chunks).toString('utf8'), release: () => stream.off('data', collect) }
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
      return { stdout: '', stderr: errorMessageOf(err), exitCode: 127 }
    }

    // The child can exit before the last transport frame. Start the drain budget at exit.
    const drain = new AbortController()
    const out = collectBoundedStream(pipe.stdout, drain.signal)
    const err = collectBoundedStream(pipe.stderr, drain.signal)
    try { pipe.stdin.end() } catch { /* already closed */ }
    let timer = setTimeout(() => {
      drain.abort()
      try { pipe.kill('SIGKILL') } catch { /* already exited */ }
      try { pipe.close() } catch { /* already closed */ }
    }, timeoutMs).unref()
    try {
      const exit = await pipe.exited
      clearTimeout(timer)
      const timedOut = drain.signal.aborted
      if (!timedOut) {
        timer = setTimeout(() => drain.abort(), 1_000).unref()
        await Promise.all([out.done, err.done])
      }
      const stderr = err.text()
      return {
        stdout: out.text(), exitCode: timedOut ? null : exit.exitCode,
        stderr: timedOut ? `${stderr}\ncommand timed out after ${timeoutMs}ms`.trim() : stderr,
      }
    } catch (error) {
      const message = errorMessageOf(error)
      return { stdout: out.text(), stderr: [err.text(), message].filter(Boolean).join('\n'), exitCode: null }
    } finally {
      clearTimeout(timer)
      drain.abort()
      out.release()
      err.release()
    }
  }

  return {
    getNodeInfo,
    openPipeProcess: (nodeId, input) => ctx.host.openPipeProcess(nodeId, input),
    exec,
    execEnv: (req, opts) => ctx.host.execEnv({
      command: req.command,
      ...pickDefinedFields(req, 'nodeId', 'cwd', 'timeoutMs'),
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

function searchPriorityOf(item: C.TerminalViewItem): number {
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
    ...(assets.prebuiltClientDir === undefined ? { npmDependencies: buildSourceModeNpmDependencies() } : {}),
    definePlugin(ctx) {
      const identityDoc = ctx.doc<C.TerminalIdentityDoc>(C.TERMINAL_IDENTITY_DOC, { ownerId: '', createdAt: 0 }, { public: false, durable: true })
      const sessionsDoc = ctx.doc<C.TerminalSessionsDoc>(C.TERMINAL_SESSIONS_DOC, { items: [] }, {
        public: true, durable: true,
        project({ items }) {
          const access = new TerminalAccess(ctx.host)
          return { items: items.filter(item => access.visible(item)) }
        },
      })
      const presetsDoc = ctx.doc<C.TerminalPresetsDoc>(C.TERMINAL_PRESETS_DOC, { items: [] }, {
        public: true, durable: true,
        project({ items, hiddenBuiltinIds }) {
          const access = new TerminalAccess(ctx.host)
          // The browser adds defaults locally, so a hidden override must also suppress its default.
          const hidden = BUILTIN_DEFAULT_PRESETS.filter(p => hiddenBuiltinIds?.includes(p.id) || !access.visiblePreset(p.id))
          return { items: items.filter(p => access.visiblePreset(p.id)), ...(hidden.length > 0 && { hiddenBuiltinIds: hidden.map(p => p.id) }) }
        },
      })
      const launchDoc = ctx.doc<C.TerminalLaunchDoc>(C.TERMINAL_LAUNCH_DOC, { sessions: {}, presets: {} }, { public: false, durable: true })
      const summaryDoc = ctx.doc<C.TerminalSummaryDoc>(C.TERMINAL_SUMMARY_DOC, summarizeTerminals([]), {
        public: true, durable: false,
        project({ terminals }) {
          const access = new TerminalAccess(ctx.host)
          const visible = new Set(sessionsDoc.get().items.filter(item => item.desiredState === 'open' && access.visible(item)).map(item => item.id))
          return summarizeTerminals(terminals.filter(item => visible.has(item.id)))
        },
      })
      const preferencesDoc = ctx.doc<C.TerminalPreferencesDoc>(C.TERMINAL_PREFERENCES_DOC, C.DEFAULT_TERMINAL_PREFERENCES_DOC, {
        public: true, durable: true,
        project: value => canAccess(() => ctx.host.assertResourceAccess(preferencesResource('read').resolve(), 'read'))
          ? value : { keybindings: [], mobileToolbarIds: [], updatedAt: 0 },
      })
      const preferencesWrites = createSerialQueue()

      const workspaceFileCache = createWorkspaceFileCache()
      const provider = createHostTerminalPipeProvider(ctx)
      const attachmentStore = new TerminalAttachmentStore({
        localDataDir: ctx.dataDir,
        getNodeInfo: (nodeId) => provider.getNodeInfo(nodeId),
        scopedFs: (target) => ctx.host.scopedFs(target),
        exec: (nodeId, command, args, options) => provider.exec(nodeId, command, args, options),
      })
      // Compensating cleanup must not inherit the failed request's revoked delegation.
      const service = AsyncLocalStorage.snapshot()
      const manager = new TerminalManager({
        cleanup: operation => service(operation), access: new TerminalAccess(ctx.host),
        provider, identityDoc, sessionsDoc, presetsDoc, launchDoc, summaryDoc,
        redact: (text) => ctx.host.redact(text),
        onSessionsRemoved: (removed) => attachmentStore.cleanupSessions(removed),
      })

      const resolveScopeGuardForConversation = async (conv: ConversationSummary): Promise<TerminalScopeGuardContext | undefined> => {
        let profile: Profile | undefined
        try {
          profile = await ctx.host.profiles.get(conv.profileId)
        } catch (err) {
          throw new HelmxError('path_outside_workspace', `path_outside_workspace: failed to load profile '${conv.profileId}' for conversation #${conv.id}; refusing to operate with an unverified scope (${errorMessageOf(err)})`, 403, { conversationId: conv.id, profileId: conv.profileId })
        }
        if (profile === undefined) {
          throw new HelmxError('path_outside_workspace', `path_outside_workspace: profile '${conv.profileId}' for conversation #${conv.id} no longer exists; refusing to operate with an unverified scope`, 403, { conversationId: conv.id, profileId: conv.profileId })
        }
        if (profile.restrictToCwd !== true) return undefined
        const convNodeId = conv.nodeId ?? 'local'
        const rawPlatform = ctx.host.nodeIpc.nodePlatform?.(convNodeId) ?? (convNodeId === 'local' ? process.platform : 'linux')
        return { restricted: true, conversationNodeId: convNodeId, conversationCwd: conv.cwd, platform: rawPlatform === 'win32' ? 'win32' : 'posix' }
      }

      const resolveScopeGuard = async (context: Pick<PluginActionContext, 'conversationId'>, access: TerminalAccess): Promise<TerminalScopeGuardContext | undefined> => {
        if (context.conversationId === undefined) return undefined
        const conv = getConversationOrUndefined(ctx.host, context.conversationId)
        if (conv === undefined) {
          throw new HelmxError('path_outside_workspace', `path_outside_workspace: conversation #${context.conversationId} not found; refusing to operate with an unverified scope`, 403, { conversationId: context.conversationId })
        }
        access.conversation(conv.id)
        return resolveScopeGuardForConversation(conv)
      }

      const assertNodeOnlineForSession = (session: { id: string; nodeId: string }, reason: string): void => {
        const nodeInfo = provider.getNodeInfo(session.nodeId)
        if (!nodeInfo?.online || (session.nodeId !== 'local' && !ctx.host.nodeIpc.isOnline(session.nodeId))) {
          throw new HelmxError('node_offline', `Compute node '${session.nodeId}' is offline; ${reason}`, 409, { nodeId: session.nodeId, id: session.id })
        }
      }

      // Interactive WebSocket Channel (`builtin:terminal` / `attach`)
      ctx.channel<C.TerminalChannelGrantedScope & { delegation: ResourceDelegation }>({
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
          const session = manager.getOpenSession(terminalId)
          const access = new TerminalAccess(ctx.host)
          access.terminal(session, initialSize ? 'control' : 'send')
          return { terminalId, delegation: ctx.host.captureDelegation(), ...initialSize }
        },
        onConnect(conn, grantedScope) {
          try {
            const initialSize = grantedScope.cols !== undefined && grantedScope.rows !== undefined
              ? { cols: grantedScope.cols, rows: grantedScope.rows } : undefined
            ctx.host.withDelegation(grantedScope.delegation, () => {
              const session = manager.getOpenSession(grantedScope.terminalId)
              const access = new TerminalAccess(ctx.host)
              const run = AsyncLocalStorage.snapshot()
              let closed = false
              conn.onClose(() => { closed = true })
              // A shared actor emits under the pipe's context, independent of the ticket holder.
              const check = (tick: 'control' | 'send' = 'send') => {
                if (closed) throw new HelmxError('aborted', 'Terminal connection closed', 499)
                try { run(() => access.terminal(session, tick)) }
                catch (error) {
                  closed = true
                  conn.close(4003, error instanceof HelmxError ? error.code : 'terminal_access_denied')
                  throw error
                }
              }
              access.terminal(session, initialSize ? 'control' : 'send')
              manager.attachClient(session.id, {
                check, checkControl: () => check('control'),
                send(data) { check(); conn.send(data) },
                onMessage(listener) {
                  conn.onMessage(data => {
                    try { check() } catch { return }
                    run(() => listener(data))
                  })
                },
                onClose: listener => conn.onClose(listener),
                close: (code, reason) => conn.close(code, reason),
                bufferedAmount: () => conn.bufferedAmount(),
              }, initialSize)
            })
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
            references: ['windows.md'],
          }))
        },
        async reconcile() {
          await manager.reconcile()
          await attachmentStore.pruneLocalOrphans(manager.getSessionIds()).catch(() => undefined)
        },
        async stop() {
          await manager.stop()
          await preferencesWrites.drain()
          await preferencesDoc.flush()
        },
        liveTasks: () => manager.liveTasks(),
        inUse: () => manager.inUse(),
        nodeBusyReason: (nodeId) => manager.nodeBusyReason(nodeId),
      })

      // Schemas determine both sides of every handler. Global writes must check the
      // caller's profile even though they have no individual terminal to scope.
      const reg = <TIn, TOut>(
        id: string, cliSub: string, idempotent: boolean,
        description: string, cliDescription: string,
        inputSchema: Schema<TIn>, outputSchema: Schema<TOut>,
        resource: PluginActionSpec<NoInfer<TIn>, TOut>['resource'],
        handler: (input: NoInfer<TIn>, scope: TerminalScopeGuardContext & { access: TerminalAccess }, context: PluginActionContext) => Promise<NoInfer<TOut>> | NoInfer<TOut>,
        mode: 'session' | 'global-write' | 'unscoped' = 'session',
      ): void => {
        ctx.action<TIn, TOut>({
          id, description, visibility: 'public', exposeToPrompt: false, idempotent, inputSchema, outputSchema,
          cli: { command: ['terminal', cliSub], description: cliDescription },
          resource,
          async handler(input, context) {
            const access = new TerminalAccess(ctx.host)
            const profile = mode === 'unscoped' ? undefined : await resolveScopeGuard(context, access)
            access.check()
            if (mode === 'global-write' && profile?.restricted) {
              throw new HelmxError('path_outside_workspace',
                `path_outside_workspace: ${id} modifies global terminal configuration and is not allowed under Profile.restrictToCwd (conversation #${context.conversationId})`,
                403, { conversationId: context.conversationId, action: id })
            }
            if (resource) {
              const chain = resource.resolve(input, context)
              const target = chain[0]!
              if (target.kind === 'terminal') {
                const session = manager.getSession(target.id)
                access.require(delivery => access.terminal(session, delivery ? 'read' : resource.tick))
              } else {
                access.require(delivery => access.assert(chain, delivery ? 'read' : resource.tick))
                if (target.kind === 'node') access.require(delivery => access.node(target.id, delivery ? 'read' : 'run'))
              }
            }
            const result = await handler(input, { restricted: false, ...profile, access }, context)
            access.deliver()
            return result
          },
        })
      }

      const redactSignal = (signal: C.TerminalAgentSignal): C.TerminalAgentSignal =>
        signal.summary === undefined ? { ...signal } : { ...signal, summary: ctx.host.redact(signal.summary) }
      const workspaceLimit = (limit = 20) => Math.max(1, Math.min(50, Math.floor(Number.isFinite(limit) ? limit : 20)))

      reg(
        'list', 'list', true,
        'List persistent terminals with live three-axis runtime status',
        'List persistent terminals with live runtime status',
        C.LIST_INPUT_SCHEMA, C.LIST_OUTPUT_SCHEMA, undefined,
        (input, scope) => ({
          items: manager.list(input, scope).items.map((item) => ({
            ...item,
            title: ctx.host.redact(item.title),
            ...(item.paneTitle !== undefined ? { paneTitle: ctx.host.redact(item.paneTitle) } : {}),
            ...(item.errorMessage !== undefined ? { errorMessage: ctx.host.redact(item.errorMessage) } : {}),
            agentSignal: redactSignal(item.agentSignal),
          })),
        }),
      )

      reg(
        'mark_read', 'mark-read', true, 'Clear terminal unread badge', 'Clear unread attention indicator on one or all terminals',
        C.MARK_READ_INPUT_SCHEMA, C.MARK_READ_OUTPUT_SCHEMA, undefined, (input, scope) => manager.markRead(input, scope),
      )

      reg(
        'probe_node', 'probe', true,
        'Probe a compute node for terminal multiplexer capabilities (tmux on POSIX, psmux on Windows) and installed CLI presets',
        'Probe a compute node for terminal multiplexer capabilities and installed CLI presets',
        C.PROBE_NODE_INPUT_SCHEMA, C.PROBE_NODE_OUTPUT_SCHEMA, nodeResource,
        async (input, scope) => {
          if (scope?.restricted === true && scope.conversationNodeId !== undefined && input.nodeId.trim() !== scope.conversationNodeId) {
            throw new HelmxError('path_outside_workspace', `path_outside_workspace: probing node '${input.nodeId}' is outside conversation node '${scope.conversationNodeId}'`, 403, { nodeId: input.nodeId, conversationNodeId: scope.conversationNodeId })
          }
          const result = await manager.probeNode(input)
          const presets = result.presets.filter(p => scope.access.visiblePreset(p.id))
          const visible = new Set(presets.map(p => p.probeBinary))
          const installedBinaries = Object.fromEntries(Object.entries(result.capabilities.installedBinaries).filter(([name]) => visible.has(name)))
          return { ...result, presets, capabilities: { ...result.capabilities, installedBinaries } }
        },
      )

      reg(
        'create', 'create', false,
        'Create a persistent terminal on a local or remote compute node (tmux on POSIX, psmux on Windows)',
        'Create a persistent terminal on a local or remote compute node',
        C.CREATE_INPUT_SCHEMA, C.CREATE_OUTPUT_SCHEMA, nodeResource,
        (input, scope, context) => {
          if (input.conversationId !== context.conversationId) scope.access.conversation(input.conversationId)
          return manager.create({ ...input, conversationId: input.conversationId ?? context.conversationId }, scope)
        },
      )

      reg(
        'read', 'read', true,
        'Read terminal scrollback with deterministic pagination, linear substring grep, and alternateScreen detection (live tmux when online, cached tail offline for plain tail reads)',
        'Read or search scrollback output from a persistent terminal',
        C.READ_INPUT_SCHEMA, C.READ_OUTPUT_SCHEMA, terminalResource('read'),
        async (input, scope) => {
          const res = await manager.read(input, scope)
          return { ...res, content: ctx.host.redact(res.content) }
        },
      )

      reg(
        'send', 'send', false,
        'Send literal text (with safe auto bracketed paste and submit delay), allowlisted named keys, or controlled multi-step sequences to a terminal',
        'Send literal text, allowlisted named keys, or multi-step input sequences to a persistent terminal',
        C.SEND_INPUT_SCHEMA, C.SEND_OUTPUT_SCHEMA, terminalResource('send'),
        (input, scope, context) => manager.send(input, scope, context.signal),
      )

      reg(
        'wait', 'wait', true,
        'Wait for a terminal to match linear substring matchText or reach needs_attention, idle_hint, exited, or offline',
        'Wait until a persistent terminal matches output text, reaches a target state, or times out',
        C.WAIT_INPUT_SCHEMA, C.WAIT_OUTPUT_SCHEMA, terminalResource('read'),
        async (input, scope, context) => {
          const res = await manager.wait(input, scope, context.signal)
          return {
            ...res,
            ...(res.matchedLine !== undefined ? { matchedLine: ctx.host.redact(res.matchedLine) } : {}),
            ...(res.tail !== undefined ? { tail: ctx.host.redact(res.tail) } : {}),
            agentSignal: redactSignal(res.agentSignal),
          }
        },
      )

      reg(
        'restart', 'restart', false, 'Restart a terminal pane and increment generation', 'Restart a persistent terminal and increment its generation counter',
        C.RESTART_INPUT_SCHEMA, C.RESTART_OUTPUT_SCHEMA, terminalResource('control'), (input, scope) => manager.restart(input, scope),
      )

      reg(
        'rename', 'rename', false, 'Rename a terminal title', 'Update the display title of a persistent terminal',
        C.RENAME_INPUT_SCHEMA, C.RENAME_OUTPUT_SCHEMA, terminalResource('write'), (input, scope) => manager.rename(input, scope),
      )

      reg(
        'close', 'close', false, 'Close a terminal and destroy its isolated tmux session', 'Close a persistent terminal and terminate its tmux session',
        C.CLOSE_INPUT_SCHEMA, C.CLOSE_OUTPUT_SCHEMA, terminalResource('control'), (input, scope) => manager.close(input, scope),
      )

      reg(
        'presets_list', 'presets', true, 'List built-in and custom terminal presets', 'List effective built-in and custom terminal presets',
        C.PRESETS_LIST_INPUT_SCHEMA, C.PRESETS_LIST_OUTPUT_SCHEMA, undefined,
        (_, { access }) => ({ items: manager.presetsList().items.filter(item => access.visiblePreset(item.id)) }), 'unscoped',
      )

      reg(
        'preset_save', 'preset-save', false, 'Save or override a declarative CLI terminal preset', 'Save or override a declarative terminal preset',
        C.PRESET_SAVE_INPUT_SCHEMA, C.PRESET_SAVE_OUTPUT_SCHEMA, presetResource,
        (input, scope) => manager.presetSave(input, scope.access.check), 'global-write',
      )

      reg(
        'preset_delete', 'preset-delete', false, 'Delete a custom preset or reset a built-in override', 'Delete a custom terminal preset or reset a built-in override',
        C.PRESET_DELETE_INPUT_SCHEMA, C.PRESET_DELETE_OUTPUT_SCHEMA, presetResource,
        (input, scope) => manager.presetDelete(input, scope.access.check), 'global-write',
      )

      reg(
        'complete_terminals', 'complete', true,
        'List terminals for @ composer context reference completion',
        'List structured @ reference completion candidates for active terminals',
        C.COMPLETE_TERMINALS_INPUT_SCHEMA, C.COMPLETE_TERMINALS_OUTPUT_SCHEMA, undefined,
        async (input, _scope, context) => {
          const effCtx = context.conversationId !== undefined ? context
            : input.conversationId !== undefined ? { ...context, conversationId: input.conversationId } : context
          const access = new TerminalAccess(ctx.host, effCtx.conversationId)
          const scope = { restricted: false, ...await resolveScopeGuard(effCtx, access), access }
          access.check()
          return {
            items: manager.completeTerminals(input, scope).items.map((item) => ({
              ...item,
              label: ctx.host.redact(item.label),
              hint: ctx.host.redact(item.hint),
              reference: { ...item.reference, label: ctx.host.redact(item.reference.label), hint: ctx.host.redact(item.reference.hint) },
            })),
          }
        }, 'unscoped',
      )

      reg(
        'preset_models', 'preset-models', true,
        'List static and live-probed CLI model options for a terminal preset',
        'List static and live-probed CLI models available for a terminal preset',
        C.PRESET_MODELS_INPUT_SCHEMA, C.PRESET_MODELS_OUTPUT_SCHEMA, modelResource,
        (input, scope) => {
          const nodeId = input.nodeId?.trim() || 'local'
          scope.access.require(delivery => scope.access.node(nodeId, !delivery && input.presetId.trim() === 'agy' ? 'run' : 'read'))
          return manager.presetModels(input, scope)
        },
      )

      reg(
        'list_workspace_files', 'workspace-files', true,
        'List workspace files in a terminal directory',
        'List workspace files in a persistent terminal working directory',
        C.LIST_WORKSPACE_FILES_INPUT_SCHEMA, C.LIST_WORKSPACE_FILES_OUTPUT_SCHEMA, terminalResource('read'),
        async (input, scope, context) => {
          const session = manager.getOpenSession(input.id, scope)
          const checkFile = scope.access.workspace(session)
          scope.access.require(() => checkFile())
          assertNodeOnlineForSession(session, 'cannot list workspace files')
          const limit = workspaceLimit(input.limit)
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
          const items: C.TerminalWorkspaceFileItem[] = []
          for (const path of rankWorkspaceFiles(files, input.query ?? '', files.length)) {
            if (!canAccess(() => checkFile(path))) continue
            const idx = path.lastIndexOf('/')
            items.push({ path, name: posixBasename(path), dir: idx >= 0 ? path.slice(0, idx) : '', icon: workspaceFileIcon(path) })
            if (items.length === limit) break
          }
          return { items }
        },
      )

      reg(
        'preferences_get', 'preferences', true,
        'Get terminal keybindings and mobile toolbar preferences',
        'Get server-synced terminal keybindings and mobile toolbar preferences',
        C.PREFERENCES_GET_INPUT_SCHEMA, C.PREFERENCES_OUTPUT_SCHEMA, preferencesResource('read'), () => normalizePreferencesDoc(preferencesDoc.get()), 'unscoped',
      )

      reg(
        'preferences_save', 'preferences-save', false,
        'Save terminal keybindings and mobile toolbar preferences',
        'Save server-synced terminal keybindings and mobile toolbar preferences',
        C.PREFERENCES_SAVE_INPUT_SCHEMA, C.PREFERENCES_OUTPUT_SCHEMA, preferencesResource('manage'),
        (input, scope) => preferencesWrites.enqueue(async () => {
          scope.access.check()
          const next = applyPreferencesSave(preferencesDoc.get(), input, Date.now())
          preferencesDoc.set(next)
          await preferencesDoc.flush()
          return normalizePreferencesDoc(next)
        }), 'global-write',
      )

      reg(
        'resize', 'resize', false, 'Resize the live terminal and return observed pane dimensions', 'Resize the live terminal',
        C.RESIZE_INPUT_SCHEMA, C.VIEWPORT_OUTPUT_SCHEMA, terminalResource('control'), (input, scope) => manager.syncViewport(input, scope),
      )
      reg(
        'redraw', 'redraw', false, 'Trigger a TUI redraw without clearing scrollback', 'Redraw the live terminal',
        C.VIEWPORT_INPUT_SCHEMA, C.VIEWPORT_OUTPUT_SCHEMA, terminalResource('control'), (input, scope) => manager.syncViewport({ ...input, operation: 'redraw' }, scope),
      )
      reg(
        'resync', 'resync', false, 'Reattach if needed, refresh connected views and return the redacted live screen', 'Resync live terminal views',
        C.VIEWPORT_INPUT_SCHEMA, C.VIEWPORT_OUTPUT_SCHEMA, terminalResource('control'), (input, scope) => manager.syncViewport({ ...input, operation: 'resync' }, scope),
      )

      reg(
        'clear', 'clear', false,
        'Clear terminal viewport and tmux scrollback history (redraws only when alternate screen is active)',
        'Clear screen and tmux scrollback history for a persistent terminal',
        C.CLEAR_INPUT_SCHEMA, C.CLEAR_OUTPUT_SCHEMA, terminalResource('control'), (input, scope) => manager.clear(input, scope),
      )

      reg(
        'prune_exited', 'prune-exited', false,
        'Close all exited persistent terminals (optionally filtered by nodeId or clean exitCode === 0)',
        'Close exited persistent terminals and destroy their isolated tmux sessions',
        C.PRUNE_EXITED_INPUT_SCHEMA, C.PRUNE_EXITED_OUTPUT_SCHEMA, undefined, (input, scope) => manager.pruneExited(input, scope),
      )

      reg(
        'duplicate', 'duplicate', false,
        'Duplicate an existing open terminal in the same node and working directory, preserving its preset, model, and private launch configuration with a unique auto-generated title',
        'Duplicate an existing persistent terminal with the same node, directory, preset, and launch config',
        C.DUPLICATE_INPUT_SCHEMA, C.DUPLICATE_OUTPUT_SCHEMA, terminalResource('run'),
        (input, scope, context) => {
          const source = manager.getOpenSession(input.id, scope)
          scope.access.require(delivery => scope.access.assert(nodeResource.resolve(source), delivery ? 'read' : 'run'))
          return manager.duplicate(input, scope, context.conversationId)
        },
      )

      reg(
        'recent_workspaces', 'workspaces', true,
        'List deduplicated workspace directories discovered from active terminals and projects',
        'List recent workspace directories across active terminals and projects',
        C.RECENT_WORKSPACES_INPUT_SCHEMA, C.RECENT_WORKSPACES_OUTPUT_SCHEMA, undefined,
        async (input, scope) => {
          const filterNode = input.nodeId?.trim() || undefined
          const limit = workspaceLimit(input.limit)
          const byKey = new Map<string, { id: string; nodeId: string; cwd: string; sources: Set<C.TerminalRecentWorkspaceSource>; lastUsedAt: number; activeTerminalCount: number }>()
          const add = (rawNodeId: string | undefined, rawCwd: string | undefined, source: C.TerminalRecentWorkspaceSource, ts: number, isActive: boolean): void => {
            const nodeId = rawNodeId?.trim() || 'local'
            if (filterNode !== undefined && nodeId !== filterNode) return
            const cwd = normalizeWorkspaceCwd(rawCwd ?? '')
            if (cwd.length === 0) return
            const key = `${nodeId}\0${cwd}`
            const entry = byKey.get(key) ?? { id: key, nodeId, cwd, sources: new Set<C.TerminalRecentWorkspaceSource>(), lastUsedAt: ts, activeTerminalCount: 0 }
            entry.sources.add(source)
            if (ts > entry.lastUsedAt) entry.lastUsedAt = ts
            if (isActive) entry.activeTerminalCount += 1
            byKey.set(key, entry)
          }
          for (const term of manager.list(filterNode !== undefined ? { nodeId: filterNode } : undefined, scope).items) {
            add(term.nodeId, term.cwd, 'terminal', Math.max(term.lastActivityAt ?? 0, term.createdAt), true)
          }
          for (const { impl } of ctx.consume<ProjectContextCapability>(PROJECT_CONTEXT_CAPABILITY_ID)) {
            for (const project of impl.list()) {
              if (project.archivedAt !== undefined || !canAccess(() => scope.access.assert([{ provider: PROJECTS_PLUGIN_ID, kind: 'project', id: project.id }], 'read'))) continue
              for (const resource of project.resources) {
                if (resource.kind !== 'workspace' || !canAccess(() => {
                  scope.access.node(resource.nodeId, 'read')
                  scope.access.workspace(resource)()
                })) continue
                add(resource.nodeId, resource.cwd, 'project', 0, false)
              }
            }
          }
          const scoped = filterTerminalsByScope(scope, Array.from(byKey.values())).sort(
            (a, b) => b.lastUsedAt - a.lastUsedAt || b.activeTerminalCount - a.activeTerminalCount || a.cwd.localeCompare(b.cwd),
          )
          const items: C.TerminalRecentWorkspaceItem[] = scoped.slice(0, limit).map((e) => {
            const cwd = ctx.host.redact(e.cwd)
            return { nodeId: e.nodeId, cwd, folder: extractTerminalFolderName(cwd), sources: Array.from(e.sources), lastUsedAt: e.lastUsedAt, activeTerminalCount: e.activeTerminalCount }
          })
          return { items }
        },
      )

      const uploadAttachment = async (
        id: string, caller: TerminalScopeGuardContext | undefined, context: Pick<PluginActionContext, 'conversationId' | 'signal'>,
        read: (session: C.TerminalSession) => Promise<TerminalAttachmentSource>,
      ) => {
        const session = manager.getOpenSession(id, caller)
        const access = caller?.access ?? new TerminalAccess(ctx.host)
        access.require(delivery => {
          access.terminal(session, delivery ? 'read' : 'write')
          if (!delivery) access.node(session.nodeId, 'write')
        })
        const owner = session.conversationId === context.conversationId ? undefined : await resolveScopeGuard({ conversationId: session.conversationId }, access)
        manager.getOpenSession(id, owner)
        assertNodeOnlineForSession(session, 'cannot store attachment')
        // A terminal created by an unrestricted caller may have a symlinked cwd inside a restricted caller's workspace.
        let canonicalCwd: string | undefined
        for (const scope of [caller, owner]) {
          if (!scope?.restricted) continue
          const verified = await assertCreateAllowedByScope({
            nodeId: session.nodeId, cwd: session.cwd, presets: [],
            scope: { ...scope, canonicalizePath: provider.canonicalizePath },
          })
          if (!verified?.canonicalTarget || (canonicalCwd !== undefined && canonicalCwd !== verified.canonicalTarget)) {
            throw new HelmxError('path_outside_workspace', 'Cannot verify the terminal attachment directory', 403)
          }
          canonicalCwd = verified.canonicalTarget
        }
        const target = canonicalCwd ? { ...session, cwd: canonicalCwd } : session
        access.check()
        const source = await read(target)
        const result = await attachmentStore.writeAttachment({
          session: target, ...source, restricted: canonicalCwd !== undefined, signal: context.signal,
          assertSessionStillOpen: () => {
            access.check()
            for (const conversationId of [context.conversationId, session.conversationId]) {
              if (conversationId !== undefined && !getConversationOrUndefined(ctx.host, conversationId)) {
                throw new HelmxError('path_outside_workspace', `Cannot verify attachment scope for missing conversation #${conversationId}`, 403)
              }
            }
            manager.getOpenSession(id, caller)
            manager.getOpenSession(id, owner)
          },
        })
        access.deliver()
        manager.getOpenSession(id, caller)
        return { session, result }
      }

      reg(
        'upload_attachment', 'upload-attachment', false,
        'Store an authorized artifact or terminal workspace file as a managed attachment on the terminal node without sending input',
        'Upload an artifact or workspace file to managed terminal storage',
        C.UPLOAD_ATTACHMENT_INPUT_SCHEMA, C.UPLOAD_ATTACHMENT_OUTPUT_SCHEMA, terminalResource('write'),
        async (input, scope, context) => {
          if (input.artifactId !== undefined && context.conversationId === undefined) scope.access.conversation(input.conversationId)
          const { session, result } = await uploadAttachment(input.id, scope, context, target => {
            const path = input.sourcePath
            if (path !== undefined) {
              if (!isWorkspaceRelativePath(path)) throw new HelmxError('validation_error', 'Expected a workspace-relative sourcePath', 400)
              const session = manager.getOpenSession(input.id, scope)
              const checkFile = scope.access.workspace(session)
              scope.access.require(() => checkFile(path))
            }
            return readAttachmentSource(ctx.host, target, input, context, id => {
              if (getConversationOrUndefined(ctx.host, id)) scope.access.conversation(id)
            })
          })
          return { id: session.id, nodeId: session.nodeId, ...result }
        },
      )
      // Binary Route: Uploaded / Pasted / Dropped Attachment
      ctx.route({
        method: 'POST',
        path: TERMINAL_ATTACHMENT_ROUTE_PATH,
        async handler(req, { params }) {
          const id = (params['id'] ?? '').trim()
          if (id.length === 0) throw new HelmxError('validation_error', 'Terminal ID is required for attachment upload', 400)
          const rawFilename = new URL(req.url, 'http://localhost').searchParams.get('name') ?? undefined
          const { result } = await uploadAttachment(id, undefined, { signal: req.signal }, async () => ({
            bytes: await readAttachmentUploadStreamWithLimit(req, MAX_TERMINAL_ATTACHMENT_BYTES, { allowEmpty: !!rawFilename?.trim() }),
            filename: rawFilename, contentType: req.headers.get('content-type') ?? undefined,
          }))
          return new Response(JSON.stringify(result), { status: 201, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' } })
        },
      })

      // Ecosystem Capabilities
      ctx.provide<TerminalWorkspaceResolverCapability>(TERMINAL_WORKSPACE_RESOLVER_CAPABILITY_ID, {
        resolveWorkspace(terminalId) {
          const workspace = manager.resolveWorkspace(terminalId)
          if (workspace) new TerminalAccess(ctx.host).terminal(workspace, 'read')
          return workspace
        },
      })

      ctx.provide<PluginContextResolver>(HELMX_CONTEXT_RESOLVER_CAPABILITY_ID, {
        assertBeforeCommit({ reference, conversationId }) {
          validateTerminalReference(reference)
          const access = new TerminalAccess(ctx.host, conversationId)
          access.conversation(conversationId)
          access.terminal(manager.getOpenSession(reference.id), 'read')
        },
        async resolve({ reference, conversation, maxBytes, signal }) {
          if (signal?.aborted) throw new HelmxError('aborted', 'Terminal context resolution aborted', 499)
          validateTerminalReference(reference)
          const access = new TerminalAccess(ctx.host, conversation.id)
          access.conversation(conversation.id)
          access.require(() => access.terminal(manager.getOpenSession(reference.id), 'read'))
          const scope = await resolveScopeGuardForConversation(conversation)
          access.check()
          const result = await manager.read({ id: reference.id, lines: C.DEFAULT_READ_LINES, ansi: false }, scope)
          access.deliver()
          const redacted = ctx.host.redact(result.content)
          const header = `[Terminal ${result.id} | state=${result.processState} | source=${result.source}]\n`
          const full = `${header}${redacted}`
          const totalBytes = Buffer.byteLength(full, 'utf8')
          const readMoreHint = `Use run_action with builtin:terminal.read ${JSON.stringify({ id: result.id, lines: 300 })} to read more terminal scrollback.`
          if (totalBytes <= maxBytes) return { content: full, totalBytes, readMoreHint }
          const budget = maxBytes - Buffer.byteLength(header)
          const content = budget <= 0 ? truncateUtf8(header, maxBytes) : header + terminalExcerpt(redacted, budget)
          return { content, totalBytes, readMoreHint }
        },
      })

      const toTerminalSearchItem = (item: C.TerminalViewItem, score: number): PluginSearchItem => {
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

      const resolveSearchScope = async (conversationId: number | undefined): Promise<TerminalScopeGuardContext> => {
        const access = new TerminalAccess(ctx.host, conversationId)
        try {
          const scope = await resolveScopeGuard({ conversationId }, access)
          access.check()
          return { restricted: false, ...scope, access }
        } catch (error) {
          if (error instanceof HelmxError && ['path_outside_workspace', 'resource_forbidden'].includes(error.code)) return { restricted: true }
          throw error
        }
      }

      ctx.provide<PluginSearchProvider>(HELMX_SEARCH_CAPABILITY_ID, {
        meta: { label: { en: 'Terminals', 'zh-CN': '终端' }, icon: 'terminal', surfaces: ['nodes', 'conversation'] },
        async search(input, signal) {
          if (signal.aborted) return []
          const scope = await resolveSearchScope(input.surface?.conversationId ?? input.conversationId)
          if (signal.aborted) return []
          const activeNodeId = input.surface?.kind === 'nodes' ? input.surface.entityId : undefined
          return rankSearchCandidates<C.TerminalViewItem, PluginSearchItem>({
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
