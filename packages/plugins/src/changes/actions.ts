/**
 * `builtin:changes` actions (`inspect_workspace` / `inspect_workspace_file`).
 *
 * Security & honesty invariants:
 * - Never accepts arbitrary filesystem paths from clients: resolves `(nodeId, cwd)` strictly
 *   from `ctx.host.getConversation(conversationId)`.
 * - Read-only and idempotent (`idempotent: true`, `exposeToPrompt: false`).
 * - Never runs full-repo `git diff` (delegates to shared `git-diff-probe.ts`).
 */
import {
  HelmxError,
  s,
  type HelmxPluginContext,
  type Infer,
  type PluginActionContext,
} from '@helmx/protocol'
import {
  TERMINAL_WORKSPACE_RESOLVER_CAPABILITY_ID,
  type GitDiffFileResult,
  type TerminalWorkspaceResolverCapability,
  type WorkspaceDiffScope,
  type WorkspaceInspectResult,
} from '../contracts.js'
import {
  GIT_DIFF_COMMIT_ENTRY_SCHEMA,
  GIT_DIFF_FILE_ENTRY_SCHEMA,
  GIT_DIFF_FILE_RESULT_SCHEMA,
  GIT_DIFF_SUMMARY_SCHEMA,
} from '../git-diff/git-diff-schemas.js'
import { validateGitCommitSha } from '../git-diff/git-diff-parser.js'
import {
  probeGitFileDiff,
  probeGitSummary,
  probeRepoRoot,
  type GitDiffNodePorts,
} from '../git-diff/git-diff-probe.js'

const WORKSPACE_DIFF_SCOPES = ['working', 'unpushed', 'commit', 'since'] as const

const CONVERSATION_ID_PROP = s.optional(
  s.integer({
    minimum: 1,
    description:
      'Conversation ID whose (nodeId, cwd) workspace will be inspected (defaults to current conversation context)',
  }),
)

const TERMINAL_ID_PROP = s.optional(
  s.string({
    minLength: 1,
    description: 'Registered persistent terminal ID whose (nodeId, cwd) workspace will be inspected',
  }),
)

const INSPECT_WORKSPACE_INPUT_SCHEMA = s.object({
  conversationId: CONVERSATION_ID_PROP,
  terminalId: TERMINAL_ID_PROP,
  scope: s.optional(
    s.enum(WORKSPACE_DIFF_SCOPES, {
      description:
        'Diff scope: working (uncommitted vs HEAD), unpushed (@{upstream}..HEAD), commit (single commit), or since (baseCommit vs working tree)',
    }),
  ),
  commit: s.optional(s.string({ description: '7-64 char commit SHA to inspect when scope is commit' })),
  baseCommit: s.optional(s.string({ description: '7-64 char baseline commit SHA required when scope is since' })),
})

const INSPECT_WORKSPACE_OUTPUT_SCHEMA = s.object({
  isGitRepo: s.boolean(),
  nodeId: s.string(),
  cwd: s.string(),
  nonGitReason: s.optional(s.enum(['not_a_git_repo', 'bare_repository'] as const)),
  repoRoot: s.optional(s.string()),
  currentBranch: s.optional(s.string()),
  currentHead: s.optional(s.string()),
  upstream: s.optional(s.string()),
  commitsAheadOfUpstream: s.optional(s.number()),
  commitsBehindUpstream: s.optional(s.number()),
  scope: s.optional(s.enum(WORKSPACE_DIFF_SCOPES)),
  diffBase: s.optional(s.enum(['HEAD', 'upstream', 'commit', 'baseCommit'] as const)),
  selectedCommit: s.optional(s.string()),
  baseCommit: s.optional(s.string()),
  commits: s.optional(s.array(GIT_DIFF_COMMIT_ENTRY_SCHEMA)),
  commitsTruncated: s.optional(s.boolean()),
  summary: s.optional(GIT_DIFF_SUMMARY_SCHEMA),
  files: s.optional(s.array(GIT_DIFF_FILE_ENTRY_SCHEMA)),
  filesTruncated: s.optional(s.boolean()),
})

const INSPECT_WORKSPACE_FILE_INPUT_SCHEMA = s.object({
  conversationId: CONVERSATION_ID_PROP,
  terminalId: TERMINAL_ID_PROP,
  filePath: s.string({
    minLength: 1,
    description: 'Repo-relative POSIX path of the changed or untracked file to inspect',
  }),
  oldPath: s.optional(s.string({ description: 'Optional original repo-relative path for renamed or copied files' })),
  scope: s.optional(s.enum(WORKSPACE_DIFF_SCOPES, { description: 'Diff scope matching the summary query' })),
  commit: s.optional(s.string({ description: '7-64 char commit SHA when scope is commit' })),
  baseCommit: s.optional(s.string({ description: '7-64 char baseline commit SHA required when scope is since' })),
  contextLines: s.optional(
    s.integer({
      minimum: 0,
      maximum: 20,
      description: 'Unified diff context lines (0-20; defaults to 3)',
    }),
  ),
})

type InspectWorkspaceInput = Infer<typeof INSPECT_WORKSPACE_INPUT_SCHEMA>
type InspectWorkspaceFileInput = Infer<typeof INSPECT_WORKSPACE_FILE_INPUT_SCHEMA>

/** Parse the shared `scope` / `commit` / `baseCommit` request params (`since` requires `baseCommit`). */
function parseWorkspaceScopeParams(input: Pick<InspectWorkspaceInput, 'scope' | 'commit' | 'baseCommit'>): {
  scope: WorkspaceDiffScope
  commit: string | undefined
  baseCommit: string | undefined
} {
  const scope: WorkspaceDiffScope = input.scope ?? 'working'
  const commit = input.commit !== undefined ? validateGitCommitSha(input.commit, 'commit') : undefined
  const baseCommit = input.baseCommit !== undefined ? validateGitCommitSha(input.baseCommit, 'baseCommit') : undefined
  if (scope === 'since' && baseCommit === undefined) {
    throw new HelmxError('validation_error', 'baseCommit is required when scope is "since"', 400)
  }
  return { scope, commit, baseCommit }
}

function buildDiffPorts(ctx: HelmxPluginContext): GitDiffNodePorts {
  return {
    exec: (nodeId, cwd, args, options) =>
      ctx.host.execEnv(
        {
          command: [...args],
          nodeId,
          cwd,
          ...(options?.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
        },
        options?.signal !== undefined ? { signal: options.signal } : undefined,
      ),
    executionEnv: (nodeId, cwd) => ctx.host.executionEnv(nodeId, cwd),
    redact: (text) => ctx.host.redact(text),
  }
}

function resolveWorkspaceCoords(
  ctx: HelmxPluginContext,
  input: Pick<InspectWorkspaceInput, 'conversationId' | 'terminalId'>,
  context: PluginActionContext,
): { conversationId?: number; terminalId?: string; nodeId: string; cwd: string } {
  const rawTerminalId = input.terminalId?.trim() ?? ''
  if (rawTerminalId !== '') {
    for (const provider of ctx.consume<TerminalWorkspaceResolverCapability>(
      TERMINAL_WORKSPACE_RESOLVER_CAPABILITY_ID,
    )) {
      const resolved = provider.impl?.resolveWorkspace?.(rawTerminalId)
      if (resolved !== undefined) {
        return {
          terminalId: resolved.id,
          nodeId: resolved.nodeId && resolved.nodeId !== '' ? resolved.nodeId : 'local',
          cwd: resolved.cwd,
        }
      }
    }
    throw new HelmxError(
      'not_found',
      `Terminal '${rawTerminalId}' was not found or has no working directory configured`,
      404,
      { terminalId: rawTerminalId },
    )
  }

  const rawConvId = input.conversationId ?? context.conversationId
  if (rawConvId === undefined || !Number.isSafeInteger(rawConvId) || rawConvId <= 0) {
    throw new HelmxError(
      'validation_error',
      'conversationId or terminalId is required (pass a positive conversationId, a terminalId, or invoke with --current / inside a conversation)',
      400,
    )
  }
  const conv = ctx.host.getConversation(rawConvId)
  const nodeId = conv.nodeId && conv.nodeId !== '' ? conv.nodeId : 'local'
  const cwd = conv.cwd
  if (typeof cwd !== 'string' || cwd.trim() === '') {
    throw new HelmxError(
      'validation_error',
      `Conversation ${rawConvId} has no working directory configured`,
      400,
      { conversationId: rawConvId },
    )
  }
  return { conversationId: rawConvId, nodeId, cwd }
}

export function registerChangesActions(ctx: HelmxPluginContext): void {
  const ports = buildDiffPorts(ctx)

  ctx.action<InspectWorkspaceInput, WorkspaceInspectResult>({
    id: 'inspect_workspace',
    description:
      'Read-only structured Git change summary for a conversation workspace (uncommitted working tree, unpushed commits, commit history, or diff since a selected commit)',
    exposeToPrompt: false,
    idempotent: true,
    inputSchema: INSPECT_WORKSPACE_INPUT_SCHEMA,
    outputSchema: INSPECT_WORKSPACE_OUTPUT_SCHEMA,
    cli: {
      command: ['changes', 'inspect'],
      description: 'Read-only Git change summary for a conversation workspace',
    },
    async handler(input, context) {
      const { scope, commit, baseCommit } = parseWorkspaceScopeParams(input)

      const { nodeId, cwd } = resolveWorkspaceCoords(ctx, input, context)
      const repoProbe = await probeRepoRoot(ports, nodeId, cwd, context.signal)
      if (!repoProbe.isGitRepo) {
        return {
          isGitRepo: false,
          nodeId,
          cwd: ctx.host.redact(cwd),
          nonGitReason: repoProbe.nonGitReason,
        }
      }

      const res = await probeGitSummary(ports, {
        mode: 'workspace',
        nodeId,
        repoRoot: repoProbe.repoRoot,
        scope,
        ...(commit !== undefined ? { commit } : {}),
        ...(baseCommit !== undefined ? { baseCommit } : {}),
        signal: context.signal,
      })

      return {
        isGitRepo: true,
        nodeId,
        cwd: ctx.host.redact(cwd),
        repoRoot: ctx.host.redact(repoProbe.repoRoot),
        currentBranch: res.currentBranch,
        ...(res.currentHead !== undefined ? { currentHead: res.currentHead } : {}),
        ...(res.upstream !== undefined ? { upstream: res.upstream } : {}),
        ...(res.commitsAheadOfUpstream !== undefined ? { commitsAheadOfUpstream: res.commitsAheadOfUpstream } : {}),
        ...(res.commitsBehindUpstream !== undefined ? { commitsBehindUpstream: res.commitsBehindUpstream } : {}),
        scope,
        diffBase: res.diffBase as 'HEAD' | 'upstream' | 'commit' | 'baseCommit',
        ...(res.selectedCommit !== undefined ? { selectedCommit: res.selectedCommit } : {}),
        ...(res.baseCommit !== undefined ? { baseCommit: res.baseCommit } : {}),
        commits: res.commits,
        commitsTruncated: res.commitsTruncated,
        summary: res.summary,
        files: res.files,
        filesTruncated: res.filesTruncated,
      }
    },
  })

  ctx.action<InspectWorkspaceFileInput, GitDiffFileResult>({
    id: 'inspect_workspace_file',
    description:
      'Read-only single-file Git diff or bounded untracked file preview for a conversation workspace',
    exposeToPrompt: false,
    idempotent: true,
    inputSchema: INSPECT_WORKSPACE_FILE_INPUT_SCHEMA,
    outputSchema: GIT_DIFF_FILE_RESULT_SCHEMA,
    cli: {
      command: ['changes', 'file'],
      description: 'Read-only single-file Git diff or bounded untracked preview for a conversation workspace',
    },
    async handler(input, context) {
      const { scope, commit, baseCommit } = parseWorkspaceScopeParams(input)

      const { nodeId, cwd } = resolveWorkspaceCoords(ctx, input, context)
      const repoProbe = await probeRepoRoot(ports, nodeId, cwd, context.signal)
      if (!repoProbe.isGitRepo) {
        throw new HelmxError(
          'not_a_git_repo',
          `Directory '${ctx.host.redact(cwd)}' on node ${nodeId} is not a Git repository (${repoProbe.nonGitReason})`,
          400,
          { nodeId, cwd: ctx.host.redact(cwd), reason: repoProbe.nonGitReason },
        )
      }

      return probeGitFileDiff(ports, {
        mode: 'workspace',
        nodeId,
        repoRoot: repoProbe.repoRoot,
        filePath: input.filePath,
        ...(input.oldPath !== undefined ? { oldPath: input.oldPath } : {}),
        scope,
        ...(commit !== undefined ? { commit } : {}),
        ...(baseCommit !== undefined ? { baseCommit } : {}),
        ...(input.contextLines !== undefined ? { contextLines: input.contextLines } : {}),
        signal: context.signal,
      })
    },
  })
}
