/**
 * `builtin:changes` actions (`inspect_workspace` / `inspect_workspace_file`).
 * Resolves `(nodeId, cwd)` strictly from conversation or registered terminal; never runs full-repo `git diff`.
 */
import { HelmxError, s, type HelmxPluginContext, type Infer, type PluginActionContext } from '@helmx/protocol'
import type { GitDiffFileResult, WorkspaceDiffScope, WorkspaceInspectResult } from '../contracts.js'
import { guardGitProbe, guardWorkspace } from './access.js'
import { GIT_DIFF_COMMIT_ENTRY_SCHEMA, GIT_DIFF_FILE_ENTRY_SCHEMA, GIT_DIFF_FILE_RESULT_SCHEMA, GIT_DIFF_SUMMARY_SCHEMA } from '../git-diff/git-diff-schemas.js'
import { validateGitCommitSha } from '../git-diff/git-diff-parser.js'
import { probeGitFileDiff, probeGitSummary, probeRepoRoot, type GitDiffNodePorts } from '../git-diff/git-diff-probe.js'
import { NON_GIT_REASONS, WORKSPACE_DIFF_BASES, WORKSPACE_DIFF_SCOPES } from './git-diff-values.js'

const WORKSPACE_COMMON_PROPS = {
  conversationId: s.optional(s.integer({ minimum: 1, description: 'Conversation ID whose (nodeId, cwd) workspace will be inspected (defaults to current conversation context)' })),
  terminalId: s.optional(s.string({ minLength: 1, description: 'Registered persistent terminal ID whose (nodeId, cwd) workspace will be inspected' })),
  commit: s.optional(s.string({ description: '7-64 char commit SHA to inspect when scope is commit' })),
  baseCommit: s.optional(s.string({ description: '7-64 char baseline commit SHA required when scope is since' })),
}

const INSPECT_WORKSPACE_INPUT_SCHEMA = s.object({
  ...WORKSPACE_COMMON_PROPS,
  scope: s.optional(s.enum(WORKSPACE_DIFF_SCOPES, { description: 'Diff scope: working (uncommitted vs HEAD), unpushed (@{upstream}..HEAD), commit (single commit), or since (baseCommit vs working tree)' })),
})

const INSPECT_WORKSPACE_OUTPUT_SCHEMA = s.object({
  isGitRepo: s.boolean(),
  nodeId: s.string(),
  cwd: s.string(),
  nonGitReason: s.optional(s.enum(NON_GIT_REASONS)),
  repoRoot: s.optional(s.string()),
  currentBranch: s.optional(s.string()),
  currentHead: s.optional(s.string()),
  upstream: s.optional(s.string()),
  commitsAheadOfUpstream: s.optional(s.number()),
  commitsBehindUpstream: s.optional(s.number()),
  scope: s.optional(s.enum(WORKSPACE_DIFF_SCOPES)),
  diffBase: s.optional(s.enum(WORKSPACE_DIFF_BASES)),
  selectedCommit: s.optional(s.string()),
  baseCommit: s.optional(s.string()),
  commits: s.optional(s.array(GIT_DIFF_COMMIT_ENTRY_SCHEMA)),
  commitsTruncated: s.optional(s.boolean()),
  summary: s.optional(GIT_DIFF_SUMMARY_SCHEMA),
  files: s.optional(s.array(GIT_DIFF_FILE_ENTRY_SCHEMA)),
  filesTruncated: s.optional(s.boolean()),
})

const INSPECT_WORKSPACE_FILE_INPUT_SCHEMA = s.object({
  ...WORKSPACE_COMMON_PROPS,
  filePath: s.string({ minLength: 1, description: 'Repo-relative POSIX path of the changed or untracked file to inspect' }),
  oldPath: s.optional(s.string({ description: 'Optional original repo-relative path for renamed or copied files' })),
  scope: s.optional(s.enum(WORKSPACE_DIFF_SCOPES, { description: 'Diff scope matching the summary query' })),
  contextLines: s.optional(s.integer({ minimum: 0, maximum: 20, description: 'Unified diff context lines (0-20; defaults to 3)' })),
})

type InspectWorkspaceInput = Infer<typeof INSPECT_WORKSPACE_INPUT_SCHEMA>
type InspectWorkspaceFileInput = Infer<typeof INSPECT_WORKSPACE_FILE_INPUT_SCHEMA>

async function resolveAndProbeWorkspace(
  ctx: HelmxPluginContext,
  ports: GitDiffNodePorts,
  input: InspectWorkspaceInput | InspectWorkspaceFileInput,
  context: PluginActionContext,
) {
  const scope: WorkspaceDiffScope = input.scope ?? 'working'
  const commit = input.commit !== undefined ? validateGitCommitSha(input.commit, 'commit') : undefined
  const baseCommit = input.baseCommit !== undefined ? validateGitCommitSha(input.baseCommit, 'baseCommit') : undefined
  if (scope === 'since' && baseCommit === undefined) {
    throw new HelmxError('validation_error', 'baseCommit is required when scope is "since"', 400)
  }

  const source = guardWorkspace(ctx, input.terminalId, input.conversationId ?? context.conversationId)
  const { nodeId, cwd } = source
  const repoProbe = await probeRepoRoot(ports, nodeId, cwd, context.signal)
  source.check()
  if (!repoProbe.isGitRepo) return { ...repoProbe, nodeId, cwd }
  const target = { mode: 'workspace' as const, nodeId, repoRoot: repoProbe.repoRoot, scope, commit, baseCommit, signal: context.signal }
  const access = guardGitProbe(ctx, ports, source, repoProbe.repoRoot, 'filePath' in input ? input : undefined)
  return { isGitRepo: true as const, nodeId, cwd, target, access }
}

export function registerChangesActions(ctx: HelmxPluginContext): void {
  const ports: GitDiffNodePorts = {
    exec: (nodeId, cwd, args, options) =>
      ctx.host.execEnv(
        { command: [...args], nodeId, cwd, ...(options?.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}) },
        options?.signal !== undefined ? { signal: options.signal } : undefined,
      ),
    executionEnv: (nodeId, cwd) => ctx.host.executionEnv(nodeId, cwd),
    redact: (text) => ctx.host.redact(text),
  }

  ctx.action<InspectWorkspaceInput, WorkspaceInspectResult>({
    id: 'inspect_workspace',
    description: 'Read-only structured Git change summary for a conversation workspace (uncommitted working tree, unpushed commits, commit history, or diff since a selected commit)',
    exposeToPrompt: false,
    idempotent: true,
    inputSchema: INSPECT_WORKSPACE_INPUT_SCHEMA,
    outputSchema: INSPECT_WORKSPACE_OUTPUT_SCHEMA,
    cli: { command: ['changes', 'inspect'], description: 'Read-only Git change summary for a conversation workspace' },
    async handler(input, context) {
      const repoProbe = await resolveAndProbeWorkspace(ctx, ports, input, context)
      const { nodeId, cwd } = repoProbe
      if (!repoProbe.isGitRepo) {
        return { isGitRepo: false, nodeId, cwd: ctx.host.redact(cwd), nonGitReason: repoProbe.nonGitReason }
      }
      const { commitsAhead: _worktreeOnly, ...summary } = await probeGitSummary(repoProbe.access.ports, repoProbe.target)
      await repoProbe.access.finish()
      return {
        isGitRepo: true, nodeId, cwd: ctx.host.redact(cwd), repoRoot: ctx.host.redact(repoProbe.target.repoRoot),
        scope: repoProbe.target.scope, ...summary,
      }
    },
  })

  ctx.action<InspectWorkspaceFileInput, GitDiffFileResult>({
    id: 'inspect_workspace_file',
    description: 'Read-only single-file Git diff or bounded untracked file preview for a conversation workspace',
    exposeToPrompt: false,
    idempotent: true,
    inputSchema: INSPECT_WORKSPACE_FILE_INPUT_SCHEMA,
    outputSchema: GIT_DIFF_FILE_RESULT_SCHEMA,
    cli: { command: ['changes', 'file'], description: 'Read-only single-file Git diff or bounded untracked preview for a conversation workspace' },
    async handler(input, context) {
      const repoProbe = await resolveAndProbeWorkspace(ctx, ports, input, context)
      const { nodeId, cwd } = repoProbe
      if (!repoProbe.isGitRepo) {
        throw new HelmxError('not_a_git_repo', `Directory '${ctx.host.redact(cwd)}' on node ${nodeId} is not a Git repository (${repoProbe.nonGitReason})`, 400, {
          nodeId, cwd: ctx.host.redact(cwd), reason: repoProbe.nonGitReason,
        })
      }
      const { filePath, oldPath, contextLines } = input
      const result = await probeGitFileDiff(repoProbe.access.ports, { ...repoProbe.target, filePath, oldPath, contextLines })
      await repoProbe.access.finish()
      return result
    },
  })
}
