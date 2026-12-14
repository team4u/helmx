/**
 * `builtin:terminal`: persistent cross-node interactive Web terminals backed by
 * per-Hub isolated `tmux -L helmx-<ownerId> -f /dev/null -C` over EnvFabric
 * `openPipeProcess` (`/ws/node-pipe`) and transport-neutral `ctx.channel`
 * (`/ws/plugins/builtin:terminal/attach`).
 *
 * Responsibilities:
 * - Zero native dependencies on `@helmx/node` (pure JS `birpc` + `ws` only);
 * - Single Hub-side `TerminalActor` per active terminal fanning out to attached
 *   browsers with per-client backpressure and honest best-effort hydration;
 * - Declarative presets (`shell`, `agy`, `claude`, `codex`, plus custom CRUD);
 * - Three-axis orthogonal status model (`processState`, `agentSignal`, `unreadAttention`)
 *   projected to the lightweight global `summary` doc for Activity Rail badges;
 * - 17 public 5-surface actions (`visibility: 'public'`, `exposeToPrompt: false`)
 *   with `Profile.restrictToCwd` enforcement, `requestId` dedup, `generation` CAS,
 *   cancellable `wait`, and server-synced shortcut/toolbar preferences;
 * - 7 host & ecosystem integrations (Activity Rail badge, Workspace screen with
 *   `workspaceTabs`, Workbench panel, Node detail slot, Settings panel, `@`
 *   composer completer + context resolver, `Mod+K` search + commands, managed skill).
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
import {
  createWorkspaceFileCache,
  posixBasename,
  rankWorkspaceFiles,
  scanWorkspaceFiles,
  workspaceFileIcon,
} from './mentions/workspace-files.js'
import {
  compactOneLine,
  descendingSuggestScore,
  normalizeSearchLimit,
  rankSearchCandidates,
} from './search-utils.js'
import {
  TERMINAL_WORKSPACE_RESOLVER_CAPABILITY_ID,
  type TerminalWorkspaceResolverCapability,
} from './contracts.js'
import { getConversationOrUndefined } from './shared-helpers.js'
import {
  MAX_TERMINAL_ATTACHMENT_BYTES,
  TERMINAL_ATTACHMENT_ROUTE_PATH,
  TerminalAttachmentStore,
  readAttachmentUploadStreamWithLimit,
} from './terminal/attachments.js'
import {
  TerminalManager,
  type CreateTerminalInput,
  type DuplicateTerminalInput,
  type ReadTerminalInput,
  type SendTerminalInput,
  type TerminalExecResult,
  type TerminalNodeDescriptor,
  type TerminalPipeProvider,
  type WaitTerminalInput,
} from './terminal/actor.js'
import {
  ALLOWED_NAMED_KEYS,
  CLEAR_INPUT_SCHEMA,
  CLEAR_OUTPUT_SCHEMA,
  CLOSE_INPUT_SCHEMA,
  CLOSE_OUTPUT_SCHEMA,
  COMPLETE_TERMINALS_INPUT_SCHEMA,
  COMPLETE_TERMINALS_OUTPUT_SCHEMA,
  CREATE_INPUT_SCHEMA,
  CREATE_OUTPUT_SCHEMA,
  DEFAULT_MOBILE_TOOLBAR_IDS,
  DEFAULT_READ_LINES,
  DEFAULT_TERMINAL_KEYBINDINGS,
  DEFAULT_TERMINAL_PREFERENCES_DOC,
  DEFAULT_WAIT_TIMEOUT_MS,
  DUPLICATE_INPUT_SCHEMA,
  DUPLICATE_OUTPUT_SCHEMA,
  LIST_INPUT_SCHEMA,
  LIST_OUTPUT_SCHEMA,
  MARK_READ_INPUT_SCHEMA,
  MARK_READ_OUTPUT_SCHEMA,
  LIST_WORKSPACE_FILES_INPUT_SCHEMA,
  LIST_WORKSPACE_FILES_OUTPUT_SCHEMA,
  MAX_KEYBINDINGS,
  MAX_KEYBINDING_STEPS,
  MAX_MOBILE_TOOLBAR_IDS,
  MAX_PRESETS,
  MAX_READ_LINES,
  MAX_SEND_TEXT_BYTES,
  MAX_STEP_DELAY_MS,
  MAX_STEP_TEXT_LENGTH,
  MAX_TERMINALS,
  MAX_WAIT_TIMEOUT_MS,
  MODEL_ID_PATTERN,
  PREFERENCES_GET_INPUT_SCHEMA,
  PREFERENCES_OUTPUT_SCHEMA,
  PREFERENCES_SAVE_INPUT_SCHEMA,
  PRESETS_LIST_INPUT_SCHEMA,
  PRESETS_LIST_OUTPUT_SCHEMA,
  PRESET_DELETE_INPUT_SCHEMA,
  PRESET_DELETE_OUTPUT_SCHEMA,
  PRESET_MODELS_INPUT_SCHEMA,
  PRESET_MODELS_OUTPUT_SCHEMA,
  PRESET_SAVE_INPUT_SCHEMA,
  PRESET_SAVE_OUTPUT_SCHEMA,
  PROBE_NODE_INPUT_SCHEMA,
  PROBE_NODE_OUTPUT_SCHEMA,
  PRUNE_EXITED_INPUT_SCHEMA,
  PRUNE_EXITED_OUTPUT_SCHEMA,
  READ_INPUT_SCHEMA,
  READ_OUTPUT_SCHEMA,
  RECENT_WORKSPACES_INPUT_SCHEMA,
  RECENT_WORKSPACES_OUTPUT_SCHEMA,
  RENAME_INPUT_SCHEMA,
  RENAME_OUTPUT_SCHEMA,
  RESERVED_ENV_KEYS,
  RESTART_INPUT_SCHEMA,
  RESTART_OUTPUT_SCHEMA,
  SEND_INPUT_SCHEMA,
  SEND_OUTPUT_SCHEMA,
  TERMINAL_CHANNEL_ID,
  TERMINAL_IDENTITY_DOC,
  TERMINAL_LAUNCH_DOC,
  TERMINAL_PANEL_ID,
  TERMINAL_PLUGIN_ID,
  TERMINAL_PREFERENCES_DOC,
  TERMINAL_PRESETS_DOC,
  TERMINAL_SCREEN_ID,
  TERMINAL_SESSIONS_DOC,
  TERMINAL_SKILL_ID,
  TERMINAL_SUMMARY_DOC,
  WAIT_INPUT_SCHEMA,
  WAIT_OUTPUT_SCHEMA,
  type NodeTmuxCapabilities,
  type TerminalAgentSignal,
  type TerminalAgentSignalConfidence,
  type TerminalAgentSignalKind,
  type TerminalAgentSignalSource,
  type TerminalAttentionTone,
  type TerminalBracketedPasteMode,
  type TerminalChannelGrantedScope,
  type TerminalClearResult,
  type TerminalClientControlMessage,
  type TerminalCompletionItem,
  type TerminalDesiredState,
  type TerminalDetailedRuntime,
  type TerminalIdentityDoc,
  type TerminalKeybinding,
  type TerminalKeybindingStep,
  type TerminalKeybindingStepKind,
  type TerminalKeybindingTarget,
  type TerminalLaunchConfig,
  type TerminalLaunchDoc,
  type TerminalPreferencesDoc,
  type TerminalPreset,
  type TerminalPresetModelItem,
  type TerminalPresetModelOption,
  type TerminalPresetModelsResult,
  type TerminalPresetsDoc,
  type TerminalProbeNodeResult,
  type TerminalProbePresetAvailability,
  type TerminalProcessState,
  type TerminalPruneExitedResult,
  type TerminalReadResult,
  type TerminalReadSource,
  type TerminalRecentWorkspaceItem,
  type TerminalRecentWorkspaceSource,
  type TerminalRecentWorkspacesResult,
  type TerminalSendStep,
  type TerminalServerControlMessage,
  type TerminalSession,
  type TerminalSessionsDoc,
  type TerminalStatusStrategy,
  type TerminalSummaryDoc,
  type TerminalSummaryEntry,
  type TerminalViewItem,
  type TerminalWaitMatchedTarget,
  type TerminalWaitResult,
  type TerminalWaitStatus,
  type TerminalWaitTarget,
  type TerminalWorkspaceFileItem,
} from './terminal/contracts.js'
import {
  applyPreferencesSave,
  extractTerminalFolderName,
  filterTerminalsByScope,
  normalizePreferencesDoc,
  normalizeWorkspaceCwd,
  type PresetSaveInput,
  type TerminalPreferencesSaveInput,
  type TerminalScopeGuardContext,
} from './terminal/presets.js'
import { clampCols, clampRows } from './terminal/tmux-commands.js'

export {
  ALLOWED_NAMED_KEYS,
  DEFAULT_MOBILE_TOOLBAR_IDS,
  DEFAULT_READ_LINES,
  DEFAULT_TERMINAL_KEYBINDINGS,
  DEFAULT_TERMINAL_PREFERENCES_DOC,
  DEFAULT_WAIT_TIMEOUT_MS,
  MAX_KEYBINDINGS,
  MAX_KEYBINDING_STEPS,
  MAX_MOBILE_TOOLBAR_IDS,
  MAX_PRESETS,
  MAX_READ_LINES,
  MAX_SEND_TEXT_BYTES,
  MAX_STEP_DELAY_MS,
  MAX_STEP_TEXT_LENGTH,
  MAX_TERMINALS,
  MAX_WAIT_TIMEOUT_MS,
  MODEL_ID_PATTERN,
  RESERVED_ENV_KEYS,
  TERMINAL_CHANNEL_ID,
  TERMINAL_IDENTITY_DOC,
  TERMINAL_LAUNCH_DOC,
  TERMINAL_PANEL_ID,
  TERMINAL_PLUGIN_ID,
  TERMINAL_PREFERENCES_DOC,
  TERMINAL_PRESETS_DOC,
  TERMINAL_SCREEN_ID,
  TERMINAL_SESSIONS_DOC,
  TERMINAL_SKILL_ID,
  TERMINAL_SUMMARY_DOC,
  type NodeTmuxCapabilities,
  type TerminalAgentSignal,
  type TerminalAgentSignalConfidence,
  type TerminalAgentSignalKind,
  type TerminalAgentSignalSource,
  type TerminalAttentionTone,
  type TerminalBracketedPasteMode,
  type TerminalChannelGrantedScope,
  type TerminalClearResult,
  type TerminalClientControlMessage,
  type TerminalCompletionItem,
  type TerminalDesiredState,
  type TerminalDetailedRuntime,
  type TerminalIdentityDoc,
  type TerminalKeybinding,
  type TerminalKeybindingStep,
  type TerminalKeybindingStepKind,
  type TerminalKeybindingTarget,
  type TerminalLaunchConfig,
  type TerminalLaunchDoc,
  type TerminalPreferencesDoc,
  type TerminalPreset,
  type TerminalPresetModelItem,
  type TerminalPresetModelOption,
  type TerminalPresetModelsResult,
  type TerminalPresetsDoc,
  type TerminalProbeNodeResult,
  type TerminalProbePresetAvailability,
  type TerminalProcessState,
  type TerminalPruneExitedResult,
  type TerminalReadResult,
  type TerminalReadSource,
  type TerminalRecentWorkspaceItem,
  type TerminalRecentWorkspaceSource,
  type TerminalRecentWorkspacesResult,
  type TerminalSendStep,
  type TerminalServerControlMessage,
  type TerminalSession,
  type TerminalSessionsDoc,
  type TerminalStatusStrategy,
  type TerminalSummaryDoc,
  type TerminalSummaryEntry,
  type TerminalViewItem,
  type TerminalWaitMatchedTarget,
  type TerminalWaitResult,
  type TerminalWaitStatus,
  type TerminalWaitTarget,
  type TerminalWorkspaceFileItem,
}

const TERMINAL_XTERM_NPM_SPECS = [
  '@xterm/xterm',
  '@xterm/addon-fit',
  '@xterm/addon-search',
  '@xterm/addon-web-links',
  '@xterm/addon-webgl',
] as const

const MAX_EXEC_OUTPUT_BYTES = 2 * 1024 * 1024
const MAX_DIAGNOSTIC_LOG_READ_BYTES = 256 * 1024
const DEFAULT_DIAGNOSTIC_LOG_TAIL_BYTES = 4096

function defaultExecCwdForPlatform(nodeId: string, platform: string | undefined): string {
  if (platform === 'win32') {
    return nodeId === 'local' ? (process.env['SystemRoot'] || 'C:\\') : 'C:\\Windows'
  }
  return '/'
}

function resolvePluginsPackageRoot(): string {
  let root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
  for (;;) {
    if (existsSync(join(root, 'node_modules', '@xterm', 'xterm', 'package.json'))) return root
    const parent = dirname(root)
    if (parent === root) break
    root = parent
  }
  throw new HelmxError(
    'terminal_dependency_missing',
    'the built-in Terminal plugin frontend @xterm/xterm build dependency is not installed',
    500,
  )
}

function buildSourceModeNpmDependencies(): Record<string, string> {
  const pkgRoot = resolvePluginsPackageRoot()
  const deps: Record<string, string> = {}
  for (const spec of TERMINAL_XTERM_NPM_SPECS) {
    deps[spec] = pkgRoot
  }
  return deps
}

function readTerminalSkillAsset() {
  return loadManagedSkillAsset({
    pluginId: TERMINAL_PLUGIN_ID,
    skillId: TERMINAL_SKILL_ID,
    relativeDir: 'terminal/skill',
    missingErrorCode: 'terminal_skill_missing',
  })
}

function buildTerminalDeepLink(id: string): string {
  return `screen:${TERMINAL_PLUGIN_ID}/${TERMINAL_SCREEN_ID}?id=${encodeURIComponent(id)}`
}

function truncateUtf8ToBudget(text: string, maxBytes: number): { content: string; truncated: boolean } {
  if (maxBytes <= 0) return { content: '', truncated: text.length > 0 }
  const totalBytes = Buffer.byteLength(text, 'utf8')
  if (totalBytes <= maxBytes) return { content: text, truncated: false }
  const lines = text.split('\n')
  // Keep the most recent tail lines within the UTF-8 byte budget for terminal context.
  const kept: string[] = []
  let used = 0
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i]!
    const lineBytes = Buffer.byteLength(line, 'utf8') + (kept.length > 0 ? 1 : 0)
    if (used + lineBytes > maxBytes) {
      if (kept.length === 0) {
        const sliced = Buffer.from(line, 'utf8').subarray(0, maxBytes).toString('utf8')
        kept.unshift(sliced)
      }
      break
    }
    kept.unshift(line)
    used += lineBytes
  }
  return { content: kept.join('\n'), truncated: true }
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
          platform:
            match.platform ??
            ctx.host.nodeIpc.nodePlatform?.(nodeId) ??
            (nodeId === 'local' ? process.platform : undefined),
        }
      }
      // Fall back to explicit local descriptor if a minimal host omitted local from listNodes.
      if (nodeId === 'local') {
        return { id: 'local', online: true, platform: process.platform }
      }
      return undefined
    }
    if (nodeId === 'local') {
      return { id: 'local', online: true, platform: process.platform }
    }
    const online = ctx.host.nodeIpc.isOnline(nodeId)
    const platform = ctx.host.nodeIpc.nodePlatform?.(nodeId)
    if (!online && platform === undefined) return undefined
    return { id: nodeId, online, platform }
  }

  const exec = async (
    nodeId: string,
    command: string,
    args: readonly string[],
    options?: {
      cwd?: string
      env?: Record<string, string>
      unsetEnv?: readonly string[]
      detached?: boolean
      timeoutMs?: number
      detachable?: boolean
    },
  ): Promise<TerminalExecResult> => {
    const timeoutMs = Math.max(1_000, Math.min(60_000, options?.timeoutMs ?? 15_000))
    const platform = getNodeInfo(nodeId)?.platform
    const cwd = options?.cwd ?? defaultExecCwdForPlatform(nodeId, platform)
    let pipe
    try {
      pipe = await ctx.host.openPipeProcess(nodeId, {
        command,
        args,
        cwd,
        ...(options?.env !== undefined ? { env: options.env } : {}),
        ...(options?.unsetEnv !== undefined && options.unsetEnv.length > 0
          ? { unsetEnv: options.unsetEnv }
          : {}),
        detached: options?.detached === true,
        // Only forward an explicit opt-in so ordinary exec pipes keep their tracked (blocking) shape.
        ...(options?.detachable === true ? { detachable: true } : {}),
        timeoutMs,
      })
    } catch (err) {
      if (err instanceof HelmxError) {
        // Propagate node connectivity, draining, capability, validation, and pipe transport errors honestly.
        if (
          err.code === 'node_offline' ||
          err.code === 'node_draining' ||
          err.code === 'node_capability_unsupported' ||
          err.code === 'not_found' ||
          err.code === 'validation_error' ||
          err.code === 'not_supported' ||
          err.code === 'node_pipe_timeout' ||
          err.code === 'node_pipe_open_failed' ||
          err.code === 'node_pipe_closed' ||
          err.code === 'node_pipe_protocol_error' ||
          err.code === 'aborted'
        ) {
          throw err
        }
      }
      return {
        stdout: '',
        stderr: err instanceof Error ? err.message : String(err),
        exitCode: 127,
      }
    }

    const stdoutChunks: Buffer[] = []
    const stderrChunks: Buffer[] = []
    let stdoutBytes = 0
    let stderrBytes = 0

    pipe.stdout.on('data', (chunk: Buffer | Uint8Array | string) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      if (stdoutBytes < MAX_EXEC_OUTPUT_BYTES) {
        stdoutChunks.push(buf)
        stdoutBytes += buf.length
      }
    })
    pipe.stderr.on('data', (chunk: Buffer | Uint8Array | string) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      if (stderrBytes < MAX_EXEC_OUTPUT_BYTES) {
        stderrChunks.push(buf)
        stderrBytes += buf.length
      }
    })

    const waitForStreamEnd = (
      stream: NodeJS.ReadableStream & { readableEnded?: boolean; destroyed?: boolean },
    ): Promise<void> => {
      if (stream.readableEnded || stream.destroyed) return Promise.resolve()
      return new Promise<void>((resolve) => {
        let settled = false
        const done = (): void => {
          if (settled) return
          settled = true
          clearTimeout(drainTimer)
          stream.removeListener('end', done)
          stream.removeListener('close', done)
          stream.removeListener('error', done)
          resolve()
        }
        const drainTimer = setTimeout(done, 1_000)
        drainTimer.unref?.()
        stream.once('end', done)
        stream.once('close', done)
        stream.once('error', done)
      })
    }

    const stdoutDone = waitForStreamEnd(pipe.stdout)
    const stderrDone = waitForStreamEnd(pipe.stderr)

    // Close stdin immediately for one-shot commands so processes waiting on EOF complete promptly.
    try {
      pipe.stdin.end()
    } catch {
      // Ignore already-ended stdin.
    }

    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      try {
        pipe.kill('SIGKILL')
      } catch {
        // Ignore.
      }
      pipe.close()
    }, timeoutMs)
    timer.unref?.()

    try {
      const exit = await pipe.exited
      clearTimeout(timer)
      if (!timedOut) {
        await Promise.all([stdoutDone, stderrDone])
      }
      const stdout = Buffer.concat(stdoutChunks).toString('utf8')
      const stderr = Buffer.concat(stderrChunks).toString('utf8')
      return {
        stdout,
        stderr: timedOut ? `${stderr}\ncommand timed out after ${timeoutMs}ms`.trim() : stderr,
        exitCode: timedOut ? null : exit.exitCode,
      }
    } catch (err) {
      clearTimeout(timer)
      const stdout = Buffer.concat(stdoutChunks).toString('utf8')
      const stderr = Buffer.concat(stderrChunks).toString('utf8')
      const message = err instanceof Error ? err.message : String(err)
      return {
        stdout,
        stderr: stderr.length > 0 ? `${stderr}\n${message}` : message,
        exitCode: null,
      }
    }
  }

  const canonicalizePath = async (nodeId: string, targetPath: string): Promise<string> =>
    ctx.host.scopedFs({ nodeId, rootPath: targetPath }).canonicalRoot()

  const readTextFileTail = async (
    nodeId: string,
    dirPath: string,
    fileName: string,
    maxBytes = DEFAULT_DIAGNOSTIC_LOG_TAIL_BYTES,
  ): Promise<string | undefined> => {
    try {
      const budget = Math.max(256, Math.min(MAX_DIAGNOSTIC_LOG_READ_BYTES, Math.floor(maxBytes)))
      const { content } = await ctx.host.scopedFs({ nodeId, rootPath: dirPath }).readText(fileName, {
        maxBytes: MAX_DIAGNOSTIC_LOG_READ_BYTES,
      })
      const trimmed = content.trim()
      if (trimmed.length === 0) return undefined
      const buf = Buffer.from(trimmed, 'utf8')
      if (buf.length <= budget) return trimmed
      // Slice the tail without cutting a multi-byte UTF-8 sequence in half at the start boundary.
      let start = buf.length - budget
      while (start < buf.length && (buf[start]! & 0xc0) === 0x80) start += 1
      return buf.subarray(start).toString('utf8').trim() || undefined
    } catch {
      return undefined
    }
  }

  const redactText = (text: string): string =>
    typeof ctx.host.redact === 'function' ? ctx.host.redact(text) : text

  return {
    getNodeInfo,
    openPipeProcess: (nodeId, input) => ctx.host.openPipeProcess(nodeId, input),
    exec,
    execEnv: (req, opts) =>
      ctx.host.execEnv(
        {
          command: req.command,
          ...(req.nodeId !== undefined ? { nodeId: req.nodeId } : {}),
          ...(req.cwd !== undefined ? { cwd: req.cwd } : {}),
          ...(req.timeoutMs !== undefined ? { timeoutMs: req.timeoutMs } : {}),
        },
        opts,
      ),
    canonicalizePath,
    readTextFileTail,
    redactText,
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

export function createTerminalPlugin(): PluginDefinition {
  const assets = resolvePluginClientAssets(
    TERMINAL_PLUGIN_ID,
    'terminal',
    'terminal_plugin_client_missing',
  )
  return {
    id: TERMINAL_PLUGIN_ID,
    name: { en: 'Terminals', 'zh-CN': '终端' },
    description: {
      en: 'Persistent cross-node interactive Web terminals (tmux control mode) for shells and CLI agents (agy, claude, codex, and custom presets).',
      'zh-CN': '基于跨节点持久 tmux 控制模式的交互式 Web 终端，支持本地与远端节点运行 Shell 及 agy / claude / codex 等 CLI Agent。',
    },
    icon: 'terminal',
    version: '0.1.0',
    ...assets,
    // Prebuilt dist-client bundles @xterm/* into static chunks; source-mode npmDependencies is only used when compiling from src.
    ...(assets.prebuiltClientDir === undefined
      ? { npmDependencies: buildSourceModeNpmDependencies() }
      : {}),
    definePlugin(ctx) {
      const identityDoc = ctx.doc<TerminalIdentityDoc>(
        TERMINAL_IDENTITY_DOC,
        { ownerId: '', createdAt: 0 },
        { public: false, durable: true },
      )
      const sessionsDoc = ctx.doc<TerminalSessionsDoc>(
        TERMINAL_SESSIONS_DOC,
        { items: [] },
        { public: true, durable: true },
      )
      const presetsDoc = ctx.doc<TerminalPresetsDoc>(
        TERMINAL_PRESETS_DOC,
        { items: [] },
        { public: true, durable: true },
      )
      // Launch configuration (command / args / env) may carry credentials passed via `env`:
      // it lives ONLY in this private doc and is never projected into public docs, SSE, or DTOs.
      const launchDoc = ctx.doc<TerminalLaunchDoc>(
        TERMINAL_LAUNCH_DOC,
        { sessions: {}, presets: {} },
        { public: false, durable: true },
      )
      const summaryDoc = ctx.doc<TerminalSummaryDoc>(
        TERMINAL_SUMMARY_DOC,
        {
          attentionCount: 0,
          attentionTone: 'neutral',
          hasWorking: false,
          terminals: [],
        },
        { public: true, durable: false },
      )
      const preferencesDoc = ctx.doc<TerminalPreferencesDoc>(
        TERMINAL_PREFERENCES_DOC,
        DEFAULT_TERMINAL_PREFERENCES_DOC,
        { public: true, durable: true },
      )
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
        provider,
        identityDoc,
        sessionsDoc,
        presetsDoc,
        launchDoc,
        summaryDoc,
        redact: (text) => ctx.host.redact(text),
        onSessionsRemoved: (removed) => attachmentStore.cleanupSessions(removed),
      })

      /** Resolve a conversation into a `TerminalScopeGuardContext`; fail-closed on any doubt. */
      const resolveScopeGuardForConversation = async (conv: ConversationSummary): Promise<TerminalScopeGuardContext | undefined> => {
        let profile: Profile | undefined
        try {
          profile = await ctx.host.profiles.get(conv.profileId)
        } catch (err) {
          // Fail-closed: an unreadable profile cannot prove the conversation is unrestricted.
          throw new HelmxError(
            'path_outside_workspace',
            `path_outside_workspace: failed to load profile '${conv.profileId}' for conversation #${conv.id}; refusing to operate with an unverified scope (${err instanceof Error ? err.message : String(err)})`,
            403,
            { conversationId: conv.id, profileId: conv.profileId },
          )
        }
        if (profile === undefined) {
          throw new HelmxError(
            'path_outside_workspace',
            `path_outside_workspace: profile '${conv.profileId}' for conversation #${conv.id} no longer exists; refusing to operate with an unverified scope`,
            403,
            { conversationId: conv.id, profileId: conv.profileId },
          )
        }
        if (profile.restrictToCwd !== true) return undefined
        const convNodeId = conv.nodeId ?? 'local'
        const rawPlatform =
          ctx.host.nodeIpc.nodePlatform?.(convNodeId) ??
          (convNodeId === 'local' ? process.platform : 'linux')
        return {
          restricted: true,
          conversationNodeId: convNodeId,
          conversationCwd: conv.cwd,
          platform: rawPlatform === 'win32' ? 'win32' : 'posix',
        }
      }

      const resolveScopeGuard = async (
        context: PluginActionContext,
      ): Promise<TerminalScopeGuardContext | undefined> => {
        if (context.conversationId === undefined) return undefined
        const conv = getConversationOrUndefined(ctx.host, context.conversationId)
        if (conv === undefined) {
          // Fail-closed: a missing conversation cannot be verified as unrestricted.
          throw new HelmxError(
            'path_outside_workspace',
            `path_outside_workspace: conversation #${context.conversationId} not found; refusing to operate with an unverified scope`,
            403,
            { conversationId: context.conversationId },
          )
        }
        return resolveScopeGuardForConversation(conv)
      }

      /**
       * Global terminal presets & shortcut preferences are writable from CLI, Web UI,
       * and unrestricted conversations, while restricted conversations (`Profile.restrictToCwd`)
       * and unverified/missing conversations are refused fail-closed with `403 path_outside_workspace`.
       */
      const assertGlobalConfigWriteAllowed = async (
        context: PluginActionContext,
        actionName: string,
      ): Promise<void> => {
        const scope = await resolveScopeGuard(context)
        if (scope?.restricted === true) {
          throw new HelmxError(
            'path_outside_workspace',
            `path_outside_workspace: ${actionName} modifies global terminal configuration and is not allowed under Profile.restrictToCwd (conversation #${context.conversationId})`,
            403,
            { conversationId: context.conversationId, action: actionName },
          )
        }
      }

      // ---------------------------------------------------------------------
      // Interactive WebSocket Channel (`builtin:terminal` / `attach`)
      // ---------------------------------------------------------------------
      ctx.channel<TerminalChannelGrantedScope>({
        id: TERMINAL_CHANNEL_ID,
        authorizeTicket(rawScope) {
          if (rawScope === null || typeof rawScope !== 'object' || Array.isArray(rawScope)) {
            throw new HelmxError(
              'validation_error',
              'channel ticket scope must be an object containing terminalId',
              400,
            )
          }
          const rec = rawScope as Record<string, unknown>
          const keys = Object.keys(rec)
          if (keys.some((k) => k !== 'terminalId' && k !== 'cols' && k !== 'rows')) {
            throw new HelmxError(
              'validation_error',
              'channel ticket scope only accepts terminalId, cols, and rows',
              400,
            )
          }
          const terminalId = typeof rec['terminalId'] === 'string' ? rec['terminalId'].trim() : ''
          if (terminalId.length === 0) {
            throw new HelmxError('validation_error', 'terminalId is required in channel scope', 400)
          }
          const rawCols = rec['cols']
          const rawRows = rec['rows']
          let initialSize: { cols: number; rows: number } | undefined
          if (rawCols !== undefined || rawRows !== undefined) {
            if (
              typeof rawCols !== 'number' ||
              !Number.isFinite(rawCols) ||
              rawCols <= 0 ||
              typeof rawRows !== 'number' ||
              !Number.isFinite(rawRows) ||
              rawRows <= 0
            ) {
              throw new HelmxError(
                'validation_error',
                'channel ticket scope cols and rows must both be positive numbers when provided',
                400,
              )
            }
            initialSize = { cols: clampCols(rawCols), rows: clampRows(rawRows) }
          }
          const granted = manager.authorizeTerminalChannel(terminalId)
          return {
            ...granted,
            ...(initialSize !== undefined ? initialSize : {}),
          }
        },
        onConnect(conn, grantedScope) {
          try {
            const initialSize =
              grantedScope.cols !== undefined && grantedScope.rows !== undefined
                ? { cols: grantedScope.cols, rows: grantedScope.rows }
                : undefined
            manager.attachClient(grantedScope.terminalId, conn, initialSize)
          } catch (err) {
            const code = err instanceof HelmxError && err.status === 404 ? 4004 : 4003
            const reason =
              err instanceof HelmxError ? err.code : 'terminal_attach_rejected'
            conn.close(code, reason)
          }
        },
      })

      // ---------------------------------------------------------------------
      // Lifecycle Service (`prepare -> start -> reconcile -> stop`, `inUse`, `nodeBusyReason`)
      // ---------------------------------------------------------------------
      ctx.service({
        id: 'terminal',
        prepare() {
          // Pure local state prep; durable identity and node events wire in start().
        },
        async start() {
          await manager.start()
          const unsubNode = ctx.host.onEvent('node.changed', async (raw) => {
            if (raw === null || typeof raw !== 'object') return
            const ev = raw as {
              node?: { id?: unknown; online?: unknown }
              removed?: unknown
            }
            const nodeId = typeof ev.node?.id === 'string' ? ev.node.id : ''
            if (nodeId === '') return
            const online = ev.removed === true ? false : ev.node?.online === true
            if (!online) {
              attachmentStore.onNodeOffline(nodeId)
            }
            await manager.onNodeChanged(nodeId, online).catch(() => undefined)
          })
          manager.trackUnsubscribe(unsubNode)
          manager.trackUnsubscribe(() => workspaceFileCache.clear())
          await ctx.host.skills.ensureSkill(readTerminalSkillAsset())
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
        liveTasks() {
          return manager.liveTasks()
        },
        inUse() {
          return manager.inUse()
        },
        nodeBusyReason(nodeId) {
          return manager.nodeBusyReason(nodeId)
        },
      })

      // ---------------------------------------------------------------------
      // 19 Public Actions (`visibility: 'public'`, `exposeToPrompt: false`)
      // ---------------------------------------------------------------------

      const assertNodeOnlineForSession = (session: { id: string; nodeId: string }, reason: string): void => {
        const nodeInfo = provider.getNodeInfo(session.nodeId)
        if (!nodeInfo?.online || (session.nodeId !== 'local' && !ctx.host.nodeIpc.isOnline(session.nodeId))) {
          throw new HelmxError(
            'node_offline',
            `Compute node '${session.nodeId}' is offline; ${reason}`,
            409,
            { nodeId: session.nodeId, id: session.id },
          )
        }
      }

      const registerAction = <TIn, TOut>(spec: {
        id: string
        description: string
        idempotent: boolean
        inputSchema: Record<string, unknown>
        outputSchema: Record<string, unknown>
        cliCommand: readonly string[]
        cliDescription: string
        handler: (input: TIn, context: PluginActionContext) => Promise<TOut> | TOut
      }): void => {
        ctx.action<TIn, TOut>({
          id: spec.id,
          description: spec.description,
          visibility: 'public',
          exposeToPrompt: false,
          idempotent: spec.idempotent,
          inputSchema: spec.inputSchema,
          outputSchema: spec.outputSchema,
          cli: { command: [...spec.cliCommand], description: spec.cliDescription },
          handler: spec.handler,
        })
      }

      const registerScopedAction = <TIn, TOut>(spec: {
        id: string
        description: string
        idempotent: boolean
        inputSchema: Record<string, unknown>
        outputSchema: Record<string, unknown>
        cliCommand: readonly string[]
        cliDescription: string
        handler: (input: TIn, scope: TerminalScopeGuardContext | undefined, context: PluginActionContext) => Promise<TOut> | TOut
      }): void => {
        registerAction<TIn, TOut>({
          ...spec,
          async handler(input, context) {
            const scope = await resolveScopeGuard(context)
            return spec.handler(input, scope, context)
          },
        })
      }

      registerScopedAction<{ nodeId?: string; conversationId?: number }, { items: TerminalViewItem[] }>({
        id: 'list',
        description: 'List persistent terminals with live three-axis runtime status',
        idempotent: true,
        inputSchema: LIST_INPUT_SCHEMA,
        outputSchema: LIST_OUTPUT_SCHEMA,
        cliCommand: ['terminal', 'list'],
        cliDescription: 'List persistent terminals with live runtime status',
        handler(input, scope) {
          const res = manager.list(input, scope)
          return {
            items: res.items.map((item) => ({
              ...item,
              title: ctx.host.redact(item.title),
              ...(item.paneTitle !== undefined ? { paneTitle: ctx.host.redact(item.paneTitle) } : {}),
              ...(item.errorMessage !== undefined ? { errorMessage: ctx.host.redact(item.errorMessage) } : {}),
              agentSignal: {
                ...item.agentSignal,
                ...(item.agentSignal.summary !== undefined ? { summary: ctx.host.redact(item.agentSignal.summary) } : {}),
              },
            })),
          }
        },
      })

      registerScopedAction<{ id?: string; all?: boolean }, { cleared: number }>({
        id: 'mark_read',
        description: 'Clear terminal unread badge',
        idempotent: true,
        inputSchema: MARK_READ_INPUT_SCHEMA,
        outputSchema: MARK_READ_OUTPUT_SCHEMA,
        cliCommand: ['terminal', 'mark-read'],
        cliDescription: 'Clear unread attention indicator on one or all terminals',
        handler(input, scope) {
          return manager.markRead(input, scope)
        },
      })

      registerScopedAction<{ nodeId: string; refresh?: boolean }, TerminalProbeNodeResult>({
        id: 'probe_node',
        description:
          'Probe a compute node for terminal multiplexer capabilities (tmux on POSIX, psmux on Windows) and installed CLI presets',
        idempotent: true,
        inputSchema: PROBE_NODE_INPUT_SCHEMA,
        outputSchema: PROBE_NODE_OUTPUT_SCHEMA,
        cliCommand: ['terminal', 'probe'],
        cliDescription: 'Probe a compute node for terminal multiplexer capabilities and installed CLI presets',
        handler(input, scope) {
          if (
            scope?.restricted === true &&
            scope.conversationNodeId !== undefined &&
            input.nodeId.trim() !== scope.conversationNodeId
          ) {
            throw new HelmxError(
              'path_outside_workspace',
              `path_outside_workspace: probing node '${input.nodeId}' is outside conversation node '${scope.conversationNodeId}'`,
              403,
              { nodeId: input.nodeId, conversationNodeId: scope.conversationNodeId },
            )
          }
          return manager.probeNode(input)
        },
      })

      registerScopedAction<CreateTerminalInput, { item: TerminalViewItem; deduplicated: boolean }>({
        id: 'create',
        description: 'Create a persistent terminal on a local or remote compute node (tmux on POSIX, psmux on Windows)',
        idempotent: false,
        inputSchema: CREATE_INPUT_SCHEMA,
        outputSchema: CREATE_OUTPUT_SCHEMA,
        cliCommand: ['terminal', 'create'],
        cliDescription: 'Create a persistent terminal on a local or remote compute node',
        handler(input, scope, context) {
          return manager.create(
            {
              ...input,
              ...(input.conversationId === undefined && context.conversationId !== undefined
                ? { conversationId: context.conversationId }
                : {}),
            },
            scope,
          )
        },
      })

      registerScopedAction<ReadTerminalInput, TerminalReadResult>({
        id: 'read',
        description:
          'Read terminal scrollback with deterministic pagination, linear substring grep, and alternateScreen detection (live tmux when online, cached tail offline for plain tail reads)',
        idempotent: true,
        inputSchema: READ_INPUT_SCHEMA,
        outputSchema: READ_OUTPUT_SCHEMA,
        cliCommand: ['terminal', 'read'],
        cliDescription: 'Read or search scrollback output from a persistent terminal',
        async handler(input, scope) {
          const res = await manager.read(input, scope)
          return { ...res, content: ctx.host.redact(res.content) }
        },
      })

      registerScopedAction<
        SendTerminalInput,
        { id: string; accepted: boolean; deduplicated: boolean; generation: number }
      >({
        id: 'send',
        description:
          'Send literal text (with safe auto bracketed paste and submit delay), allowlisted named keys, or controlled multi-step sequences to a terminal',
        idempotent: false,
        inputSchema: SEND_INPUT_SCHEMA,
        outputSchema: SEND_OUTPUT_SCHEMA,
        cliCommand: ['terminal', 'send'],
        cliDescription: 'Send literal text, allowlisted named keys, or multi-step input sequences to a persistent terminal',
        handler: (input, scope, context) => manager.send(input, scope, context.signal),
      })

      registerScopedAction<WaitTerminalInput, TerminalWaitResult>({
        id: 'wait',
        description:
          'Wait for a terminal to match linear substring matchText or reach needs_attention, idle_hint, exited, or offline',
        idempotent: true,
        inputSchema: WAIT_INPUT_SCHEMA,
        outputSchema: WAIT_OUTPUT_SCHEMA,
        cliCommand: ['terminal', 'wait'],
        cliDescription: 'Wait until a persistent terminal matches output text, reaches a target state, or times out',
        async handler(input, scope, context) {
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
      })

      registerScopedAction<{ id: string; expectedGeneration?: number }, { item: TerminalViewItem }>({
        id: 'restart',
        description: 'Restart a terminal pane and increment generation',
        idempotent: false,
        inputSchema: RESTART_INPUT_SCHEMA,
        outputSchema: RESTART_OUTPUT_SCHEMA,
        cliCommand: ['terminal', 'restart'],
        cliDescription: 'Restart a persistent terminal and increment its generation counter',
        handler: (input, scope) => manager.restart(input, scope),
      })

      registerScopedAction<{ id: string; title: string }, { item: TerminalViewItem }>({
        id: 'rename',
        description: 'Rename a terminal title',
        idempotent: false,
        inputSchema: RENAME_INPUT_SCHEMA,
        outputSchema: RENAME_OUTPUT_SCHEMA,
        cliCommand: ['terminal', 'rename'],
        cliDescription: 'Update the display title of a persistent terminal',
        handler: (input, scope) => manager.rename(input, scope),
      })

      registerScopedAction<{ id: string }, { id: string; closed: boolean; tombstoned: boolean }>({
        id: 'close',
        description: 'Close a terminal and destroy its isolated tmux session',
        idempotent: false,
        inputSchema: CLOSE_INPUT_SCHEMA,
        outputSchema: CLOSE_OUTPUT_SCHEMA,
        cliCommand: ['terminal', 'close'],
        cliDescription: 'Close a persistent terminal and terminate its tmux session',
        handler: (input, scope) => manager.close(input, scope),
      })

      registerAction<Record<string, never>, { items: TerminalPreset[] }>({
        id: 'presets_list',
        description: 'List built-in and custom terminal presets',
        idempotent: true,
        inputSchema: PRESETS_LIST_INPUT_SCHEMA,
        outputSchema: PRESETS_LIST_OUTPUT_SCHEMA,
        cliCommand: ['terminal', 'presets'],
        cliDescription: 'List effective built-in and custom terminal presets',
        handler: () => manager.presetsList(),
      })

      registerAction<PresetSaveInput, { item: TerminalPreset }>({
        id: 'preset_save',
        description: 'Save or override a declarative CLI terminal preset',
        idempotent: false,
        inputSchema: PRESET_SAVE_INPUT_SCHEMA,
        outputSchema: PRESET_SAVE_OUTPUT_SCHEMA,
        cliCommand: ['terminal', 'preset-save'],
        cliDescription: 'Save or override a declarative terminal preset',
        async handler(input, context) {
          await assertGlobalConfigWriteAllowed(context, 'preset_save')
          return manager.presetSave(input)
        },
      })

      registerAction<{ id: string }, { id: string; deleted: boolean; resetToBuiltin: boolean }>({
        id: 'preset_delete',
        description: 'Delete a custom preset or reset a built-in override',
        idempotent: false,
        inputSchema: PRESET_DELETE_INPUT_SCHEMA,
        outputSchema: PRESET_DELETE_OUTPUT_SCHEMA,
        cliCommand: ['terminal', 'preset-delete'],
        cliDescription: 'Delete a custom terminal preset or reset a built-in override',
        async handler(input, context) {
          await assertGlobalConfigWriteAllowed(context, 'preset_delete')
          return manager.presetDelete(input)
        },
      })

      registerAction<
        { query?: string; limit?: number; nodeId?: string; conversationId?: number },
        { items: TerminalCompletionItem[] }
      >({
        id: 'complete_terminals',
        description: 'List terminals for @ composer context reference completion',
        idempotent: true,
        inputSchema: COMPLETE_TERMINALS_INPUT_SCHEMA,
        outputSchema: COMPLETE_TERMINALS_OUTPUT_SCHEMA,
        cliCommand: ['terminal', 'complete'],
        cliDescription: 'List structured @ reference completion candidates for active terminals',
        async handler(input, context) {
          const effectiveCtx: PluginActionContext =
            context.conversationId !== undefined
              ? context
              : input.conversationId !== undefined
                ? { ...context, conversationId: input.conversationId }
                : context
          const scope = await resolveScopeGuard(effectiveCtx)
          const res = manager.completeTerminals(input, scope)
          return {
            items: res.items.map((item) => ({
              ...item,
              label: ctx.host.redact(item.label),
              hint: ctx.host.redact(item.hint),
              reference: {
                ...item.reference,
                label: ctx.host.redact(item.reference.label),
                hint: ctx.host.redact(item.reference.hint),
              },
            })),
          }
        },
      })

      registerScopedAction<{ presetId: string; nodeId?: string; refresh?: boolean }, TerminalPresetModelsResult>({
        id: 'preset_models',
        description: 'List static and live-probed CLI model options for a terminal preset',
        idempotent: true,
        inputSchema: PRESET_MODELS_INPUT_SCHEMA,
        outputSchema: PRESET_MODELS_OUTPUT_SCHEMA,
        cliCommand: ['terminal', 'preset-models'],
        cliDescription: 'List static and live-probed CLI models available for a terminal preset',
        handler: (input, scope) => manager.presetModels(input, scope),
      })

      registerScopedAction<{ id: string; query?: string; limit?: number }, { items: TerminalWorkspaceFileItem[] }>({
        id: 'list_workspace_files',
        description: 'List workspace files in a terminal directory',
        idempotent: true,
        inputSchema: LIST_WORKSPACE_FILES_INPUT_SCHEMA,
        outputSchema: LIST_WORKSPACE_FILES_OUTPUT_SCHEMA,
        cliCommand: ['terminal', 'workspace-files'],
        cliDescription: 'List workspace files in a persistent terminal working directory',
        async handler(input, scope, context) {
          const session = manager.getOpenSession(input.id, scope)
          assertNodeOnlineForSession(session, 'cannot list workspace files')
          const rawLimit = input.limit ?? 20
          const limit = Math.max(1, Math.min(50, Math.floor(Number.isFinite(rawLimit) ? rawLimit : 20)))

          let files = workspaceFileCache.get(session.nodeId, session.cwd)
          if (files === undefined) {
            files = await scanWorkspaceFiles(
              (nodeId, rootPath, opts, sig) => ctx.host.scanNodeTree(nodeId, rootPath, opts, sig),
              session.nodeId,
              session.cwd,
              {
                ...(context.signal !== undefined ? { signal: context.signal } : {}),
                ...(typeof ctx.host.redact === 'function' ? { redact: (text: string) => ctx.host.redact(text) } : {}),
              },
            )
            workspaceFileCache.set(session.nodeId, session.cwd, files)
          }

          return {
            items: rankWorkspaceFiles(files, input.query ?? '', limit).map((relPath) => {
              const slashIdx = relPath.lastIndexOf('/')
              return {
                path: relPath,
                name: posixBasename(relPath),
                dir: slashIdx >= 0 ? relPath.slice(0, slashIdx) : '',
                icon: workspaceFileIcon(relPath),
              }
            }),
          }
        },
      })

      registerAction<Record<string, never>, TerminalPreferencesDoc>({
        id: 'preferences_get',
        description: 'Get terminal keybindings and mobile toolbar preferences',
        idempotent: true,
        inputSchema: PREFERENCES_GET_INPUT_SCHEMA,
        outputSchema: PREFERENCES_OUTPUT_SCHEMA,
        cliCommand: ['terminal', 'preferences'],
        cliDescription: 'Get server-synced terminal keybindings and mobile toolbar preferences',
        handler: () => normalizePreferencesDoc(preferencesDoc.get()),
      })

      registerAction<TerminalPreferencesSaveInput, TerminalPreferencesDoc>({
        id: 'preferences_save',
        description: 'Save terminal keybindings and mobile toolbar preferences',
        idempotent: false,
        inputSchema: PREFERENCES_SAVE_INPUT_SCHEMA,
        outputSchema: PREFERENCES_OUTPUT_SCHEMA,
        cliCommand: ['terminal', 'preferences-save'],
        cliDescription: 'Save server-synced terminal keybindings and mobile toolbar preferences',
        async handler(input, context) {
          await assertGlobalConfigWriteAllowed(context, 'preferences_save')
          const run = preferencesWriteTail.then(async () => {
            const next = applyPreferencesSave(preferencesDoc.get(), input, Date.now())
            preferencesDoc.set(next)
            await preferencesDoc.flush()
            return normalizePreferencesDoc(next)
          })
          preferencesWriteTail = run.catch(() => undefined)
          return run
        },
      })

      registerScopedAction<{ id: string }, TerminalClearResult>({
        id: 'clear',
        description: 'Clear terminal viewport and tmux scrollback history (redraws only when alternate screen is active)',
        idempotent: false,
        inputSchema: CLEAR_INPUT_SCHEMA,
        outputSchema: CLEAR_OUTPUT_SCHEMA,
        cliCommand: ['terminal', 'clear'],
        cliDescription: 'Clear screen and tmux scrollback history for a persistent terminal',
        handler: (input, scope) => manager.clear(input, scope),
      })

      registerScopedAction<{ nodeId?: string; onlyClean?: boolean }, TerminalPruneExitedResult>({
        id: 'prune_exited',
        description: 'Close all exited persistent terminals (optionally filtered by nodeId or clean exitCode === 0)',
        idempotent: false,
        inputSchema: PRUNE_EXITED_INPUT_SCHEMA,
        outputSchema: PRUNE_EXITED_OUTPUT_SCHEMA,
        cliCommand: ['terminal', 'prune-exited'],
        cliDescription: 'Close exited persistent terminals and destroy their isolated tmux sessions',
        handler: (input, scope) => manager.pruneExited(input, scope),
      })

      registerScopedAction<DuplicateTerminalInput, { item: TerminalViewItem; deduplicated: boolean }>({
        id: 'duplicate',
        description:
          'Duplicate an existing open terminal in the same node and working directory, preserving its preset, model, and private launch configuration with a unique auto-generated title',
        idempotent: false,
        inputSchema: DUPLICATE_INPUT_SCHEMA,
        outputSchema: DUPLICATE_OUTPUT_SCHEMA,
        cliCommand: ['terminal', 'duplicate'],
        cliDescription: 'Duplicate an existing persistent terminal with the same node, directory, preset, and launch config',
        handler(input, scope, context) {
          return manager.duplicate(input, scope, context.conversationId)
        },
      })

      registerScopedAction<{ nodeId?: string; limit?: number }, TerminalRecentWorkspacesResult>({
        id: 'recent_workspaces',
        description:
          'List deduplicated workspace directories discovered from active terminals and agent profiles',
        idempotent: true,
        inputSchema: RECENT_WORKSPACES_INPUT_SCHEMA,
        outputSchema: RECENT_WORKSPACES_OUTPUT_SCHEMA,
        cliCommand: ['terminal', 'workspaces'],
        cliDescription: 'List recent workspace directories across active terminals and profiles',
        async handler(input, scope) {
          const filterNode = input.nodeId?.trim() || undefined
          const rawLimit = input.limit ?? 20
          const limit = Math.max(1, Math.min(50, Math.floor(Number.isFinite(rawLimit) ? rawLimit : 20)))

          interface WorkspaceAcc {
            id: string
            nodeId: string
            cwd: string
            sources: Set<TerminalRecentWorkspaceSource>
            lastUsedAt: number
            activeTerminalCount: number
          }
          const byKey = new Map<string, WorkspaceAcc>()
          const addEntry = (
            rawNodeId: string | undefined,
            rawCwd: string | undefined,
            source: TerminalRecentWorkspaceSource,
            timestamp: number,
            isActiveTerminal: boolean,
          ): void => {
            const nodeId = (rawNodeId?.trim() || 'local')
            if (filterNode !== undefined && nodeId !== filterNode) return
            const cwd = normalizeWorkspaceCwd(rawCwd ?? '')
            if (cwd.length === 0) return
            const key = `${nodeId}\0${cwd}`
            const existing = byKey.get(key)
            if (existing !== undefined) {
              existing.sources.add(source)
              if (timestamp > existing.lastUsedAt) existing.lastUsedAt = timestamp
              if (isActiveTerminal) existing.activeTerminalCount += 1
              return
            }
            byKey.set(key, {
              id: key,
              nodeId,
              cwd,
              sources: new Set([source]),
              lastUsedAt: timestamp,
              activeTerminalCount: isActiveTerminal ? 1 : 0,
            })
          }

          for (const term of manager.list(filterNode !== undefined ? { nodeId: filterNode } : undefined, scope).items) {
            addEntry(term.nodeId, term.cwd, 'terminal', Math.max(term.lastActivityAt ?? 0, term.createdAt), true)
          }

          const profiles = await ctx.host.profiles.list()
          for (const profile of profiles) {
            addEntry(profile.nodeId, profile.cwd, 'profile', 0, false)
          }

          const scoped = filterTerminalsByScope(scope, Array.from(byKey.values()))
          scoped.sort(
            (a, b) =>
              b.lastUsedAt - a.lastUsedAt ||
              b.activeTerminalCount - a.activeTerminalCount ||
              a.cwd.localeCompare(b.cwd),
          )

          const items: TerminalRecentWorkspaceItem[] = scoped.slice(0, limit).map((entry) => {
            const cwd = ctx.host.redact(entry.cwd)
            return {
              nodeId: entry.nodeId,
              cwd,
              folder: extractTerminalFolderName(cwd),
              sources: Array.from(entry.sources),
              lastUsedAt: entry.lastUsedAt,
              activeTerminalCount: entry.activeTerminalCount,
            }
          })
          return { items }
        },
      })

      // ---------------------------------------------------------------------
      // Binary Route: Uploaded / Pasted / Dropped Attachment (`POST /terminals/:id/attachments`)
      // ---------------------------------------------------------------------
      ctx.route({
        method: 'POST',
        path: TERMINAL_ATTACHMENT_ROUTE_PATH,
        async handler(req, { params }) {
          const id = (params['id'] ?? '').trim()
          if (id.length === 0) {
            throw new HelmxError('validation_error', 'Terminal ID is required for attachment upload', 400)
          }

          const url = new URL(req.url, 'http://localhost')
          const rawFilename = url.searchParams.get('name') ?? undefined
          const hasFilename = rawFilename !== undefined && rawFilename.trim().length > 0

          const session = manager.getOpenSession(id)
          let restricted = false
          let resolvedScope: TerminalScopeGuardContext | undefined
          if (session.conversationId !== undefined) {
            const conv = getConversationOrUndefined(ctx.host, session.conversationId)
            if (conv === undefined) {
              throw new HelmxError(
                'path_outside_workspace',
                `path_outside_workspace: conversation #${session.conversationId} not found; refusing to store attachment with an unverified scope`,
                403,
                { conversationId: session.conversationId, id: session.id },
              )
            }
            resolvedScope = await resolveScopeGuardForConversation(conv)
            manager.getOpenSession(id, resolvedScope)
            restricted = resolvedScope?.restricted === true
          }

          assertNodeOnlineForSession(session, 'cannot store attachment')

          const bytes = await readAttachmentUploadStreamWithLimit(req, MAX_TERMINAL_ATTACHMENT_BYTES, {
            allowEmpty: hasFilename,
          })
          const result = await attachmentStore.writeAttachment({
            session,
            bytes,
            ...(rawFilename !== undefined ? { filename: rawFilename } : {}),
            ...(req.headers.get('content-type') !== null
              ? { contentType: req.headers.get('content-type')! }
              : {}),
            restricted,
            signal: req.signal,
            assertSessionStillOpen: () => {
              if (session.conversationId !== undefined) {
                const conv = getConversationOrUndefined(ctx.host, session.conversationId)
                if (conv === undefined) {
                  throw new HelmxError(
                    'path_outside_workspace',
                    `path_outside_workspace: conversation #${session.conversationId} not found; refusing to store attachment with an unverified scope`,
                    403,
                    { conversationId: session.conversationId, id: session.id },
                  )
                }
              }
              manager.getOpenSession(id, resolvedScope)
            },
          })
          return new Response(JSON.stringify(result), {
            status: 201,
            headers: {
              'content-type': 'application/json; charset=utf-8',
              'cache-control': 'no-store',
            },
          })
        },
      })

      // ---------------------------------------------------------------------
      // Ecosystem Capabilities: Workspace Resolver, `@` Context Resolver & `Mod+K` Search
      // ---------------------------------------------------------------------

      ctx.provide<TerminalWorkspaceResolverCapability>(TERMINAL_WORKSPACE_RESOLVER_CAPABILITY_ID, {
        resolveWorkspace(terminalId) {
          return manager.resolveWorkspace(terminalId)
        },
      })

      ctx.provide<PluginContextResolver>(HELMX_CONTEXT_RESOLVER_CAPABILITY_ID, {
        async resolve({ reference, conversation, maxBytes, signal }) {
          if (signal?.aborted) {
            throw new HelmxError('aborted', 'Terminal context resolution aborted', 499)
          }
          // The reference is resolved on behalf of a conversation: its Profile.restrictToCwd /
          // node / cwd scope applies exactly like `terminal.read`, failing closed when unverifiable.
          const scope = await resolveScopeGuardForConversation(conversation)
          const result = await manager.read(
            {
              id: reference.id,
              lines: DEFAULT_READ_LINES,
              ansi: false,
            },
            scope,
          )
          const redacted = ctx.host.redact(result.content)
          const header = `[Terminal ${result.id} | state=${result.processState} | source=${result.source}]\n`
          const full = `${header}${redacted}`
          const totalBytes = Buffer.byteLength(full, 'utf8')
          const readMoreHint = `Use run_action with builtin:terminal.read ${JSON.stringify({ id: result.id, lines: 300 })} to read more terminal scrollback.`
          if (totalBytes <= maxBytes) {
            return {
              content: full,
              totalBytes,
              readMoreHint,
            }
          }
          const headerBytes = Buffer.byteLength(header, 'utf8')
          const bodyBudget = Math.max(0, maxBytes - headerBytes)
          const truncated = truncateUtf8ToBudget(redacted, bodyBudget)
          return {
            content: `${header}${truncated.content}`,
            totalBytes,
            readMoreHint,
          }
        },
      })

      const toTerminalSearchItem = (item: TerminalViewItem, score: number): PluginSearchItem => {
        const title = compactOneLine(ctx.host.redact(item.title)) ?? item.id
        const signalSummary = item.agentSignal.summary
          ? compactOneLine(ctx.host.redact(item.agentSignal.summary), 80)
          : undefined
        const subtitleParts = [item.nodeId, item.cwd, item.presetId]
        if (signalSummary) subtitleParts.push(signalSummary)
        const subtitle = compactOneLine(ctx.host.redact(subtitleParts.join(' · ')), 160)
        const badge =
          item.agentSignal.kind === 'needs_attention'
            ? { en: 'Attention', 'zh-CN': '待确认' }
            : item.unreadAttention
              ? { en: 'Unread', 'zh-CN': '未读' }
              : item.processState === 'running' && item.agentSignal.kind === 'working'
                ? { en: 'Working', 'zh-CN': '运行中' }
                : item.processState === 'exited'
                  ? { en: 'Exited', 'zh-CN': '已退出' }
                  : item.processState === 'offline'
                    ? { en: 'Offline', 'zh-CN': '离线' }
                    : { en: 'Running', 'zh-CN': '在线' }
        return {
          id: `terminal:${item.id}`,
          kind: 'resource',
          title,
          ...(subtitle !== undefined ? { subtitle } : {}),
          breadcrumb: [{ en: 'Terminals', 'zh-CN': '终端' }],
          icon: 'terminal',
          badge,
          target: buildTerminalDeepLink(item.id),
          score,
        }
      }

      /** Scope for search/suggest: the active conversation (query or surface) when present. */
      const resolveSearchScope = async (
        conversationId: number | undefined,
      ): Promise<TerminalScopeGuardContext | undefined> => {
        if (conversationId === undefined) return undefined
        const conv = getConversationOrUndefined(ctx.host, conversationId)
        if (conv !== undefined) {
          try {
            return await resolveScopeGuardForConversation(conv)
          } catch {
            // Fall through: an unverifiable scope yields no hits.
          }
        }
        // Fail-closed for a read-only listing surface: `{ restricted: true }` without node/cwd
        // filters out every terminal.
        return { restricted: true }
      }

      const searchConversationIdOf = (input: {
        conversationId?: number
        surface?: { conversationId?: number }
      }): number | undefined => input.surface?.conversationId ?? input.conversationId

      ctx.provide<PluginSearchProvider>(HELMX_SEARCH_CAPABILITY_ID, {
        meta: {
          label: { en: 'Terminals', 'zh-CN': '终端' },
          icon: 'terminal',
          surfaces: ['nodes', 'conversation'],
        },
        async search(input, signal) {
          if (signal.aborted) return []
          const scope = await resolveSearchScope(searchConversationIdOf(input))
          if (signal.aborted) return []
          const items = manager.list(undefined, scope).items
          const activeNodeId = input.surface?.kind === 'nodes' ? input.surface.entityId : undefined
          return rankSearchCandidates<TerminalViewItem, PluginSearchItem>({
            query: input.query,
            limit: input.limit,
            signal,
            items,
            fields: (item) => ({
              primary: [compactOneLine(ctx.host.redact(item.title)), item.id],
              secondary: [
                item.nodeId,
                item.cwd,
                item.presetId,
                item.foregroundCommand,
                item.agentSignal.summary ? ctx.host.redact(item.agentSignal.summary) : undefined,
              ],
              keywords: ['terminal', 'tmux', 'shell', 'cli', 'agy', 'claude', 'codex', '终端', '命令行'],
            }),
            tieBreaker: (item) => `${item.title}:${item.id}`,
            scoreBoost: (item) => {
              let boost = 0
              if (activeNodeId !== undefined && item.nodeId === activeNodeId) boost += 6
              if (item.agentSignal.kind === 'needs_attention') boost += 8
              else if (item.unreadAttention) boost += 4
              return boost
            },
            toResult: toTerminalSearchItem,
          })
        },
        async suggest(input, signal) {
          if (signal.aborted) return []
          const maxResults = normalizeSearchLimit(input.limit)
          if (maxResults === 0) return []
          const scope = await resolveSearchScope(searchConversationIdOf(input))
          if (signal.aborted) return []
          const activeNodeId = input.surface.kind === 'nodes' ? input.surface.entityId : undefined
          const ordered = [...manager.list(undefined, scope).items].sort((a, b) => {
            const prioDiff = searchPriorityOf(a) - searchPriorityOf(b)
            if (prioDiff !== 0) return prioDiff
            if (activeNodeId !== undefined) {
              const aMatch = a.nodeId === activeNodeId ? 0 : 1
              const bMatch = b.nodeId === activeNodeId ? 0 : 1
              if (aMatch !== bMatch) return aMatch - bMatch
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

      // ---------------------------------------------------------------------
      // 7 UI Surfaces
      // ---------------------------------------------------------------------

      const label = { en: 'Terminals', 'zh-CN': '终端' }

      // 1. Activity Rail independent entry + attention badge
      ctx.ui.sidebarItem({
        id: 'terminal',
        label,
        icon: 'terminal',
        target: `screen:${TERMINAL_PLUGIN_ID}/${TERMINAL_SCREEN_ID}`,
        order: 20,
        quickEntry: true,
        badge: {
          doc: TERMINAL_SUMMARY_DOC,
          countField: 'attentionCount',
          toneField: 'attentionTone',
          dotField: 'hasWorking',
        },
      })

      // 2. Full-screen Terminal Workspace + top-level workspaceTabs
      ctx.ui.screen({
        id: TERMINAL_SCREEN_ID,
        label,
        icon: 'terminal',
        description: {
          en: 'Persistent cross-node interactive Web terminals with tmux session recovery, CLI agent presets, and mobile touch controls.',
          'zh-CN': '跨节点持久交互式 Web 终端工作区，支持 tmux 会话保活、CLI Agent 预设、三轴状态与移动端触控操作。',
        },
        keywords: ['terminal', 'tmux', 'shell', 'agy', 'claude', 'codex', 'tty', 'pty', '终端', '命令行'],
        workspaceTabs: {
          keyParams: ['id'],
          requiredKeyParams: ['id'],
          itemIcon: 'terminal',
          titleParam: 'id',
          itemStatus: {
            doc: TERMINAL_SUMMARY_DOC,
            itemsField: 'terminals',
            keyParam: 'id',
            pruneMissing: true,
            markRead: {
              actionId: 'mark_read',
              itemIdParam: 'id',
              allParam: 'all',
              tones: ['done'],
            },
          },
        },
        client: { module: 'screen.tsx', export: 'TerminalWorkspaceScreen' },
      })

      // 3. Conversation right-stage Workbench Terminal panel
      ctx.ui.workbenchPanel({
        id: TERMINAL_PANEL_ID,
        label: { en: 'Terminal', 'zh-CN': '终端' },
        icon: 'terminal',
        order: 30,
        layout: 'full-bleed',
        preferredWidth: 'wide',
        client: { module: 'workbench.tsx', export: 'TerminalWorkbenchPanel' },
      })

      // 4. Node Detail Drawer section slot
      ctx.ui.slot({
        id: 'node-detail-terminals',
        target: NODE_DETAIL_SECTION_SLOT,
        order: 25,
        client: { module: 'slots.tsx', export: 'NodeTerminalsSection' },
      })

      // 5. Plugin Settings Panel
      ctx.ui.settingsPanel({
        id: 'terminal-settings',
        label,
        description: {
          en: 'Overview of active persistent terminals, attention counts, font size preferences, and CLI preset management.',
          'zh-CN': '查看活跃持久终端统计、待确认计数、字体大小偏好与 CLI 预设管理入口。',
        },
        keywords: ['terminal', 'tmux', 'preset', 'shell', '终端', '预设'],
        order: 50,
        client: { module: 'slots.tsx', export: 'TerminalSettingsPanel' },
      })

      // 6. Composer `@` completer
      ctx.ui.composerCompleter({
        id: 'terminal-references',
        label,
        trigger: '@',
        priority: 70,
        source: { kind: 'action', actionId: 'complete_terminals' },
      })

      // 7. Command Palette entries
      ctx.ui.command({
        id: 'new-terminal',
        title: { en: 'New Terminal', 'zh-CN': '新建终端' },
        description: {
          en: 'Open the drawer to launch a persistent terminal on a local or remote compute node.',
          'zh-CN': '打开抽屉在本地或远端计算节点上新建持久终端。',
        },
        icon: 'terminal',
        shortcut: 'Mod+Alt+T',
        target: `screen:${TERMINAL_PLUGIN_ID}/${TERMINAL_SCREEN_ID}?create=1`,
        keywords: ['terminal', 'new', 'create', 'shell', 'tmux', 'agy', 'claude', 'codex', '新建终端', '终端'],
      })
      ctx.ui.command({
        id: 'next-attention-terminal',
        title: { en: 'Jump to Next Attention Terminal', 'zh-CN': '跳至下一个待确认终端' },
        description: {
          en: 'Jump directly to the next terminal awaiting approval or carrying unread attention updates.',
          'zh-CN': '直接跳转到下一个等待人工确认或有未读更新的终端。',
        },
        icon: 'bell',
        shortcut: 'Mod+Shift+A',
        target: `screen:${TERMINAL_PLUGIN_ID}/${TERMINAL_SCREEN_ID}?attention=next`,
        keywords: ['terminal', 'attention', 'unread', 'jump', 'next', 'approval', '终端', '待确认', '跳转'],
      })
      ctx.ui.command({
        id: 'search-terminal',
        title: { en: 'Search Terminal Output', 'zh-CN': '搜索终端输出' },
        description: {
          en: 'Open the in-terminal scrollback search bar for the active terminal.',
          'zh-CN': '在当前终端打开输出回溯搜索栏。',
        },
        icon: 'search',
        shortcut: 'Mod+Shift+F',
        target: 'command:search-terminal',
        screenIds: [TERMINAL_SCREEN_ID],
        keywords: ['terminal', 'search', 'find', 'scrollback', '终端', '搜索', '查找'],
      })
      ctx.ui.command({
        id: 'toggle-sendbox',
        title: { en: 'Toggle Quick Input Box', 'zh-CN': '切换快捷输入框' },
        description: {
          en: 'Toggle the multiline Quick Input SendBox below the active terminal.',
          'zh-CN': '展开或收起当前终端下方的多行快捷输入框。',
        },
        icon: 'message-square',
        shortcut: 'Mod+Shift+E',
        target: 'command:toggle-sendbox',
        screenIds: [TERMINAL_SCREEN_ID],
        keywords: ['terminal', 'sendbox', 'input', 'compose', '终端', '输入框'],
      })
      ctx.ui.command({
        id: 'open-macros',
        title: { en: 'Open Terminal Macros', 'zh-CN': '打开终端快捷宏' },
        description: {
          en: 'Open the desktop shortcut macro palette for the active terminal.',
          'zh-CN': '打开当前终端的快捷宏命令面板。',
        },
        icon: 'zap',
        shortcut: 'Mod+Shift+M',
        target: 'command:open-macros',
        screenIds: [TERMINAL_SCREEN_ID],
        keywords: ['terminal', 'macros', 'shortcuts', 'keybindings', '终端', '快捷宏', '快捷键'],
      })
      ctx.ui.command({
        id: 'clear-terminal',
        title: { en: 'Clear Terminal', 'zh-CN': '清屏终端' },
        description: {
          en: 'Clear the active terminal screen and tmux scrollback buffer.',
          'zh-CN': '清空当前终端屏幕与 tmux 回溯缓冲区。',
        },
        icon: 'eraser',
        shortcut: 'Mod+Shift+L',
        target: 'command:clear-terminal',
        screenIds: [TERMINAL_SCREEN_ID],
        keywords: ['terminal', 'clear', 'scrollback', 'reset', '终端', '清屏'],
      })
    },
  }
}
