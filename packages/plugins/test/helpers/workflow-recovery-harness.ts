/**
 * Shared fixture for `workflow-recovery-*.integration.test.ts` and `background-restart.integration.test.ts`:
 * persisted RunHeader/RunDetail readers, real `helmx` CLI runner, self-SIGKILL seeder runner, and workflow+worktree Hub runtime.
 */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import type { PluginDefinition } from '@helmx/protocol'
import type { WorkflowRunSummary } from '../../src/contracts.js'
import type { KernelRuntime } from '@helmx/kernel'
import type { RunHeader } from '../../src/workflow/runs/index.js'
import { createWorktreePlugin } from '../../src/worktree.js'
import { type FauxProviderHandle } from './plugin-test-env.js'

import { makePluginSeeder, nodeInvocation, pluginsDir, repoRoot, sourceTsconfig } from './plugin-seeder.js'
import { openWorkflowRuntime, readRunDetail } from './workflow-plugin-host-harness.js'
export { PI_AI_FAUX_URL } from './plugin-seeder.js'

const seeder = makePluginSeeder(['workflow', 'worktree'])
const CLI_DIST_ENTRY = join(repoRoot, 'packages/cli/dist/index.js')
const CLI_SRC_ENTRY = join(repoRoot, 'packages/cli/src/index.ts')
const CLI_USE_DIST = seeder.useDist && existsSync(CLI_DIST_ENTRY)

export const KERNEL_URL = seeder.sourceUrl('kernel')
export const PLATFORM_URL = seeder.sourceUrl('platform')
export const ENVFABRIC_URL = seeder.sourceUrl('envfabric')
export const PLUGIN_BUILD_URL = seeder.sourceUrl('plugin-build')
export const WORKFLOW_URL = seeder.sourceUrl('plugins', 'workflow')
export const WORKTREE_URL = seeder.sourceUrl('plugins', 'worktree')

export function buildWorkflowSeederOpenSnippet(options: { withWorktree?: boolean } = {}): string {
  const plugins = [{ entry: 'workflow', factory: 'createWorkflowPlugin' }]
  if (options.withWorktree) plugins.push({ entry: 'worktree', factory: 'createWorktreePlugin' })
  return seeder.openSnippet('openWorkflowApp', plugins)
}

export const makeHoldToolPlugin = (id: string, toolName: string, onEnter?: () => void, replay = `${toolName}-replayed`): PluginDefinition => ({
  id, name: id,
  definePlugin(ctx) {
    ctx.tool({
      name: toolName, description: '阻塞测试工具', replay: 'safe', inputSchema: { type: 'object', properties: {} },
      execute: async (_input, toolCtx) => {
        if (!onEnter) return replay
        onEnter()
        return new Promise<never>((_, reject) => {
          if (toolCtx.signal?.aborted) { reject(new Error('aborted')); return }
          toolCtx.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
        })
      },
    })
  },
})

export const inspectRun = async (kernel: KernelRuntime, runId: string) =>
  ((await kernel.plugins.invokeAction('builtin:workflow', 'inspect', { runId })) as { run: WorkflowRunSummary }).run

export const readPersistedDetail = (dataDir: string, runId: string) =>
  readRunDetail(join(dataDir, 'plugins', 'builtin%3Aworkflow'), runId)

export function readPersistedHeader(kernel: KernelRuntime, runId: string): RunHeader {
  const row = kernel.kvStore.get('builtin:workflow', 'runs', runId)
  assert.ok(row !== undefined, `missing KV RunHeader for ${runId}`)
  return JSON.parse(row.valueJson) as RunHeader
}

export function workflowCliInvocation(args: string[], env: NodeJS.ProcessEnv, useDist = CLI_USE_DIST) {
  return nodeInvocation(useDist ? CLI_DIST_ENTRY : CLI_SRC_ENTRY, args, useDist,
    useDist ? env : { ...env, TSX_TSCONFIG_PATH: sourceTsconfig })
}

export async function runCli(args: string[], env: NodeJS.ProcessEnv): Promise<{ code: number | null; out: string; err: string }> {
  const invocation = workflowCliInvocation(args, env)
  return await new Promise((resolvePromise, reject) => {
    const child = spawn(process.execPath, invocation.args, { env: invocation.env, stdio: ['ignore', 'pipe', 'pipe'] })
    let out = ''
    let err = ''
    child.stdout.on('data', (d: Buffer) => { out += d.toString('utf8') })
    child.stderr.on('data', (d: Buffer) => { err += d.toString('utf8') })
    child.on('error', reject)
    child.on('close', (code) => resolvePromise({ code, out, err }))
  })
}

export async function spawnSigkillSeeder(
  seedDir: string,
  scriptBody: string,
  readyPattern: RegExp,
  extraEnv: Record<string, string>,
): Promise<string> {
  const { stdout } = await seeder.start(seedDir, 'seeder', scriptBody, readyPattern, {
    cwd: pluginsDir,
    env: { HOME: seedDir, HELMX_WATCHDOG_INTERVAL_MS: '0', ...extraEnv },
  })
  return stdout
}

export const openWorkflowHubRuntime = (dataDir: string, faux: FauxProviderHandle) =>
  openWorkflowRuntime({ dataDir, faux, extraPlugins: [createWorktreePlugin()], autoStart: true })
