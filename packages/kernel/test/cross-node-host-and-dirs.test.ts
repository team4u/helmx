/**
 * Kernel end-to-end tests for:
 * 1. `core:nodes.dirs` Agent & Human parity:
 *    - Unrestricted conversations browse any online node directory freely via `run_action`;
 *    - Conversations whose Profile has `restrictToCwd: true` are strictly confined to same-node
 *      and lexical/canonical `cwd` (`403 path_outside_workspace` on parent, sibling, `/`, `~`,
 *      escaped symlinks, or different `nodeId`);
 *    - Human calls (without `conversationId`) browse freely, and the HTTP route (even with a conversation-scoped
 *      process token) never applied the restriction;
 * 2. `ctx.host.withTargetLock`, `ctx.host.scanNodeTree`, `ctx.host.scopedFs`, and
 *    `ctx.host.readOnlyGitHistory` wired end-to-end through `KernelRuntime` + `PluginHost`
 *    with lifecycle epoch invalidation on plugin disable.
 */
import assert from 'node:assert/strict'
import { mkdir, symlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { test, type TestContext } from 'vitest'
import { fauxAssistantMessage } from '@earendil-works/pi-ai/providers/faux'
import { HelmxError, type HelmxHostApi, type NodeDirectoryListing } from '@helmx/protocol'
import { createEnvFabric } from '@helmx/envfabric'
import { KernelRuntime } from '@helmx/kernel'
import { handleApi } from '@helmx/hub-http'
import { createPlatform } from '@helmx/platform'
import { createPluginBuildProvider } from '@helmx/plugin-build'
import { cleanupDir, makeTempDir } from '@helmx/test-kit/node'
import { makeFauxModels } from './helpers.js'

interface KernelTempDir {
  readonly base: string
  /** Assign the opened runtime here so the single teardown hook closes it before deleting `base`. */
  runtime?: KernelRuntime
}

/**
 * Temp base dir for a kernel test with exactly ONE teardown hook, registered before the runtime exists.
 *
 * Why not `useTempDir` + a separate `t.after(runtime.close)`: node:test runs `after` hooks FIFO and
 * stops at the first throw. With the directory cleanup registered first it deletes `data/` while the
 * runtime's SQLite connections and watchers are still open; POSIX unlinks those files, but Windows fails
 * with EPERM and then never runs `runtime.close()`, leaking watchers until the shard worker hangs.
 */
async function useKernelTempDir(t: TestContext, prefix: string): Promise<KernelTempDir> {
  const holder: KernelTempDir = { base: await makeTempDir(prefix) }
  t.onTestFinished(
    async () => {
      await holder.runtime?.close()
      await cleanupDir(holder.base)
    },
  )
  return holder
}

async function createTestKernel(
  dataDir: string,
  defaultCwd: string,
  extra: { models?: ReturnType<typeof makeFauxModels>['models']; model?: string } = {},
): Promise<KernelRuntime> {
  return KernelRuntime.open({
    dataDir,
    cwd: defaultCwd,
    platform: createPlatform,
    execution: createEnvFabric,
    buildProvider: createPluginBuildProvider(),
    ...(extra.models !== undefined ? { models: extra.models } : {}),
    ...(extra.model !== undefined ? { model: extra.model } : {}),
  })
}

test('core:nodes.dirs: unrestricted Agent has full parity, while Profile.restrictToCwd enforces same-node & lexical/canonical cwd containment', async (t) => {
  const temp = await useKernelTempDir(t, 'helmx-core-nodes-dirs-')
  const base = temp.base
  const dataDir = path.join(base, 'data')
  const workspace = path.join(base, 'workspace')
  const subDir = path.join(workspace, 'sub')
  const outsideDir = path.join(base, 'outside')
  await mkdir(dataDir, { recursive: true })
  await mkdir(subDir, { recursive: true })
  await mkdir(outsideDir, { recursive: true })
  await writeFile(path.join(subDir, 'hello.txt'), 'hi', 'utf8')
  await symlink(outsideDir, path.join(workspace, 'escape-link'))

  const runtime = await createTestKernel(dataDir, workspace)
  temp.runtime = runtime

  // Create one restricted profile and one unrestricted profile.
  await runtime.profiles.save({
    id: 'restricted-role',
    name: 'Restricted Role',
    restrictToCwd: true,
    cwd: workspace,
  })
  await runtime.profiles.save({
    id: 'open-role',
    name: 'Open Role',
    restrictToCwd: false,
    cwd: workspace,
  })

  const restrictedConv = await runtime.conversations.createConversation({
    profileId: 'restricted-role',
    cwd: workspace,
    nodeId: 'local',
  })
  const openConv = await runtime.conversations.createConversation({
    profileId: 'open-role',
    cwd: workspace,
    nodeId: 'local',
  })

  // 1. Human / non-conversation call browses outsideDir freely.
  const humanListing = (await runtime.plugins.invokeAction('core:nodes', 'dirs', {
    id: 'local',
    path: outsideDir,
  })) as NodeDirectoryListing
  assert.equal(humanListing.nodeId, 'local')
  assert.equal(humanListing.path, outsideDir)

  // 2. Unrestricted conversation browses outsideDir freely (Agent parity!).
  const openListing = (await runtime.plugins.invokeAction(
    'core:nodes',
    'dirs',
    { id: 'local', path: outsideDir },
    { conversationId: openConv.id },
  )) as NodeDirectoryListing
  assert.equal(openListing.path, outsideDir)

  // 3. Restricted conversation: allowed inside cwd and cwd/sub.
  const insideRoot = (await runtime.plugins.invokeAction(
    'core:nodes',
    'dirs',
    { id: 'local', path: workspace },
    { conversationId: restrictedConv.id },
  )) as NodeDirectoryListing
  assert.equal(insideRoot.path, workspace)

  const insideSub = (await runtime.plugins.invokeAction(
    'core:nodes',
    'dirs',
    { id: 'local', path: subDir, includeFiles: true },
    { conversationId: restrictedConv.id },
  )) as NodeDirectoryListing
  assert.equal(insideSub.path, subDir)
  assert.ok(insideSub.entries.some((e) => e.name === 'hello.txt' && e.kind === 'file'))

  // 4. Restricted conversation: blocked on outsideDir, parent dir, filesystem root, omitted path (home), symlink escape, and cross-node.
  for (const blockedInput of [
    { id: 'local', path: outsideDir },
    { id: 'local', path: base },
    // The workspace's own filesystem root: `/` on POSIX, the drive root on win32 (a bare `/` is invalid_path there).
    { id: 'local', path: path.parse(workspace).root },
    { id: 'local' },
    { id: 'local', path: path.join(workspace, 'escape-link') },
    { id: 'remote-node', path: workspace },
  ]) {
    await assert.rejects(
      () =>
        runtime.plugins.invokeAction('core:nodes', 'dirs', blockedInput, {
          conversationId: restrictedConv.id,
        }),
      (e: unknown) => e instanceof HelmxError && e.code === 'path_outside_workspace' && e.status === 403,
      `expected 403 path_outside_workspace for ${JSON.stringify(blockedInput)}`,
    )
  }

  // 5. The HTTP route keeps its historical adaptation: a process token scoped to the restricted conversation
  //    still browses outsideDir through GET /api/nodes/:id/dirs (the Hub answers under its own authority).
  const scopedHttp = await handleApi(
    new Request(`http://hub/api/nodes/local/dirs?path=${encodeURIComponent(outsideDir)}`),
    runtime,
    undefined,
    { authKind: 'process', processScope: { nodeId: 'local', conversationId: restrictedConv.id } },
  )
  assert.equal(scopedHttp.status, 200)
  assert.equal(((await scopedHttp.json()) as NodeDirectoryListing).path, outsideDir)
})

test('ctx.host cross-node FS, tree scan, target lock, and readOnlyGitHistory work end-to-end and enforce plugin epoch', async (t) => {
  const temp = await useKernelTempDir(t, 'helmx-host-cross-node-')
  const base = temp.base
  const dataDir = path.join(base, 'data')
  const repoDir = path.join(base, 'repo')
  await mkdir(dataDir, { recursive: true })
  await mkdir(repoDir, { recursive: true })

  const runtime = await createTestKernel(dataDir, repoDir)
  temp.runtime = runtime

  let capturedHost: HelmxHostApi | undefined
  await runtime.plugins.register(
    {
      id: 'test:cross-node-fs',
      definePlugin(ctx) {
        capturedHost = ctx.host
      },
    },
    { enabled: true },
  )
  assert.ok(capturedHost)

  // ScopedFs + withTargetLock + scanNodeTree + readOnlyGitHistory end-to-end.
  const fs = capturedHost.scopedFs({ nodeId: 'local', rootPath: repoDir })
  const created = await fs.createExclusive('notes/demo.md', '# v1\n', { mkdirParents: true })
  assert.ok(created.sha256.length === 64)

  // Verify `updateTextCas` and `editText` forward through `createControlledScopedNodeFs` with task tracking.
  let enterUpdater!: () => void
  const updaterEntered = new Promise<void>((resolve) => { enterUpdater = resolve })
  let releaseUpdater!: () => void
  const updaterGate = new Promise<void>((resolve) => { releaseUpdater = resolve })
  const inFlightUpdate = fs.updateTextCas(
    'notes/demo.md',
    async ({ content }) => {
      enterUpdater()
      await updaterGate
      return `${content}line-2\n`
    },
    { expectedSha256: created.sha256 },
  )
  await updaterEntered
  await assert.rejects(
    () => runtime.plugins.disable('test:cross-node-fs'),
    (e: unknown) => e instanceof HelmxError && e.code === 'plugin_has_live_tasks' && e.status === 409,
  )
  releaseUpdater()
  const updated = await inFlightUpdate
  assert.equal(updated.changed, true)
  assert.equal(updated.content, '# v1\nline-2\n')

  const edited = await fs.editText(
    'notes/demo.md',
    [{ oldText: 'line-2', newText: 'line-2-edited' }],
    { expectedSha256: updated.sha256 },
  )
  assert.equal(edited.changed, true)
  assert.equal(edited.totalReplacements, 1)
  assert.equal(edited.content, '# v1\nline-2-edited\n')

  const scanned = await capturedHost.scanNodeTree('local', repoDir, { extensions: ['.md'] })
  assert.deepEqual(
    scanned.entries.map((e) => e.relPath),
    ['notes/demo.md'],
  )

  const lockResult = await capturedHost.withTargetLock({ nodeId: 'local', path: repoDir }, async () => 'locked-ok')
  assert.equal(lockResult, 'locked-ok')

  const initRes = await capturedHost.readOnlyGitHistory.initRepo('local', repoDir)
  assert.equal(initRes.initialized, true)
  const commitRes = await capturedHost.readOnlyGitHistory.commitPaths('local', repoDir, ['notes/demo.md'], 'init demo')
  assert.equal(commitRes.committed, true)
  assert.ok(commitRes.rev)
  const hist = await capturedHost.readOnlyGitHistory.listFileHistory('local', repoDir, 'notes/demo.md')
  assert.equal(hist.entries.length, 1)
  const rev = await capturedHost.readOnlyGitHistory.readFileRevision('local', repoDir, 'notes/demo.md', commitRes.rev!)
  assert.equal(rev.content, '# v1\nline-2-edited\n')

  // Disabling plugin invalidates stale handles (epoch guard).
  await runtime.plugins.disable('test:cross-node-fs')
  await assert.rejects(
    async () => fs.readText('notes/demo.md'),
    (e: unknown) => e instanceof HelmxError && e.status === 409,
  )
  await assert.rejects(
    async () => fs.updateTextCas('notes/demo.md', ({ content }) => content),
    (e: unknown) => e instanceof HelmxError && e.status === 409,
  )
  await assert.rejects(
    async () => fs.editText('notes/demo.md', [{ oldText: '# v1', newText: '# v2' }]),
    (e: unknown) => e instanceof HelmxError && e.status === 409,
  )
  await assert.rejects(
    async () => capturedHost!.scanNodeTree('local', repoDir),
    (e: unknown) => e instanceof HelmxError && e.status === 409,
  )
  await assert.rejects(
    async () => capturedHost!.readOnlyGitHistory.detectRepo('local', repoDir),
    (e: unknown) => e instanceof HelmxError && e.status === 409,
  )
})

test('ctx.host.completeText: supports stateless completion without conversationId (explicit model, global defaultModel, and 409 when unconfigured)', async (t) => {
  const temp = await useKernelTempDir(t, 'helmx-stateless-complete-')
  const base = temp.base
  const dataDir = path.join(base, 'data')
  await mkdir(dataDir, { recursive: true })

  const { models, faux } = makeFauxModels()
  const runtime = await createTestKernel(dataDir, base, { models })
  temp.runtime = runtime

  let hostApi: HelmxHostApi | undefined
  await runtime.plugins.register(
    {
      id: 'test:stateless-complete',
      definePlugin(ctx) {
        hostApi = ctx.host
      },
    },
    { enabled: true },
  )
  assert.ok(hostApi)

  // 1. Neither input.model nor global defaultModel configured -> 409 model_not_configured.
  await assert.rejects(
    () =>
      hostApi!.completeText({
        systemPrompt: 'Rewrite cleanly.',
        text: 'draft text',
      }),
    (e: unknown) => e instanceof HelmxError && e.code === 'model_not_configured' && e.status === 409,
  )

  // 2. Explicit input.model succeeds without any conversationId.
  faux.setResponses([fauxAssistantMessage('rewritten via explicit model')])
  const explicitOut = await hostApi.completeText({
    model: 'faux/faux-1',
    systemPrompt: 'Rewrite cleanly.',
    text: 'draft text',
  })
  assert.equal(explicitOut, 'rewritten via explicit model')

  // 3. Global defaultModel succeeds without conversationId or explicit model.
  await runtime.models.setDefaultModel('faux/faux-1')
  faux.setResponses([fauxAssistantMessage('rewritten via defaultModel')])
  const defaultOut = await hostApi.completeText({
    systemPrompt: 'Rewrite cleanly.',
    text: 'draft text',
  })
  assert.equal(defaultOut, 'rewritten via defaultModel')
})
