# SP-4: 后端与构建基座收薄实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 在零新增生产依赖、100% 守住 16 包单向依赖 DAG、全部跨包窄端口与安全不变量的前提下，将 `@helmx/env-io`/`@helmx/envfabric`/`@helmx/node` 三包镜像、`@helmx/plugin-build` 四处路径/Manifest/预构建重复、`@helmx/kernel` 工具契约与转发样板以及 `@helmx/hub-http` 路由/端口/流式样板系统性收薄，并通过表驱动与共享夹具收敛后端测试冗余，使 SP-1/SP-2 全部基线锁零漂移且 `HELMX_CLEAN_DIST=1 pnpm verify` 全绿。

**Architecture:** 分三波推进并确保 Wave 2 五个任务文件所有权严格零重叠（可直接 Swarm 并行）：① **Wave 1（共享基座下沉）**：利用 `@helmx/env-io` 已被 `envfabric` / `node` / `plugin-build` / `kernel` / `hub-http` 五包直接依赖的既有 DAG 位置，下沉 5-byte pipe 二进制帧编解码 + `decodeWsRawData` + `normalizePipeProcessInput`、realpath 最近祖先逃逸解析（`resolveNearestRealpathSync` / `isOutsideBase` / `isLexicallyOutsideDir`）、`validateScanTreeOptions` 与 `createKeyedMutex`；② **Wave 2（五条完全无交集并行轨道）**：Track A1 `@helmx/envfabric`（统一 `ws-stream-gateway` / `StreamTable` / `NodeRegistry.#openRemoteStream` 并消费 `env-io`）、Track A2 `@helmx/node`（删除重复 pipe 帧编解码并统一 `openNodeWsStream` 与 RPC 校验）、Track B `@helmx/plugin-build`（收敛四处路径逃逸检查与 Manifest/预构建校验，**严守** `plugin-ui-hygiene.ts` 与 `plugin-css-scope.ts` 零改动）、Track C1 `@helmx/kernel` `tools/`（用 SP-2 `s.*` + `compileValidator` 收薄 `tool-result-contract` / `edit-engine` / `read-tool` / `file-ops` / `artifact-tools` / `ask-tools`）、Track C2 `@helmx/kernel` runtime+plugins（收薄 `host-api` 端口组包装与 `ConversationService` 成对 guarded 转发壳，保留全部窄端口与 `core-skills/*.ts`）、Track D `@helmx/hub-http`（收口 `route-context` `dispatchOrNotFound` / `assertPort` / NDJSON 流辅助，保留 `core-operation-router.ts` 与 `sse.ts` 背压，绝不引入 Hono）；③ **Wave 3（高 ROI 后端测试表驱动收敛 + 集成验收）**：在不删减任何 E2E、集成或安全红线断言的前提下，抽取共享测试夹具并将冗长逐字段负例表驱动化，最后在集成 worktree 跑通全量 `HELMX_CLEAN_DIST=1 pnpm verify`。

**Tech Stack:** Node.js `>=24.12.0`、`pnpm@12.16.1`、TypeScript 5.x（`strict: true`、`noUncheckedIndexedAccess: true`、零 `any` 与零 `@ts-*` 抑制）、既有 `@helmx/protocol` `s.*` + `compileValidator` + `checkSchema`（SP-2 已合入 `main` `a8a6815c4`）、Vitest（SP-1 已合入 `main`）。

## Global Constraints

- **前提假设（SP-1 & SP-2 已合入 `main` `a8a6815c4`）**：`@helmx/protocol/browser` 已导出零依赖 `s.*` / `Infer<S>` / `SCHEMA_PRIMITIVES`，`@helmx/protocol` 已导出 `compileValidator` / `checkSchema` / `parseOrThrow` / `isValidForwardId`；测试统一采用 Vitest 原生契约（`import { describe, test } from 'vitest'` + `import assert from 'node:assert/strict'`，禁 `node:test`，禁 `{ timeout: 60_000 }`），单跑文件一律用 `node scripts/run-tests.mjs <file...>`。
- **Worktree 隔离铁律**：严禁在主仓 `/root/code/helm` 直接改代码，严禁使用 `/tmp`；宿主分配共享隔离 worktree 时直接使用，未分配时于 `/root/code/helm-worktrees/feat-sp4-<track>` 实施并在独立集成 worktree 合拢后一步合回 `main`。
- **零新依赖 & 16 包单向依赖红线**：SP-4 严禁新增任何 `dependencies` 或 `devDependencies`（不引 Hono、不引 Commander、不引 LightningCSS、不引任何 `.node` 原生库）；所有跨包引用必须走 `package.json` 公开 `exports` 且严格通过 `packages/kernel/test/package-boundaries.test.ts`。
- **关键不可触碰边界（硬锁）**：
  1. 保留 `packages/plugin-build/src/plugin-ui-hygiene.ts`（零依赖纯 JS）与 `packages/plugin-build/src/plugin-css-scope.ts`（零依赖纯 JS）完整不动；绝不用无 AST API 的 `esbuild` 硬改，绝不让 `t=0` `scripts/check-test-hygiene.mjs` 依赖 `dist/`。
  2. 保留 `@helmx/kernel` 全部跨包窄端口（`platform-ports.ts`、`ExecutionTargetPort`、`NodeControlPort`、`EventStreamPort`、`CoreRoutesTarget`）、`runtime/core-skills/*.ts` 代码级双向锁，以及 `package-boundaries.test.ts` 显式校验的符号位置（`node-manager.ts` `nodeCredentials: NodeCredentialPort`、`runtime-bootstrap.ts` `addRedaction: (secret: string) => {`、`runtime-host-backend.ts` `kits-state.json`、`env-io/src/json-config-file.ts` 纯 `node:*`/`./` 依赖、`hub-http/src/sse.ts` `text/event-stream`）。
  3. 保留 `@helmx/hub-http` `core-operation-router.ts` 与 `sse.ts` 字节预算背压原样不变。
  4. 保留 SP-1 基线锁 `packages/hub/test/capability-baseline.integration.test.ts`（及其 `fixtures/capability-baseline.json`）与 `packages/cli/test/scripts/cli-plugin-sdk-types.test.ts` 100% 原样通过，绝不弱化或覆写基线快照。
- **零 `any`、零 `@ts-*`、零向后兼容层**：`packages/*/src` 严禁显式 `any` 或 `@ts-ignore`/`@ts-expect-error`/`@ts-nocheck`；内部重构不留死代码或双轨实现，对外公开包导出按需保签名避免破坏跨包契约。
- **安全与诚实性红线不动**：`AskDoc` CAS、`SecretStash` 脱敏（含 16 MiB 压缩炸弹上限）、来源诚实、`409 self_mutation_forbidden`、Plan Mode 写拦截、`409 node_offline` / `503 node_draining` / `403 path_escape` 显式报错（绝不回退本机或静默降级）100% 保持。
- **提交规范**：使用中文 Conventional Commits，严禁附加 `Co-Authored-By`。

---

## File Structure & Honest LOC Budget

### 2026-12-08（SP-2 合入 `a8a6815c4` 后）实测基线

| 包 | 当前源码行 | 当前测试行 | SP-4 核心动作 |
| --- | ---: | ---: | --- |
| `@helmx/env-io` | 8,693 | 6,240 | 下沉三包共享 pipe 帧编解码、RawData 解码、realpath 逃逸解析、tree-scan 校验与 `createKeyedMutex` |
| `@helmx/envfabric` | 8,088 | 3,108 | 统一 WS 双向流网关与 `StreamTable`、合拢 `NodeRegistry` pipe/tunnel 握手状态机、去重 pipe 编解码与入参校验 |
| `@helmx/node` | 8,306 | 9,140 | 删除重复 pipe 帧编解码、合并 `openNodePipeStream`/`openNodeTunnelStream` 为 `openNodeWsStream`、收薄 RPC 校验 |
| `@helmx/plugin-build` | 9,945 | 5,594 | 收敛四处路径/symlink 逃逸检查、Manifest 解析与预构建校验（不动 `plugin-ui-hygiene.ts` 与 `plugin-css-scope.ts`） |
| `@helmx/kernel` | 56,689 | 78,096 | 用 `s.*`/`compileValidator` 收薄 `tools/` 契约与入参；收薄 `host-api` 端口组与 `ConversationService` 成对 guarded 壳；删重复 `shared/keyed-mutex.ts` |
| `@helmx/hub-http` | 6,099 | 8,167 | 统一 `dispatchOrNotFound` / `assertPort` / NDJSON 流辅助 / JSON 上传校验 / `isValidForwardId`（不动 `sse.ts` / `core-operation-router.ts`） |
| **合计（6 包）** | **97,820** | **110,345** | **零新依赖、零破壁、零功能回退** |

### 诚实减重预算（基于 `a8a6815c4` 逐文件源码核验）

> 说明：总体设计文档 v4 在 SP-2 落地前对 SP-4 粗估生产源码 `-7k~-10k`、测试 `-15k~-25k`。在 SP-2 合入 `a8a6815c4` 后逐文件核验发现四项客观事实：① SP-2 已提前收薄 `@helmx/kernel` 5 大校验器（净减 ~1.4k 行），`@helmx/hub-http` 也已由 `createCoreOperationRouter` 承接 78 个端点；② `@helmx/plugin-build` 按红线完整保留 1,179L `plugin-ui-hygiene.ts` 与 792L `plugin-css-scope.ts`；③ `@helmx/kernel` 保留 2,427L `core-skills/*.ts` 代码锁与全部跨包窄端口，且 `store/*-repo.ts` 现状已精简无脂肪；④ `packages/hub/src/node-auto-upgrade.ts`（938L）是高内聚无镜像策略状态机，不作无意义重写。以下为 SP-4 逐任务实打实的诚实净增减预算：

| 波次 / 轨道 | 任务 | 范围（完全无交集） | 生产源码净变化 | 测试净变化 | 关键交付 |
| --- | --- | --- | ---: | ---: | --- |
| Wave 1 | Task 1 | `packages/env-io/**` | **+345L** | +205L | 下沉 5-byte pipe 帧、RawData 解码、realpath 逃逸、tree-scan 校验、`createKeyedMutex` |
| Wave 2 / A1 | Task 2 | `packages/envfabric/**` | **-1,010L** | -90L | 统一 `ws-stream-gateway` / `StreamTable` / `#openRemoteStream`，消费 `env-io` |
| Wave 2 / A2 | Task 3 | `packages/node/**` | **-760L** | 0L | 删除镜像 pipe 编解码、合并 `openNodeWsStream`、收薄 RPC/upgrade 校验 |
| Wave 2 / B | Task 4 | `packages/plugin-build/**` | **-660L** | 0L | 四处 realpath 逃逸/Manifest/预构建校验归一（不动 hygiene/css-scope） |
| Wave 2 / C1 | Task 5 | `packages/kernel/src/runtime/tools/**` | **-635L** | 0L | `tool-result-contract` / `edit-engine` / `read-tool` / `file-ops` / `artifact-tools` / `ask-tools` 收薄 |
| Wave 2 / C2 | Task 6 | `packages/kernel/src/{runtime,plugins,shared}/**`（不含 `tools/**`） | **-570L** | 0L | `host-api` 端口组、`ConversationService` guarded 壳、单消费 helper 合并、删 `shared/keyed-mutex.ts` |
| Wave 2 / D | Task 7 | `packages/hub-http/**` | **-420L** | 0L | `route-context` `dispatchOrNotFound`/`assertPort`/NDJSON 辅助、去重 forwardId 与上传校验 |
| Wave 3 | Task 8 | 6 包 `test/**` 收薄 + 集成合拢 `pnpm verify` | 0L | **-8,600L ~ -11,300L** | 共享测试夹具 + 负例表驱动化 + SP-1/SP-2 基线零漂移 + `HELMX_CLEAN_DIST=1 pnpm verify` 全绿 |
| **合计** | **Tasks 1–8** | **SP-4 实测净减重** | **~-3,710L**（**-3.5k ~ -4.5k**） | **~-8,485L ~ -11,185L** | 16 包 DAG 零破壁、零新依赖、100% 行为等价 |

### Swarm Wave & Parallel Ownership Matrix（零文件冲突证明）

```text
Wave 1 (串行底座):
  └── Task 1: packages/env-io/**
         │  (合并/构建完成后，Wave 2 全部 6 个任务可并行派发，零重叠文件!)
         ├──► Task 2 (Track A1): packages/envfabric/**
         ├──► Task 3 (Track A2): packages/node/**
         ├──► Task 4 (Track B):  packages/plugin-build/**
         ├──► Task 5 (Track C1): packages/kernel/src/runtime/tools/**
         ├──► Task 6 (Track C2): packages/kernel/src/{plugins,shared,runtime/{conversation-service,conversation-profile,runtime-agent-spawn}}**
         └──► Task 7 (Track D):  packages/hub-http/**
                 │
Wave 3 (集成 worktree):
                 └──► Task 8: 合拢 Wave 2 分支 + 6 包 test/** 表驱动收敛 + HELMX_CLEAN_DIST=1 pnpm verify
```

> 边界校验：Task 5 严格只编辑 `packages/kernel/src/runtime/tools/**`；Task 6 严格不碰 `packages/kernel/src/runtime/tools/**`。因此 Wave 2 全部 6 个任务两两文件交集为空（$\emptyset$），可直接并行开发并在 Wave 3 无冲突合并。

---

### Task 1: `@helmx/env-io` 共享后端原语下沉（Wave 1 底座）

**Files:**
- Create: `packages/env-io/src/pipe-framing.ts`
- Modify: `packages/env-io/src/path-containment.ts`
- Modify: `packages/env-io/src/tree-scan.ts`
- Modify: `packages/env-io/src/keyed-mutex.ts`
- Modify: `packages/env-io/src/index.ts`
- Test: `packages/env-io/test/pipe-framing.test.ts`
- Test: `packages/env-io/test/path-containment.test.ts`

**Interfaces:**
- Consumes: `HelmxError`, `NODE_PIPE_FRAME`, `NODE_PIPE_FRAME_HEADER_BYTES`, `NODE_PIPE_MAX_FRAME_PAYLOAD_BYTES`, `type NodePipeFrameType`, `type EnvScanTreeOptions` from `@helmx/protocol`
- Produces (exported from `@helmx/env-io` root `packages/env-io/src/index.ts`):
  - From `pipe-framing.ts`:
    - `export interface DecodedPipeFrame { readonly type: NodePipeFrameType; readonly payload: Buffer }`
    - `export function isValidPipeFrameType(value: number): value is NodePipeFrameType`
    - `export function encodePipeFrame(type: NodePipeFrameType, payload?: Uint8Array, maxPayloadBytes?: number): Buffer`
    - `export function encodePipeFramesChunked(type: typeof NODE_PIPE_FRAME.STDIN | typeof NODE_PIPE_FRAME.STDOUT | typeof NODE_PIPE_FRAME.STDERR, data: Uint8Array, maxPayloadBytes?: number): Buffer[]`
    - `export class PipeFrameDecoder { constructor(maxPayloadBytes?: number); hasIncompleteFrame(): boolean; push(chunk: Uint8Array): DecodedPipeFrame[] }`
    - `export function decodeWsRawData(raw: unknown, maxBytes?: number): string`
    - `export interface NormalizedPipeProcessInput { readonly pipeId?: string; readonly command: string; readonly args: readonly string[]; readonly cwd: string; readonly env: Readonly<Record<string, string>> | undefined; readonly detached: boolean; readonly detachable: boolean; readonly timeoutMs: number }`
    - `export function normalizePipeProcessInput(raw: unknown, options?: { label?: string; requirePipeId?: boolean; defaultTimeoutMs?: number }): { ok: true; value: NormalizedPipeProcessInput } | { ok: false; message: string; details?: Record<string, unknown> }`
  - From `path-containment.ts`:
    - `export const nativeRealpathSync: (target: string) => string`
    - `export function normalizeContainmentPath(targetPath: string): string`
    - `export function isOutsideBase(base: string, target: string, options?: { caseAware?: boolean }): boolean`
    - `export function isLexicallyOutsideDir(dirAbs: string, dirReal: string | undefined, rawPath: string, resolvedPath: string, options?: { caseAware?: boolean }): boolean`
    - `export type NearestRealpathResult = { kind: 'ok'; real: string; existingAncestor: string; trailing: readonly string[] } | { kind: 'dangling-symlink' } | { kind: 'symlink-loop' }`
    - `export function resolveNearestRealpathSync(target: string): NearestRealpathResult`
  - From `tree-scan.ts`:
    - `export interface ValidatedScanTreeOptions { readonly rootPath: string; readonly ignoreDirs?: string[]; readonly ignoreHidden: boolean; readonly extensions?: string[]; readonly maxEntries: number }`
    - `export function validateScanTreeOptions(rootPath: unknown, opts: EnvScanTreeOptions | Record<string, unknown> | undefined, options?: { label?: string; rootFieldName?: string; rejectUnknownKeys?: boolean }): { ok: true; value: ValidatedScanTreeOptions } | { ok: false; message: string }`
  - From `keyed-mutex.ts`:
    - `export function createKeyedMutex<K = string>(): { run<T>(key: K, fn: () => Promise<T>): Promise<T> }`

- [ ] **Step 1: 核验隔离 Worktree 并完成首轮构建**

Run:
```bash
pwd && git worktree list --porcelain && git status --short
```
若尚未安装依赖或未构建（新建 worktree），先执行：
```bash
pnpm install --prefer-offline && pnpm build
```
Expected: `pnpm build` 退出码 `0`。

- [ ] **Step 2: 编写失败测试 `packages/env-io/test/pipe-framing.test.ts` 与 `packages/env-io/test/path-containment.test.ts`**

Create `packages/env-io/test/pipe-framing.test.ts`:
```ts
import assert from 'node:assert/strict'
import { describe, test } from 'vitest'
import { HelmxError, NODE_PIPE_FRAME } from '@helmx/protocol'
import {
  createKeyedMutex,
  decodeWsRawData,
  encodePipeFrame,
  encodePipeFramesChunked,
  normalizePipeProcessInput,
  PipeFrameDecoder,
  validateScanTreeOptions,
} from '../src/index.js'

describe('env-io shared pipe framing, WS raw-data decode, and input validators', () => {
  test('encodes and decodes 5-byte pipe frames across arbitrary 1-byte chunk splits', () => {
    const f1 = encodePipeFrame(NODE_PIPE_FRAME.STDIN, Buffer.from('hello'))
    const f2 = encodePipeFrame(NODE_PIPE_FRAME.STDIN_EOF)
    const f3 = encodePipeFrame(NODE_PIPE_FRAME.EXIT, Buffer.from('{"exitCode":0,"signal":null}'))
    const combined = Buffer.concat([f1, f2, f3])

    const decoder = new PipeFrameDecoder()
    const decoded = []
    for (let i = 0; i < combined.length; i += 1) {
      decoded.push(...decoder.push(combined.subarray(i, i + 1)))
    }
    assert.equal(decoder.hasIncompleteFrame(), false)
    assert.equal(decoded.length, 3)
    assert.equal(decoded[0]!.type, NODE_PIPE_FRAME.STDIN)
    assert.equal(decoded[0]!.payload.toString('utf8'), 'hello')
    assert.equal(decoded[1]!.type, NODE_PIPE_FRAME.STDIN_EOF)
    assert.equal(decoded[1]!.payload.byteLength, 0)
    assert.equal(decoded[2]!.type, NODE_PIPE_FRAME.EXIT)
  })

  test('chunks large buffers and rejects protocol violations with HelmxError code node_pipe_protocol_error', () => {
    const chunks = encodePipeFramesChunked(NODE_PIPE_FRAME.STDOUT, Buffer.alloc(10, 0x61), 4)
    assert.equal(chunks.length, 3)
    assert.throws(
      () => encodePipeFrame(NODE_PIPE_FRAME.STDIN_EOF, Buffer.from('x')),
      (err: unknown) => err instanceof HelmxError && err.code === 'node_pipe_protocol_error',
    )
    const decoder = new PipeFrameDecoder(4)
    const badHeader = Buffer.from([0x99, 0, 0, 0, 0])
    assert.throws(
      () => decoder.push(badHeader),
      (err: unknown) => err instanceof HelmxError && err.code === 'node_pipe_protocol_error',
    )
    assert.throws(
      () => decoder.push(Buffer.from([NODE_PIPE_FRAME.STDIN_EOF, 0, 0, 0, 0])),
      (err: unknown) => err instanceof HelmxError && err.code === 'node_pipe_protocol_error',
    )
  })

  test('decodeWsRawData handles string, Buffer, Buffer[], ArrayBuffer, TypedArray and enforces maxBytes', () => {
    assert.equal(decodeWsRawData('abc', 4), 'abc')
    assert.equal(decodeWsRawData(Buffer.from('hello'), 5), 'hello')
    assert.equal(decodeWsRawData([Buffer.from('ab'), Buffer.from('cd')], 4), 'abcd')
    assert.equal(decodeWsRawData(new Uint8Array([0x78, 0x79]), 4), 'xy')
    assert.throws(
      () => decodeWsRawData('12345', 4),
      (err: unknown) => (err as { code?: string })?.code === 'invalid',
    )
  })

  test('normalizePipeProcessInput validates both Hub (no pipeId) and Node (requirePipeId) inputs', () => {
    const hubOk = normalizePipeProcessInput(
      { command: 'cat', args: ['-n'], cwd: '/workspace', detached: true },
      { label: 'openPipeProcess' },
    )
    assert.equal(hubOk.ok, true)
    if (hubOk.ok) {
      assert.equal(hubOk.value.command, 'cat')
      assert.deepEqual(hubOk.value.args, ['-n'])
      assert.equal(hubOk.value.detached, true)
      assert.equal(hubOk.value.detachable, false)
    }

    const nodeMissingId = normalizePipeProcessInput(
      { command: 'cat', cwd: '/workspace' },
      { label: 'nodePipeOpen', requirePipeId: true },
    )
    assert.equal(nodeMissingId.ok, false)

    const unknownField = normalizePipeProcessInput(
      { command: 'cat', cwd: '/workspace', extra: 1 },
      { label: 'openPipeProcess' },
    )
    assert.equal(unknownField.ok, false)
    if (!unknownField.ok) assert.match(unknownField.message, /unknown field/)
  })

  test('validateScanTreeOptions and createKeyedMutex behave consistently', async () => {
    const ok = validateScanTreeOptions('/repo', { ignoreDirs: ['dist'], extensions: ['.ts'], maxEntries: 100 })
    assert.equal(ok.ok, true)
    const bad = validateScanTreeOptions('/repo\u0000', {})
    assert.equal(bad.ok, false)

    const mutex = createKeyedMutex<number>()
    const order: string[] = []
    await Promise.all([
      mutex.run(1, async () => {
        order.push('a-start')
        await new Promise((r) => setTimeout(r, 10))
        order.push('a-end')
      }),
      mutex.run(1, async () => {
        order.push('b-start')
        order.push('b-end')
      }),
    ])
    assert.deepEqual(order, ['a-start', 'a-end', 'b-start', 'b-end'])
  })
})
```

Create `packages/env-io/test/path-containment.test.ts`:
```ts
import assert from 'node:assert/strict'
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, test } from 'vitest'
import { cleanupDir, makeTempDir } from '@helmx/test-kit/node'
import {
  isLexicallyOutsideDir,
  isOutsideBase,
  nativeRealpathSync,
  resolveNearestRealpathSync,
} from '../src/index.js'

describe('env-io realpath containment primitives', () => {
  test('isOutsideBase and isLexicallyOutsideDir enforce strict component boundaries', () => {
    assert.equal(isOutsideBase('/a/b', '/a/b'), false)
    assert.equal(isOutsideBase('/a/b', '/a/b/c'), false)
    assert.equal(isOutsideBase('/a/b', '/a/bc'), true)
    assert.equal(isOutsideBase('/a/b', '/a'), true)

    assert.equal(isLexicallyOutsideDir('/var/app', '/private/var/app', './sub/file.ts', '/var/app/sub/file.ts'), false)
    assert.equal(isLexicallyOutsideDir('/var/app', '/private/var/app', '../evil.ts', '/var/evil.ts'), true)
    assert.equal(isLexicallyOutsideDir('/var/app', '/private/var/app', '/private/var/app/x.ts', '/private/var/app/x.ts'), false)
  })

  test('resolveNearestRealpathSync resolves missing descendants and detects dangling symlinks & loops', async (t) => {
    const dir = await makeTempDir('helmx-containment-')
    t.onTestFinished(() => cleanupDir(dir))

    const realDir = nativeRealpathSync(dir)
    const nested = join(dir, 'a', 'b', 'c.txt')
    const resolved = resolveNearestRealpathSync(nested)
    assert.equal(resolved.kind, 'ok')
    if (resolved.kind === 'ok') {
      assert.equal(resolved.real, join(realDir, 'a', 'b', 'c.txt'))
      assert.equal(resolved.existingAncestor, realDir)
      assert.deepEqual(resolved.trailing, ['a', 'b', 'c.txt'])
    }

    mkdirSync(join(dir, 'sub'))
    writeFileSync(join(dir, 'sub', 'ok.txt'), 'hi')
    const okFile = resolveNearestRealpathSync(join(dir, 'sub', 'ok.txt'))
    assert.equal(okFile.kind, 'ok')
    if (okFile.kind === 'ok') assert.equal(okFile.trailing.length, 0)

    if (process.platform !== 'win32') {
      const dangling = join(dir, 'dangling-link')
      symlinkSync(join(dir, 'does-not-exist'), dangling)
      assert.deepEqual(resolveNearestRealpathSync(dangling), { kind: 'dangling-symlink' })

      const loopA = join(dir, 'loop-a')
      const loopB = join(dir, 'loop-b')
      symlinkSync(loopB, loopA)
      symlinkSync(loopA, loopB)
      assert.deepEqual(resolveNearestRealpathSync(loopA), { kind: 'symlink-loop' })
    }
  })
})
```

- [ ] **Step 3: 运行测试确认失败**

Run:
```bash
node scripts/run-tests.mjs packages/env-io/test/pipe-framing.test.ts packages/env-io/test/path-containment.test.ts
```
Expected: FAIL（`encodePipeFrame`、`decodeWsRawData`、`normalizePipeProcessInput`、`resolveNearestRealpathSync` 等尚未导出）。

- [ ] **Step 4: 实现 `packages/env-io/src/pipe-framing.ts`**

Create `packages/env-io/src/pipe-framing.ts`:
```ts
/**
 * Shared binary framing codec for `/ws/node-pipe` (`[1B type][4B uint32BE length][payload]`),
 * bounded WebSocket `RawData` UTF-8 decoding, and strict `OpenPipeProcessInput` / `NodePipeOpenInput`
 * boundary validation — single source of truth shared by `@helmx/envfabric` and `@helmx/node`.
 */
import {
  HelmxError,
  NODE_PIPE_FRAME,
  NODE_PIPE_FRAME_HEADER_BYTES,
  NODE_PIPE_MAX_FRAME_PAYLOAD_BYTES,
  type NodePipeFrameType,
} from '@helmx/protocol';

export interface DecodedPipeFrame {
  readonly type: NodePipeFrameType;
  readonly payload: Buffer;
}

const VALID_FRAME_TYPES = new Set<number>(Object.values(NODE_PIPE_FRAME));

export function isValidPipeFrameType(value: number): value is NodePipeFrameType {
  return VALID_FRAME_TYPES.has(value);
}

function protocolError(message: string, details?: Record<string, unknown>): HelmxError {
  return new HelmxError('node_pipe_protocol_error', message, 502, details);
}

/** Encode a single 5-byte-header pipe frame. Rejects invalid types, oversize payloads, or non-empty `stdin_eof`. */
export function encodePipeFrame(
  type: NodePipeFrameType,
  payload?: Uint8Array,
  maxPayloadBytes = NODE_PIPE_MAX_FRAME_PAYLOAD_BYTES,
): Buffer {
  if (!isValidPipeFrameType(type)) {
    const raw = type as number;
    throw protocolError(`unknown pipe frame type 0x${raw.toString(16)}`, { type: raw });
  }
  const len = payload === undefined ? 0 : payload.byteLength;
  if (len > maxPayloadBytes) {
    throw protocolError(`pipe frame payload exceeds ${maxPayloadBytes}-byte limit (got ${len})`, {
      type,
      length: len,
      maxPayloadBytes,
    });
  }
  if (type === NODE_PIPE_FRAME.STDIN_EOF && len !== 0) {
    throw protocolError(`stdin_eof frame must have zero payload length (got ${len})`, { type, length: len });
  }
  const frame = Buffer.allocUnsafe(NODE_PIPE_FRAME_HEADER_BYTES + len);
  frame[0] = type;
  frame.writeUInt32BE(len, 1);
  if (len > 0 && payload !== undefined) {
    Buffer.from(payload.buffer, payload.byteOffset, payload.byteLength).copy(frame, NODE_PIPE_FRAME_HEADER_BYTES);
  }
  return frame;
}

/** Split an arbitrary byte buffer into one or more valid data frames, each bounded by `maxPayloadBytes`. */
export function encodePipeFramesChunked(
  type:
    | typeof NODE_PIPE_FRAME.STDIN
    | typeof NODE_PIPE_FRAME.STDOUT
    | typeof NODE_PIPE_FRAME.STDERR,
  data: Uint8Array,
  maxPayloadBytes = NODE_PIPE_MAX_FRAME_PAYLOAD_BYTES,
): Buffer[] {
  if (data.byteLength === 0) return [];
  if (data.byteLength <= maxPayloadBytes) {
    return [encodePipeFrame(type, data, maxPayloadBytes)];
  }
  const frames: Buffer[] = [];
  for (let offset = 0; offset < data.byteLength; offset += maxPayloadBytes) {
    const end = Math.min(offset + maxPayloadBytes, data.byteLength);
    frames.push(encodePipeFrame(type, data.subarray(offset, end), maxPayloadBytes));
  }
  return frames;
}

/**
 * Stateful streaming decoder for 5-byte pipe frames.
 * Handles arbitrary chunk splits (down to 1 byte) and coalesced frames without O(N^2) concatenation.
 * Once a protocol error is encountered, enters a terminal failed state.
 */
export class PipeFrameDecoder {
  readonly #maxPayloadBytes: number;
  readonly #headerBuf = Buffer.alloc(NODE_PIPE_FRAME_HEADER_BYTES);
  #headerFilled = 0;
  #state: 'header' | 'payload' | 'failed' = 'header';
  #frameType: NodePipeFrameType = NODE_PIPE_FRAME.STDIN;
  #payloadBuf: Buffer | undefined;
  #payloadLength = 0;
  #payloadFilled = 0;

  constructor(maxPayloadBytes = NODE_PIPE_MAX_FRAME_PAYLOAD_BYTES) {
    this.#maxPayloadBytes = maxPayloadBytes;
  }

  hasIncompleteFrame(): boolean {
    return this.#headerFilled > 0 || this.#state === 'payload';
  }

  push(chunk: Uint8Array): DecodedPipeFrame[] {
    if (this.#state === 'failed') {
      throw protocolError('pipe frame decoder already failed on previous protocol violation');
    }
    const input = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    const frames: DecodedPipeFrame[] = [];
    let offset = 0;

    while (offset < input.length) {
      if (this.#state === 'header') {
        const needed = NODE_PIPE_FRAME_HEADER_BYTES - this.#headerFilled;
        const take = Math.min(needed, input.length - offset);
        input.copy(this.#headerBuf, this.#headerFilled, offset, offset + take);
        this.#headerFilled += take;
        offset += take;
        if (this.#headerFilled < NODE_PIPE_FRAME_HEADER_BYTES) break;

        const rawType = this.#headerBuf[0]!;
        const length = this.#headerBuf.readUInt32BE(1);
        if (!isValidPipeFrameType(rawType)) {
          this.#state = 'failed';
          throw protocolError(`unknown pipe frame type 0x${rawType.toString(16)}`, { type: rawType });
        }
        if (length > this.#maxPayloadBytes) {
          this.#state = 'failed';
          throw protocolError(`pipe frame payload exceeds ${this.#maxPayloadBytes}-byte limit (got ${length})`, {
            type: rawType,
            length,
            maxPayloadBytes: this.#maxPayloadBytes,
          });
        }
        if (rawType === NODE_PIPE_FRAME.STDIN_EOF && length !== 0) {
          this.#state = 'failed';
          throw protocolError(`stdin_eof frame must have zero payload length (got ${length})`, {
            type: rawType,
            length,
          });
        }
        if (length === 0) {
          frames.push({ type: rawType, payload: Buffer.alloc(0) });
          this.#headerFilled = 0;
          continue;
        }
        this.#frameType = rawType;
        this.#payloadLength = length;
        this.#payloadBuf = Buffer.allocUnsafe(length);
        this.#payloadFilled = 0;
        this.#state = 'payload';
      } else {
        const needed = this.#payloadLength - this.#payloadFilled;
        const take = Math.min(needed, input.length - offset);
        input.copy(this.#payloadBuf!, this.#payloadFilled, offset, offset + take);
        this.#payloadFilled += take;
        offset += take;
        if (this.#payloadFilled === this.#payloadLength) {
          frames.push({ type: this.#frameType, payload: this.#payloadBuf! });
          this.#payloadBuf = undefined;
          this.#payloadLength = 0;
          this.#payloadFilled = 0;
          this.#headerFilled = 0;
          this.#state = 'header';
        }
      }
    }
    return frames;
  }
}

/** Decode `ws` RawData (`string | Buffer | Buffer[] | ArrayBuffer | ArrayBufferView`) safely to UTF-8 with an optional byte cap. */
export function decodeWsRawData(raw: unknown, maxBytes?: number): string {
  const failLimit = (): never => {
    throw Object.assign(new Error(`frame exceeds ${maxBytes} byte limit`), { code: 'invalid' });
  };
  if (typeof raw === 'string') {
    if (maxBytes !== undefined && Buffer.byteLength(raw, 'utf8') > maxBytes) failLimit();
    return raw;
  }
  if (Buffer.isBuffer(raw)) {
    if (maxBytes !== undefined && raw.byteLength > maxBytes) failLimit();
    return raw.toString('utf8');
  }
  if (Array.isArray(raw)) {
    const buffers: Buffer[] = [];
    let totalBytes = 0;
    for (const part of raw) {
      let buf: Buffer;
      if (Buffer.isBuffer(part)) buf = part;
      else if (part instanceof ArrayBuffer) buf = Buffer.from(part);
      else if (ArrayBuffer.isView(part)) buf = Buffer.from(part.buffer, part.byteOffset, part.byteLength);
      else throw Object.assign(new Error('unsupported WebSocket frame fragment'), { code: 'invalid' });
      totalBytes += buf.byteLength;
      if (maxBytes !== undefined && totalBytes > maxBytes) failLimit();
      buffers.push(buf);
    }
    return Buffer.concat(buffers, totalBytes).toString('utf8');
  }
  if (raw instanceof ArrayBuffer) {
    if (maxBytes !== undefined && raw.byteLength > maxBytes) failLimit();
    return Buffer.from(raw).toString('utf8');
  }
  if (ArrayBuffer.isView(raw)) {
    if (maxBytes !== undefined && raw.byteLength > maxBytes) failLimit();
    return Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength).toString('utf8');
  }
  throw Object.assign(new Error('unsupported WebSocket frame payload'), { code: 'invalid' });
}

const DEFAULT_PIPE_TIMEOUT_MS = 15_000;
const MAX_STRING_ARG_CHARS = 4096;
const BASE_PIPE_KEYS = ['command', 'args', 'cwd', 'env', 'detached', 'detachable', 'timeoutMs'] as const;

export interface NormalizedPipeProcessInput {
  readonly pipeId?: string;
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>> | undefined;
  readonly detached: boolean;
  readonly detachable: boolean;
  readonly timeoutMs: number;
}

export function normalizePipeProcessInput(
  raw: unknown,
  options: { label?: string; requirePipeId?: boolean; defaultTimeoutMs?: number } = {},
): { ok: true; value: NormalizedPipeProcessInput } | { ok: false; message: string; details?: Record<string, unknown> } {
  const label = options.label ?? 'openPipeProcess';
  const requirePipeId = options.requirePipeId === true;
  const defaultTimeoutMs = options.defaultTimeoutMs ?? DEFAULT_PIPE_TIMEOUT_MS;

  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, message: `${label} input must be a plain object` };
  }
  const record = raw as Record<string, unknown>;
  const allowedKeys = new Set<string>(requirePipeId ? ['pipeId', ...BASE_PIPE_KEYS] : BASE_PIPE_KEYS);
  const unknownFields = Object.keys(record).filter((k) => !allowedKeys.has(k));
  if (unknownFields.length > 0) {
    return {
      ok: false,
      message: `${label} rejects unknown field(s): ${unknownFields.join(', ')}`,
      details: { key: unknownFields[0] },
    };
  }
  let pipeId: string | undefined;
  if (requirePipeId) {
    const rawPipeId = record['pipeId'];
    if (typeof rawPipeId !== 'string' || rawPipeId.length === 0 || rawPipeId.length > 128) {
      return { ok: false, message: `${label} pipeId must be a string of 1..128 characters` };
    }
    pipeId = rawPipeId;
  }
  const command = record['command'];
  if (typeof command !== 'string' || command.length === 0 || command.length > MAX_STRING_ARG_CHARS || command.includes('\u0000')) {
    return { ok: false, message: `${label} command must be a non-empty string without NUL bytes (<= ${MAX_STRING_ARG_CHARS} chars)` };
  }
  const rawArgs = record['args'];
  const args: string[] = [];
  if (rawArgs !== undefined) {
    if (!Array.isArray(rawArgs)) return { ok: false, message: `${label} args must be an array of strings` };
    for (let i = 0; i < rawArgs.length; i += 1) {
      const item = rawArgs[i];
      if (typeof item !== 'string' || item.includes('\u0000')) {
        return { ok: false, message: `${label} args[${i}] must be a string without NUL bytes`, details: { index: i } };
      }
      args.push(item);
    }
  }
  const cwd = record['cwd'];
  if (typeof cwd !== 'string' || cwd.length === 0 || cwd.length > MAX_STRING_ARG_CHARS || cwd.includes('\u0000')) {
    return { ok: false, message: `${label} cwd must be a non-empty string without NUL bytes (<= ${MAX_STRING_ARG_CHARS} chars)` };
  }
  const rawEnv = record['env'];
  let env: Record<string, string> | undefined;
  if (rawEnv !== undefined) {
    if (rawEnv === null || typeof rawEnv !== 'object' || Array.isArray(rawEnv)) {
      return { ok: false, message: `${label} env must be a string map` };
    }
    env = {};
    for (const [k, v] of Object.entries(rawEnv as Record<string, unknown>)) {
      if (k.length === 0 || k.includes('=') || k.includes('\u0000')) {
        return { ok: false, message: `${label} env has invalid key ${JSON.stringify(k)}` };
      }
      if (typeof v !== 'string' || v.includes('\u0000')) {
        return { ok: false, message: `${label} env[${JSON.stringify(k)}] must be a string without NUL bytes` };
      }
      env[k] = v;
    }
  }
  const detached = record['detached'];
  if (detached !== undefined && typeof detached !== 'boolean') {
    return { ok: false, message: `${label} detached must be a boolean` };
  }
  const detachable = record['detachable'];
  if (detachable !== undefined && typeof detachable !== 'boolean') {
    return { ok: false, message: `${label} detachable must be a boolean` };
  }
  const rawTimeout = record['timeoutMs'];
  if (rawTimeout !== undefined && (typeof rawTimeout !== 'number' || !Number.isFinite(rawTimeout) || rawTimeout <= 0)) {
    return { ok: false, message: `${label} timeoutMs must be a positive finite number` };
  }
  return {
    ok: true,
    value: {
      ...(pipeId !== undefined ? { pipeId } : {}),
      command,
      args,
      cwd,
      env,
      detached: detached === true,
      detachable: detachable === true,
      timeoutMs: rawTimeout !== undefined ? Math.floor(rawTimeout) : defaultTimeoutMs,
    },
  };
}
```

- [ ] **Step 5: 扩展 `path-containment.ts`、`tree-scan.ts`、`keyed-mutex.ts` 与 `index.ts`**

1. 在 `packages/env-io/src/path-containment.ts` 顶部 `import path from 'node:path';` 旁补充 `import { lstatSync, realpathSync } from 'node:fs';`，并在文件末尾追加（保留原有 `isPathInside` / `resolveRelativeInside` / `resolveInsideRelease` 零改动）：
```ts
export const nativeRealpathSync: (target: string) => string = realpathSync.native ?? realpathSync;

export function normalizeContainmentPath(targetPath: string): string {
  return process.platform === 'win32' ? targetPath.toLowerCase() : targetPath;
}

export function isOutsideBase(base: string, target: string, options?: { caseAware?: boolean }): boolean {
  const b = options?.caseAware === false ? base : normalizeContainmentPath(base);
  const t = options?.caseAware === false ? target : normalizeContainmentPath(target);
  const rel = path.relative(b, t);
  return rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel);
}

/**
 * Checks lexical containment against `dirAbs` (and `dirReal` when `rawPath` is absolute) so
 * Windows 8.3 short paths (`RUNNER~1`) or symlinked parent dirs (`/var` -> `/private/var`) do not fail spuriously.
 */
export function isLexicallyOutsideDir(
  dirAbs: string,
  dirReal: string | undefined,
  rawPath: string,
  resolvedPath: string,
  options?: { caseAware?: boolean },
): boolean {
  if (!path.isAbsolute(rawPath)) {
    return isOutsideBase(dirAbs, resolvedPath, options);
  }
  return (
    isOutsideBase(dirAbs, resolvedPath, options) &&
    (dirReal === undefined || isOutsideBase(dirReal, resolvedPath, options))
  );
}

export type NearestRealpathResult =
  | { kind: 'ok'; real: string; existingAncestor: string; trailing: readonly string[] }
  | { kind: 'dangling-symlink' }
  | { kind: 'symlink-loop' };

/**
 * Resolve `target` to its canonical real path; when `target` does not yet exist, walk up to the
 * nearest existing ancestor and append missing trailing segments. Detects dangling symlinks and
 * `ELOOP` cycles explicitly rather than silently collapsing to the parent directory.
 */
export function resolveNearestRealpathSync(target: string): NearestRealpathResult {
  let cur = path.resolve(target);
  const trailing: string[] = [];
  let hops = 0;
  for (;;) {
    try {
      const existingAncestor = nativeRealpathSync(cur);
      return {
        kind: 'ok',
        real: trailing.length > 0 ? path.join(existingAncestor, ...trailing) : existingAncestor,
        existingAncestor,
        trailing,
      };
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ELOOP') return { kind: 'symlink-loop' };
      if (code !== 'ENOENT' && code !== 'ENOTDIR') throw err;
      try {
        if (lstatSync(cur).isSymbolicLink()) return { kind: 'dangling-symlink' };
      } catch (lstatErr) {
        if ((lstatErr as NodeJS.ErrnoException).code === 'ELOOP') return { kind: 'symlink-loop' };
      }
      const parent = path.dirname(cur);
      if (parent === cur) throw err;
      trailing.unshift(path.basename(cur));
      cur = parent;
      if (++hops > 4096) throw err;
    }
  }
}
```
2. 在 `packages/env-io/src/tree-scan.ts` 末尾追加 `ValidatedScanTreeOptions` 与 `validateScanTreeOptions`：
```ts
export interface ValidatedScanTreeOptions {
  readonly rootPath: string;
  readonly ignoreDirs?: string[];
  readonly ignoreHidden: boolean;
  readonly extensions?: string[];
  readonly maxEntries: number;
}

const ALLOWED_SCAN_TREE_KEYS = new Set(['path', 'ignoreDirs', 'ignoreHidden', 'extensions', 'maxEntries']);

export function validateScanTreeOptions(
  rootPath: unknown,
  opts: Record<string, unknown> | undefined,
  config: { label?: string; rootFieldName?: string; rejectUnknownKeys?: boolean } = {},
): { ok: true; value: ValidatedScanTreeOptions } | { ok: false; message: string } {
  const prefix = config.label ? `${config.label} ` : '';
  const rootField = config.rootFieldName ?? 'rootPath';
  if (config.rejectUnknownKeys && opts !== undefined) {
    const unknown = Object.keys(opts).filter((k) => !ALLOWED_SCAN_TREE_KEYS.has(k));
    if (unknown.length > 0) {
      return { ok: false, message: `${prefix}rejects unknown field(s): ${unknown.join(', ')}` };
    }
  }
  if (typeof rootPath !== 'string' || rootPath.trim() === '' || rootPath.length > 4096 || rootPath.includes('\u0000')) {
    return { ok: false, message: `${prefix}${rootField} must be a non-empty string without NUL bytes (at most 4096 chars)` };
  }
  const rawIgnoreHidden = opts?.['ignoreHidden'];
  if (rawIgnoreHidden !== undefined && typeof rawIgnoreHidden !== 'boolean') {
    return { ok: false, message: `${prefix}ignoreHidden must be a boolean` };
  }
  const ignoreHidden = rawIgnoreHidden !== false;
  let ignoreDirs: string[] | undefined;
  const rawIgnoreDirs = opts?.['ignoreDirs'];
  if (rawIgnoreDirs !== undefined) {
    if (
      !Array.isArray(rawIgnoreDirs) ||
      rawIgnoreDirs.length > 256 ||
      rawIgnoreDirs.some((d) => typeof d !== 'string' || d.length === 0 || d.length > 256)
    ) {
      return { ok: false, message: `${prefix}ignoreDirs must be an array of at most 256 non-empty strings` };
    }
    ignoreDirs = [...(rawIgnoreDirs as string[])];
  }
  let extensions: string[] | undefined;
  const rawExtensions = opts?.['extensions'];
  if (rawExtensions !== undefined) {
    if (
      !Array.isArray(rawExtensions) ||
      rawExtensions.length > 256 ||
      rawExtensions.some((e) => typeof e !== 'string' || e.length === 0 || e.length > 64)
    ) {
      return { ok: false, message: `${prefix}extensions must be an array of at most 256 non-empty strings` };
    }
    extensions = [...(rawExtensions as string[])];
  }
  const rawMax = opts?.['maxEntries'] ?? DEFAULT_TREE_SCAN_MAX_ENTRIES;
  if (typeof rawMax !== 'number' || !Number.isSafeInteger(rawMax) || rawMax < 1 || rawMax > MAX_TREE_SCAN_ENTRIES) {
    return { ok: false, message: `${prefix}maxEntries must be a safe integer between 1 and ${MAX_TREE_SCAN_ENTRIES}` };
  }
  return {
    ok: true,
    value: {
      rootPath,
      ...(ignoreDirs === undefined ? {} : { ignoreDirs }),
      ignoreHidden,
      ...(extensions === undefined ? {} : { extensions }),
      maxEntries: rawMax,
    },
  };
}
```
3. 在 `packages/env-io/src/keyed-mutex.ts` 末尾追加轻量非中止 keyed mutex 工厂（覆盖 `packages/kernel/src/shared/keyed-mutex.ts` 全部语义）：
```ts
/** Lightweight non-abortable per-key FIFO serializer (`createKeyedMutex<number | string>()`). */
export function createKeyedMutex<K = string>(): { run<T>(key: K, fn: () => Promise<T>): Promise<T> } {
  const tails = new Map<K, Promise<void>>();
  return {
    async run<T>(key: K, fn: () => Promise<T>): Promise<T> {
      const prev = tails.get(key) ?? Promise.resolve();
      let release!: () => void;
      const next = new Promise<void>((resolve) => {
        release = resolve;
      });
      const tail = prev.then(() => next);
      tails.set(key, tail);
      await prev;
      try {
        return await fn();
      } finally {
        release();
        if (tails.get(key) === tail) tails.delete(key);
      }
    },
  };
}
```
4. 在 `packages/env-io/src/index.ts` 中新增导出（已核验 `update/index.ts` 未重导 `path-containment.ts`，无 TS2308 冲突）：
```ts
export * from './path-containment.js'
export * from './pipe-framing.js'
```

- [ ] **Step 6: 构建 `@helmx/env-io` 并运行单测与包边界测试**

Run:
```bash
pnpm --filter @helmx/env-io run build && node scripts/run-tests.mjs \
  packages/env-io/test/pipe-framing.test.ts \
  packages/env-io/test/path-containment.test.ts \
  packages/env-io/test/cross-node-primitives.test.ts \
  packages/kernel/test/package-boundaries.test.ts
```
Expected: 4 个测试文件全部 PASS，退出码 `0`。

- [ ] **Step 7: 提交 Task 1**

```bash
git add packages/env-io/src/pipe-framing.ts packages/env-io/src/path-containment.ts \
  packages/env-io/src/tree-scan.ts packages/env-io/src/keyed-mutex.ts \
  packages/env-io/src/index.ts packages/env-io/test/pipe-framing.test.ts \
  packages/env-io/test/path-containment.test.ts
git commit -m "feat(env-io): 下沉共享 pipe 帧编解码、realpath 逃逸解析、树扫描校验与 keyed-mutex 工厂"
```

---

### Task 2: `@helmx/envfabric` 去镜像与双向流/网关收薄（Wave 2 Track A1）

**Files:**
- Create: `packages/envfabric/src/ws-stream-gateway.ts`
- Create: `packages/envfabric/src/stream-table.ts`
- Modify: `packages/envfabric/src/pipe-framing.ts`
- Modify: `packages/envfabric/src/ws-pipe-gateway.ts`
- Modify: `packages/envfabric/src/ws-tunnel-gateway.ts`
- Modify: `packages/envfabric/src/pipe-table.ts`
- Modify: `packages/envfabric/src/tunnel-table.ts`
- Modify: `packages/envfabric/src/registry.ts`
- Modify: `packages/envfabric/src/local-pipe.ts`
- Modify: `packages/envfabric/src/remote-pipe.ts`
- Modify: `packages/envfabric/src/scan-tree.ts`
- Modify: `packages/envfabric/test/pipe-framing.test.ts`

**Interfaces:**
- Consumes: `encodePipeFrame`, `encodePipeFramesChunked`, `PipeFrameDecoder`, `isValidPipeFrameType`, `DecodedPipeFrame`, `decodeWsRawData`, `normalizePipeProcessInput`, `validateScanTreeOptions` from `@helmx/env-io` (Task 1); `s`, `compileValidator` from `@helmx/protocol`
- Produces: 100% 保持 `@helmx/envfabric` 全部公开导出不变（`encodePipeFrame`, `encodePipeFramesChunked`, `PipeFrameDecoder`, `isValidPipeFrameType`, `attachNodePipeGateway`, `normalizePipeHelloFrame`, `attachNodeTunnelGateway`, `normalizeTunnelHelloFrame`, `PipeTable`, `pipeRpcFailureOf`, `TunnelTable`, `tunnelRpcFailureOf`, `NodeRegistry`, `normalizeOpenPipeProcessInput`, `openLocalPipeProcess`, `createRemotePipeHandle`, `scanNodeTree`）。

- [ ] **Step 1: 将 `packages/envfabric/src/pipe-framing.ts` 收口为 `@helmx/env-io` 透传导出**

Replace `packages/envfabric/src/pipe-framing.ts` with:
```ts
/**
 * Binary framing codec for `/ws/node-pipe` (re-exported from `@helmx/env-io`, single source of truth
 * shared with `@helmx/node`).
 */
export {
  PipeFrameDecoder,
  encodePipeFrame,
  encodePipeFramesChunked,
  isValidPipeFrameType,
  type DecodedPipeFrame,
} from '@helmx/env-io'
```

- [ ] **Step 2: 抽取共享 WS 首帧鉴权流网关 `packages/envfabric/src/ws-stream-gateway.ts` 并收薄 `ws-pipe-gateway.ts` / `ws-tunnel-gateway.ts`**

Create `packages/envfabric/src/ws-stream-gateway.ts`:
```ts
/**
 * Shared reverse-WS first-frame JSON-auth -> raw Duplex stream gateway used by both
 * `/ws/node-pipe` and `/ws/node-tunnel`.
 */
import type { Server as HttpServer } from 'node:http'
import type { Duplex } from 'node:stream'
import { WebSocketServer, createWebSocketStream, type WebSocket } from 'ws'
import { decodeWsRawData } from '@helmx/env-io'
import { HelmxError } from '@helmx/protocol'
import { attachWsUpgradeRoute } from './ws-upgrade-route.js'

export interface NodeStreamGatewayHandle {
  close(): Promise<void>
}

export interface NodeStreamGatewayConfig<THello extends { nodeId: string; token: string }> {
  readonly label: 'pipe' | 'tunnel'
  readonly path: string
  readonly helloMaxBytes: number
  readonly helloTimeoutMs: number
  readonly streamHighWaterMark?: number
  readonly log: (message: string) => void
  readonly idField: keyof THello & string
  readonly isHello: (data: unknown) => data is THello
  readonly accept: (nodeId: string, token: string, streamId: string) => Promise<boolean>
  readonly grant: (streamId: string, duplex: Duplex) => void
  readonly reject: (streamId: string, error: HelmxError) => void
  readonly closedErrorCode: string
  readonly rejectSendOkFailure?: boolean
  readonly authFailureMessage: string
}

export function normalizeHelloFrame(
  raw: unknown,
  label: 'pipe' | 'tunnel',
  maxBytes: number,
): { ok: true; text: string } | { ok: false; message: string } {
  try {
    return { ok: true, text: decodeWsRawData(raw, maxBytes) }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    if (msg.includes('exceeds')) {
      return { ok: false, message: `${label} first frame exceeds ${maxBytes}-byte limit` }
    }
    return { ok: false, message: `${label} first frame has unsupported payload shape` }
  }
}

export function attachNodeStreamGateway<THello extends { nodeId: string; token: string }>(
  server: HttpServer,
  config: NodeStreamGatewayConfig<THello>,
): NodeStreamGatewayHandle {
  const { label, path, helloMaxBytes, helloTimeoutMs, streamHighWaterMark, log } = config
  const wss = new WebSocketServer({ noServer: true, maxPayload: 1024 * 1024 })
  let closing: Promise<void> | undefined
  const detachUpgradeRoute = attachWsUpgradeRoute(server, {
    wss,
    path,
    isClosing: () => closing !== undefined,
    onConnection: (ws) => handleConnection(ws),
  })

  function fail(ws: WebSocket, code: string, message: string): void {
    try {
      ws.send(JSON.stringify({ type: 'error', code, message }))
    } catch {
      // Send failure cleaned up on close.
    }
    ws.close(4004, `${label} rejected`)
  }

  function handleConnection(ws: WebSocket): void {
    const helloTimer = setTimeout(() => ws.close(4001, `${label} hello timeout`), helloTimeoutMs)
    helloTimer.unref()
    const onFirstFrame = (raw: unknown): void => {
      clearTimeout(helloTimer)
      ws.removeListener('message', onFirstFrame)
      const normalized = normalizeHelloFrame(raw, label, helloMaxBytes)
      if (!normalized.ok) {
        fail(ws, 'invalid', normalized.message)
        return
      }
      let data: unknown
      try {
        data = JSON.parse(normalized.text)
      } catch {
        fail(ws, 'invalid', `${label} first frame is not valid JSON`)
        return
      }
      if (!config.isHello(data)) {
        fail(ws, 'invalid', `${label} first frame is not a valid hello`)
        return
      }
      const streamId = String(data[config.idField])
      const { nodeId, token } = data
      void config
        .accept(nodeId, token, streamId)
        .then((accepted) => {
          if (!accepted) {
            fail(ws, 'permission_denied', config.authFailureMessage)
            return
          }
          if (ws.readyState !== ws.OPEN) {
            config.reject(
              streamId,
              new HelmxError(
                config.closedErrorCode,
                `node ${nodeId} ${label} ${streamId} socket closed while authentication was in flight`,
                502,
                { nodeId, [config.idField]: streamId },
              ),
            )
            ws.terminate()
            return
          }
          try {
            ws.send(JSON.stringify({ type: 'ok' }))
          } catch {
            if (config.rejectSendOkFailure) {
              config.reject(
                streamId,
                new HelmxError(
                  config.closedErrorCode,
                  `node ${nodeId} ${label} ${streamId} failed to send ok control frame`,
                  502,
                  { nodeId, [config.idField]: streamId },
                ),
              )
            }
            ws.terminate()
            return
          }
          const stream =
            streamHighWaterMark !== undefined
              ? createWebSocketStream(ws, { highWaterMark: streamHighWaterMark })
              : createWebSocketStream(ws)
          config.grant(streamId, stream)
        })
        .catch((error: unknown) => {
          log(`${label} handoff failed: ${error instanceof Error ? error.message : String(error)}`)
          fail(ws, 'unknown', `${label} handoff failed`)
        })
    }
    ws.on('message', onFirstFrame)
    ws.once('close', () => {
      clearTimeout(helloTimer)
      ws.removeListener('message', onFirstFrame)
    })
    ws.once('error', (error) => {
      log(`${label} connection error: ${error instanceof Error ? error.message : String(error)}`)
      clearTimeout(helloTimer)
      ws.removeListener('message', onFirstFrame)
      ws.terminate()
    })
  }

  return {
    close() {
      if (!closing) {
        closing = (async () => {
          detachUpgradeRoute()
          for (const socket of wss.clients) socket.terminate()
          await new Promise<void>((resolve) => wss.close(() => resolve()))
        })()
      }
      return closing
    },
  }
}
```
随后重写 `ws-pipe-gateway.ts` 与 `ws-tunnel-gateway.ts` 委托给 `attachNodeStreamGateway` 与 `normalizeHelloFrame`（完整保留 `NodePipeGatewayOptions` / `NodeTunnelGatewayOptions`、`normalizePipeHelloFrame` / `normalizeTunnelHelloFrame` 签名与错误文案）。

- [ ] **Step 3: 抽取泛型 `packages/envfabric/src/stream-table.ts` 并收薄 `pipe-table.ts`、`tunnel-table.ts` 与 `registry.ts`**

1. Create `packages/envfabric/src/stream-table.ts`（泛型管理 `#pending` / `#active` 注册、单次 `duplex.once('close')` 清理、`grant` 兜底 `duplex.destroy()`、`finalize` 批量清算与计数）：
```ts
import type { Duplex } from 'node:stream'
import type { HelmxError } from '@helmx/protocol'

export interface PendingStreamEntry {
  readonly id: string
  readonly nodeId: string
  readonly grant: (duplex: Duplex) => void
  readonly reject: (error: HelmxError) => void
}

export interface ActiveStreamEntry {
  readonly id: string
  readonly nodeId: string
  readonly duplex: Duplex
}

export interface StreamFinalizeErrors {
  readonly pending: (nodeId: string, id: string) => HelmxError
  readonly active: (nodeId: string, id: string) => HelmxError
}

export class StreamTable<
  TPending extends PendingStreamEntry,
  TActive extends ActiveStreamEntry,
> {
  readonly #pending = new Map<string, TPending>()
  readonly #active = new Map<string, TActive>()

  addPending(pending: TPending): void {
    this.#pending.set(pending.id, pending)
  }
  getPending(id: string): TPending | undefined {
    return this.#pending.get(id)
  }
  dropPending(id: string): void {
    this.#pending.delete(id)
  }
  rejectPending(id: string, error: HelmxError): void {
    this.#pending.get(id)?.reject(error)
  }
  activate(active: TActive): void {
    this.#pending.delete(active.id)
    this.#active.set(active.id, active)
    active.duplex.once('close', () => {
      if (this.#active.get(active.id)?.duplex === active.duplex) {
        this.#active.delete(active.id)
      }
    })
  }
  grant(id: string, duplex: Duplex): void {
    const pending = this.#pending.get(id)
    if (pending === undefined) {
      duplex.destroy()
      return
    }
    pending.grant(duplex)
  }
  finalize(match: (nodeId: string) => boolean, errors: StreamFinalizeErrors): void {
    for (const [id, pending] of [...this.#pending]) {
      if (!match(pending.nodeId)) continue
      this.#pending.delete(id)
      pending.reject(errors.pending(pending.nodeId, id))
    }
    for (const [id, active] of [...this.#active]) {
      if (!match(active.nodeId)) continue
      this.#active.delete(id)
      active.duplex.destroy(errors.active(active.nodeId, id))
    }
  }
  some(predicate: (entry: TPending | TActive) => boolean): boolean {
    for (const entry of this.#pending.values()) if (predicate(entry)) return true
    for (const entry of this.#active.values()) if (predicate(entry)) return true
    return false
  }
  countMatching(predicate: (entry: TPending | TActive) => boolean): number {
    let n = 0
    for (const entry of this.#pending.values()) if (predicate(entry)) n += 1
    for (const entry of this.#active.values()) if (predicate(entry)) n += 1
    return n
  }
  size(): { pending: number; active: number } {
    return { pending: this.#pending.size, active: this.#active.size }
  }
}
```
2. 重构 `packages/envfabric/src/pipe-table.ts` 与 `packages/envfabric/src/tunnel-table.ts` 委托给 `StreamTable`（保持 `PipeTable` / `TunnelTable` 全部公开方法与 `pipeRpcFailureOf` / `tunnelRpcFailureOf` 100% 不变）。
3. 重构 `packages/envfabric/src/registry.ts`：
   - 抽取私有 `#openRemoteStream<TResult>(params)` 统一 `openTunnel`（原 158L）与 `openPipeProcess`（原 199L）完全同构的 `pendingPromise` + `timeout` + `AbortSignal` + 后台 RPC 响应/错误归一化 + `abortNode` 清理状态机；
   - 抽取私有 `#finalizeNodeStreams(match, reason)` 统一 `#evict`（lines 1133–1160）与 `close()`（lines 1241–1268）中重复的 tunnel/pipe 批量清算错误构造。

- [ ] **Step 4: 收薄 `local-pipe.ts`、`remote-pipe.ts` 与 `scan-tree.ts`**

1. `packages/envfabric/src/local-pipe.ts`：
   - `normalizeOpenPipeProcessInput` 改为委托 `@helmx/env-io` 的 `normalizePipeProcessInput(input, { label: 'openPipeProcess' })`，失败时抛 `new HelmxError('validation_error', res.message, 400, res.details)`；
   - 合并 `onAbort` 与 `timer` 中重复的 `kill('SIGTERM') + destroy(stdin/stdout/stderr)` 为 `teardownUnspawnedChild()`。
2. `packages/envfabric/src/remote-pipe.ts`：
   - 抽取 `toBuffer(raw: Buffer | Uint8Array | string, encoding?: BufferEncoding): Buffer` 消除 `stdin.write` 与 `onDuplexData` 重复转换；
   - 抽取 `writeOutputStream(stream, payload, setBackpressured)` 消除 `STDOUT` / `STDERR` 分支中完全相同的背压 pause/drain/resume 样板。
3. `packages/envfabric/src/scan-tree.ts`：
   - `validateScanTreeInputs` 改为委托 `@helmx/env-io` 的 `validateScanTreeOptions(rootPath, opts as Record<string, unknown> | undefined, { rootFieldName: 'rootPath' })`，失败时抛 `new HelmxError('validation_error', res.message, 400, { nodeId })`；
   - 用 `@helmx/protocol` 的 `s.object` + `compileValidator` 替换 `validateRpcScanTreeResult`（外层对象与 entry 均须显式设 `{ additionalProperties: true }` 以容忍跨版本 daemon 附加字段，`relPath` 用 `pattern: '^[^\\x00]+$'`，反斜杠归一化为 `/`，保留 `Number.isFinite` 有限数校验，且校验失败必须抛 **`new HelmxError('node_scan_tree_failed', ..., 502, { nodeId })`** 而非 `400 validation_error`）：
     ```ts
     import { compileValidator, formatValidationIssues, s } from '@helmx/protocol'

     const RPC_SCAN_TREE_ENTRY_SCHEMA = s.object(
       {
         relPath: s.string({ minLength: 1, pattern: '^[^\\x00]+$' }),
         size: s.number({ minimum: 0 }),
         mtimeMs: s.number(),
       },
       { additionalProperties: true },
     )
     const RPC_SCAN_TREE_RESULT_VALIDATOR = compileValidator(
       s.object(
         {
           entries: s.array(RPC_SCAN_TREE_ENTRY_SCHEMA),
           truncated: s.boolean(),
         },
         { additionalProperties: true },
       ),
     )

     function validateRpcScanTreeResult(nodeId: string, value: unknown): EnvScanTreeResult {
       const fail = (reason: string): HelmxError =>
         new HelmxError('node_scan_tree_failed', `node ${nodeId} returned an invalid scanTree snapshot (${reason})`, 502, {
           nodeId,
         })
       if (!RPC_SCAN_TREE_RESULT_VALIDATOR.check(value)) {
         throw fail(formatValidationIssues(RPC_SCAN_TREE_RESULT_VALIDATOR.errors(value)) || 'invalid schema')
       }
       const entries: EnvScanTreeEntry[] = []
       for (const e of value.entries) {
         if (!Number.isFinite(e.size)) throw fail('entry.size must be a non-negative finite number')
         if (!Number.isFinite(e.mtimeMs)) throw fail('entry.mtimeMs must be a finite number')
         entries.push({
           relPath: e.relPath.replace(/\\/g, '/'),
           size: e.size,
           mtimeMs: e.mtimeMs,
         })
       }
       return { entries, truncated: value.truncated }
     }
     ```
4. `packages/envfabric/test/pipe-framing.test.ts`：保留 `envfabric` 公开重导契约回归断言，移除与 `env-io/test/pipe-framing.test.ts` 完全逐行重复的底层字节拆包冗余片段（保留核心 encode/decode/overflow/invalid-type 断言）。

- [ ] **Step 5: 构建 `@helmx/envfabric` 并运行全包测试与边界校验**

Run:
```bash
pnpm --filter @helmx/envfabric run build && node scripts/run-tests.mjs \
  packages/envfabric/test/pipe-framing.test.ts \
  packages/envfabric/test/node-pipe.test.ts \
  packages/envfabric/test/node-tunnel.test.ts \
  packages/envfabric/test/node-tunnel-binary.test.ts \
  packages/envfabric/test/cross-node-fs.test.ts \
  packages/envfabric/test/env-registry-races.test.ts \
  packages/envfabric/test/ws-upgrade-route.test.ts \
  packages/kernel/test/package-boundaries.test.ts
```
Expected: 8 个测试文件全部 PASS，退出码 `0`。

- [ ] **Step 6: 提交 Task 2**

```bash
git add packages/envfabric/src/ packages/envfabric/test/pipe-framing.test.ts
git commit -m "refactor(envfabric): 统一双向流网关与注册表状态机并复用 env-io 共享原语"
```

---

### Task 3: `@helmx/node` 去镜像与 WS 流握手/RPC 校验收薄（Wave 2 Track A2）

**Files:**
- Create: `packages/node/src/daemon/ws-stream-client.ts`
- Modify: `packages/node/src/daemon/pipe-client.ts`
- Modify: `packages/node/src/daemon/tunnel-client.ts`
- Modify: `packages/node/src/daemon/env-rpc-shared.ts`
- Modify: `packages/node/src/daemon/env-rpc-pipe.ts`
- Modify: `packages/node/src/daemon/env-rpc-files.ts`
- Modify: `packages/node/src/daemon/upgrade-rpc.ts`

**Interfaces:**
- Consumes: `encodePipeFrame`, `encodePipeFramesChunked`, `PipeFrameDecoder`, `DecodedPipeFrame`, `decodeWsRawData`, `normalizePipeProcessInput`, `validateScanTreeOptions` from `@helmx/env-io` (Task 1); `s`, `compileValidator` from `@helmx/protocol`
- Produces: 100% 保持 `@helmx/node` 全部既有导出名称与签名不变（`encodeNodePipeFrame`, `encodeNodePipeFramesChunked`, `NodePipeFrameDecoder`, `DecodedNodePipeFrame`, `openNodePipeStream`, `bridgeChildProcessToPipeStream`, `openNodeTunnelStream`, `decodeWsRawData`, `createPipeHandler`, `createFileRpcMethods`, `assertUpgradeCheckInput`, `assertUpgradeRpcInput`, `assertUpgradeCommit`, `createDaemonUpgradeController`）。

- [ ] **Step 1: 抽取 `packages/node/src/daemon/ws-stream-client.ts` 统一 `/ws/node-pipe` 与 `/ws/node-tunnel` 客户端握手**

Create `packages/node/src/daemon/ws-stream-client.ts`:
```ts
/**
 * Unified reverse WebSocket stream client handshake shared by `/ws/node-pipe` and `/ws/node-tunnel`:
 * dials Hub WS URL, sends first-frame JSON hello, validates `{ type: 'ok' }` with 64 KiB cap and
 * connect/first-frame timeouts, enforces active connection generation & AbortSignal, and yields a Duplex.
 */
import type { Duplex } from 'node:stream';
import { WebSocket, createWebSocketStream, type ClientOptions } from 'ws';
import { decodeWsRawData } from '@helmx/env-io';

const CONNECT_TIMEOUT_MS = 10_000;
const FIRST_FRAME_TIMEOUT_MS = 15_000;
const FIRST_FRAME_MAX_BYTES = 64 * 1024;

export interface OpenNodeWsStreamOptions {
  readonly label: 'pipe' | 'tunnel';
  readonly wsUrl: string;
  readonly helloPayload: Record<string, string>;
  readonly isGenerationActive: () => boolean;
  readonly signal?: AbortSignal;
  readonly wsOptions?: ClientOptions;
  readonly streamHighWaterMark?: number;
  readonly mapRejectionCode: (record: { type: string; code?: unknown }) => string;
}

function codedError(message: string, code: string): Error {
  return Object.assign(new Error(message), { code });
}

export function openNodeWsStream(options: OpenNodeWsStreamOptions): Promise<Duplex> {
  const { label, wsUrl, helloPayload, isGenerationActive, signal, wsOptions, streamHighWaterMark, mapRejectionCode } =
    options;
  if (!isGenerationActive()) {
    return Promise.reject(codedError(`${label} transport unavailable (connection generation retired)`, 'aborted'));
  }
  if (signal?.aborted) {
    return Promise.reject(codedError(`${label} handshake aborted`, 'aborted'));
  }

  return new Promise<Duplex>((resolve, reject) => {
    let settled = false;
    let ws: WebSocket | undefined;
    let connectTimer: NodeJS.Timeout | undefined;
    let frameTimer: NodeJS.Timeout | undefined;
    let onAbort: (() => void) | undefined;
    let onClose: (() => void) | undefined;

    const terminateQuietly = (): void => {
      try {
        ws?.terminate();
      } catch {
        // Already destroyed.
      }
    };

    const guardError = (err: Error): void => {
      if (settled) {
        terminateQuietly();
        return;
      }
      cleanup(err);
    };

    const detachHandshake = (): void => {
      if (frameTimer !== undefined) clearTimeout(frameTimer);
      if (connectTimer !== undefined) clearTimeout(connectTimer);
      if (onAbort !== undefined) signal?.removeEventListener('abort', onAbort);
      ws?.removeListener('message', onMessage);
      ws?.removeListener('error', guardError);
      if (onClose !== undefined) ws?.removeListener('close', onClose);
    };

    const cleanup = (error?: Error): void => {
      if (settled) return;
      settled = true;
      detachHandshake();
      ws?.removeAllListeners('open');
      ws?.once('error', terminateQuietly);
      if (signal?.aborted) {
        terminateQuietly();
      } else {
        try {
          ws?.close();
        } catch {
          terminateQuietly();
        }
      }
      reject(error ?? codedError(`${label} WebSocket closed before handshake completed`, 'aborted'));
    };

    onAbort = (): void => cleanup(codedError(`${label} handshake aborted`, 'aborted'));
    if (signal?.aborted) {
      onAbort();
      return;
    }
    signal?.addEventListener('abort', onAbort, { once: true });

    connectTimer = setTimeout(() => {
      cleanup(codedError(`${label} WS connect timed out after ${CONNECT_TIMEOUT_MS}ms`, 'timeout'));
    }, CONNECT_TIMEOUT_MS);
    frameTimer = setTimeout(() => {
      cleanup(codedError(`${label} control frame timed out after ${FIRST_FRAME_TIMEOUT_MS}ms`, 'timeout'));
    }, FIRST_FRAME_TIMEOUT_MS);

    try {
      ws = wsOptions !== undefined ? new WebSocket(wsUrl, wsOptions) : new WebSocket(wsUrl);
    } catch (error) {
      cleanup(error instanceof Error ? error : new Error(String(error)));
      return;
    }

    ws.on('error', guardError);
    ws.once('open', () => {
      if (connectTimer !== undefined) {
        clearTimeout(connectTimer);
        connectTimer = undefined;
      }
      if (settled) return;
      ws!.send(JSON.stringify(helloPayload));
    });

    const onMessage = (raw: unknown): void => {
      if (settled) return;
      let frame: unknown;
      try {
        frame = JSON.parse(decodeWsRawData(raw, FIRST_FRAME_MAX_BYTES));
      } catch (err) {
        const isLimit = (err as { code?: unknown } | null)?.code === 'invalid';
        cleanup(
          codedError(
            isLimit ? `${label} control frame exceeds 64KiB limit` : `${label} control frame is not valid JSON`,
            'invalid',
          ),
        );
        return;
      }
      const record = frame as { type?: unknown; code?: unknown; message?: unknown } | null;
      if (frame === null || typeof frame !== 'object' || typeof record?.type !== 'string') {
        cleanup(codedError(`${label} control frame is not a JSON object`, 'invalid'));
        return;
      }
      if (record.type === 'ok') {
        if (!isGenerationActive() || signal?.aborted) {
          cleanup(
            codedError(
              signal?.aborted
                ? `${label} handshake aborted`
                : `${label} transport unavailable (connection generation retired)`,
              'aborted',
            ),
          );
          return;
        }
        detachHandshake();
        settled = true;
        resolve(
          streamHighWaterMark !== undefined
            ? createWebSocketStream(ws!, { highWaterMark: streamHighWaterMark })
            : createWebSocketStream(ws!),
        );
        return;
      }
      detachHandshake();
      ws!.once('error', terminateQuietly);
      const detail = typeof record.message === 'string' ? record.message : JSON.stringify(frame).slice(0, 200);
      settled = true;
      try {
        ws!.close();
      } catch {
        terminateQuietly();
      }
      reject(codedError(`${label} handshake rejected: ${detail}`, mapRejectionCode({ type: record.type, code: record.code })));
    };

    onClose = (): void => cleanup();
    ws.on('message', onMessage);
    ws.once('close', onClose);
  });
}
```

- [ ] **Step 2: 收薄 `pipe-client.ts`、`tunnel-client.ts` 与 `env-rpc-shared.ts`**

1. 修改 `packages/node/src/daemon/pipe-client.ts`：
   - 删除第 33–180 行重复编解码实现，改为从 `@helmx/env-io` 导出别名：
     ```ts
     export {
       encodePipeFrame as encodeNodePipeFrame,
       encodePipeFramesChunked as encodeNodePipeFramesChunked,
       PipeFrameDecoder as NodePipeFrameDecoder,
       type DecodedPipeFrame as DecodedNodePipeFrame,
     } from '@helmx/env-io';
     ```
   - `openNodePipeStream` 改写为 18 行委托 `openNodeWsStream`（`label: 'pipe'`, `wsOptions: { maxPayload: 1024 * 1024 }`, `streamHighWaterMark: NODE_PIPE_MAX_FRAME_PAYLOAD_BYTES`, `mapRejectionCode` 保持 `timeout | permission_denied | invalid` 映射）；
   - `bridgeChildProcessToPipeStream` 保持双向 pause/resume 背压与 `stdin_eof` / `kill` / `exit` 语义 100% 不变，抽取局部 `toBuffer(chunk)` 消除两处重复转换。
2. 修改 `packages/node/src/daemon/tunnel-client.ts`：
   - `openNodeTunnelStream` 改写为委托 `openNodeWsStream`（`label: 'tunnel'`, `helloPayload: { nodeId, token, tunnelId }`, `mapRejectionCode: ({ type }) => (type === 'timeout' ? 'timeout' : 'invalid')`）。
3. 修改 `packages/node/src/daemon/env-rpc-shared.ts`：
   - 删除第 10–53 行重复 `decodeWsRawData`，改为 `export { decodeWsRawData } from '@helmx/env-io';`。

- [ ] **Step 3: 收薄 `env-rpc-pipe.ts`、`env-rpc-files.ts` 与 `upgrade-rpc.ts`**

1. 修改 `packages/node/src/daemon/env-rpc-pipe.ts`：
   - 删除第 84–186 行手工 `validatePipeOpenInput`，改为委托 `@helmx/env-io` 的 `normalizePipeProcessInput(raw, { label: 'nodePipeOpen', requirePipeId: true, defaultTimeoutMs: PIPE_OPEN_DEFAULT_MS })`，失败映射为 `invalidInput(res.message)`；
   - 抽取 `destroyChildStreams(child)` 合并 `teardownPipe` 中重复的 `try { stream.destroy() } catch {}` 块。
2. 修改 `packages/node/src/daemon/env-rpc-files.ts`：
   - 在 `envScanTree(raw)` 中，确认 `isRecord(raw) && !Array.isArray(raw)` 后，直接委托 `@helmx/env-io` 的 `validateScanTreeOptions(raw['path'], raw, { label: 'envScanTree', rootFieldName: 'path', rejectUnknownKeys: true })`，失败返回 `invalidInput(res.message)`。
3. 修改 `packages/node/src/daemon/upgrade-rpc.ts`：
   - 使用 `@helmx/protocol` 的 `s.*` + `compileValidator` 定义 `UPGRADE_CHECK_VALIDATOR`、`UPGRADE_RPC_VALIDATOR` 与 `UPGRADE_COMMIT_VALIDATOR`，替换手写 `assertKnownObjectFields` / `parseUpgradeAttemptId` 逐字段 `typeof` 样板（验证失败时仍抛出 `invalidError(...)` 确保 `code: 'invalid'` 100% 一致）。**关键契约**：`assertUpgradeCheckInput` 与 `assertUpgradeRpcInput` 在无参 `birpc` 调用传入 `undefined` 或 `null` 时必须先原样返回 `undefined`（`node-upgrade-rpc.test.ts` 回归锁定），而 `assertUpgradeCommit` 必须继续拒绝 `undefined`/`null`：
   ```ts
   import { compileValidator, s } from '@helmx/protocol';

   const ATTEMPT_ID_SCHEMA = s.string({ minLength: 1, maxLength: 128 });
   const UPGRADE_CHECK_VALIDATOR = compileValidator(
     s.object({ registryUrl: s.optional(s.string()) }),
   );
   const UPGRADE_RPC_VALIDATOR = compileValidator(
     s.object({
       targetVersion: s.optional(s.string()),
       registryUrl: s.optional(s.string()),
       force: s.optional(s.boolean()),
       attemptId: s.optional(ATTEMPT_ID_SCHEMA),
     }),
   );
   const UPGRADE_COMMIT_VALIDATOR = compileValidator(
     s.object({
       attemptId: ATTEMPT_ID_SCHEMA,
       version: s.string({ minLength: 1, maxLength: 128 }),
       previousVersion: s.string({ minLength: 1, maxLength: 128 }),
       pid: s.integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }),
     }),
   );

   function parseUpgradeOrThrow<T>(
     validator: ReturnType<typeof compileValidator<T>>,
     input: unknown,
     label: string,
   ): T {
     if (!validator.check(input)) {
       const first = validator.errors(input)[0];
       const where = first?.instancePath ? `${label}${first.instancePath}` : label;
       throw invalidError(`${where}: ${first?.message ?? 'invalid value'}`);
     }
     return input;
   }

   export function assertUpgradeCheckInput(input: unknown): UpgradeCheckRpcInput | undefined {
     if (input === undefined || input === null) return undefined;
     return parseUpgradeOrThrow(UPGRADE_CHECK_VALIDATOR, input, 'upgradeCheck');
   }

   export function assertUpgradeRpcInput(input: unknown): UpgradeRpcInput | undefined {
     if (input === undefined || input === null) return undefined;
     return parseUpgradeOrThrow(UPGRADE_RPC_VALIDATOR, input, 'upgrade');
   }

   export function assertUpgradeCommit(input: unknown): UpgradeCommit {
     return parseUpgradeOrThrow(UPGRADE_COMMIT_VALIDATOR, input, 'upgradeCommit');
   }
   ```

- [ ] **Step 4: 构建 `@helmx/node` 并运行全量 node 测试与包边界校验**

Run:
```bash
pnpm --filter @helmx/node run build && node scripts/run-tests.mjs \
  packages/node/test/node-pipe.test.ts \
  packages/node/test/node-tunnel.test.ts \
  packages/node/test/node-upgrade-rpc.test.ts \
  packages/node/test/node-rpc-review.test.ts \
  packages/node/test/node-daemon.test.ts \
  packages/node/test/node-local-env-contract.test.ts \
  packages/kernel/test/package-boundaries.test.ts
```
Expected: 7 个测试文件全部 PASS，退出码 `0`。

- [ ] **Step 5: 提交 Task 3**

```bash
git add packages/node/src/daemon/
git commit -m "refactor(node): 复用 env-io pipe 编解码与入参校验并统一 WS 双向流握手客户端"
```

---

### Task 4: `@helmx/plugin-build` 路径逃逸、Manifest 与预构建四处去重（Wave 2 Track B）

**Files:**
- Modify: `packages/plugin-build/src/client-paths.ts`
- Modify: `packages/plugin-build/src/plugin-manifest.ts`
- Modify: `packages/plugin-build/src/prebuilt-client.ts`
- Modify: `packages/plugin-build/src/external-loader.ts`
- Modify: `packages/plugin-build/src/standalone-bundle.ts`
- Modify: `packages/plugin-build/src/package-fs.ts`
- **Strictly Untouched:** `packages/plugin-build/src/plugin-ui-hygiene.ts`, `packages/plugin-build/src/plugin-css-scope.ts`

**Interfaces:**
- Consumes: `nativeRealpathSync`, `normalizeContainmentPath`, `isOutsideBase`, `isLexicallyOutsideDir`, `resolveNearestRealpathSync`, `verifyPrebuiltClientDir` from `@helmx/env-io` (Task 1 & existing)
- Produces:
  - `packages/plugin-build/src/client-paths.ts` exports `nativeRealpathSync`, `normalizeContainmentPath`, `isOutsideBase`, `isLexicallyOutsideDir`, `resolveNearestRealpathSync`, `assertContainedInPluginDir`, `assertPluginEntryRegularFile` (in addition to all existing exports)
  - `packages/plugin-build/src/plugin-manifest.ts` exports `isValidClientDependencySpec`, `normalizeClientDependencySpecs`, `normalizeManifestDependencies`, `dedupePreserveOrder` (in addition to all existing exports)
  - All public exports of `@helmx/plugin-build` (`packages/plugin-build/src/index.ts`) remain 100% signature-compatible.

- [ ] **Step 1: 在 `packages/plugin-build/src/client-paths.ts` 收拢统一插件目录逃逸与入口文件校验**

在 `packages/plugin-build/src/client-paths.ts` 中重导 `@helmx/env-io` 路径原语并新增 `assertContainedInPluginDir` 与 `assertPluginEntryRegularFile`：
```ts
import {
  isLexicallyOutsideDir,
  isOutsideBase,
  nativeRealpathSync,
  normalizeContainmentPath,
  resolveNearestRealpathSync,
} from '@helmx/env-io';

export {
  isLexicallyOutsideDir,
  isOutsideBase,
  nativeRealpathSync,
  normalizeContainmentPath,
  resolveNearestRealpathSync,
};

export interface PluginContainmentErrorOptions {
  readonly errorCode?: 'plugin_manifest_invalid' | 'invalid_plugin_definition';
  readonly dirDetailKey?: 'dirPath' | 'pluginDir';
  readonly pathDetailKey?: string;
  readonly caseAware?: boolean;
}

/** Assert `resolvedPath` stays lexically AND canonically (nearest existing ancestor realpath) inside `dirReal`. */
export function assertContainedInPluginDir(
  dirLabel: string,
  dirAbs: string,
  dirReal: string,
  rawPath: string,
  resolvedPath: string,
  fieldLabel: string,
  options: PluginContainmentErrorOptions = {},
): void {
  const code = options.errorCode ?? 'invalid_plugin_definition';
  const dirKey = options.dirDetailKey ?? 'dirPath';
  const pathKey = options.pathDetailKey ?? fieldLabel;
  const caseAware = options.caseAware ?? true;
  if (isLexicallyOutsideDir(dirAbs, dirReal, rawPath, resolvedPath, { caseAware })) {
    throw new HelmxError(
      code,
      `External plugin ${dirLabel} ${fieldLabel} escapes plugin directory: ${rawPath}`,
      400,
      { [dirKey]: dirLabel, field: fieldLabel, [pathKey]: rawPath },
    );
  }
  let resolved: ReturnType<typeof resolveNearestRealpathSync>;
  try {
    resolved = resolveNearestRealpathSync(resolvedPath);
  } catch (err) {
    throw new HelmxError(
      code,
      `External plugin ${dirLabel} ${fieldLabel} cannot be accessed: ${err instanceof Error ? err.message : String(err)}`,
      400,
      { [dirKey]: dirLabel, field: fieldLabel, [pathKey]: rawPath },
    );
  }
  if (
    resolved.kind === 'dangling-symlink' ||
    resolved.kind === 'symlink-loop' ||
    isOutsideBase(dirReal, resolved.real, { caseAware })
  ) {
    throw new HelmxError(
      code,
      `External plugin ${dirLabel} ${fieldLabel} symlink escapes plugin directory: ${rawPath}`,
      400,
      { [dirKey]: dirLabel, field: fieldLabel, [pathKey]: rawPath },
    );
  }
}

/** Verify a manifest-declared plugin entrypoint is a contained regular file inside `dirReal`. */
export function assertPluginEntryRegularFile(
  dirLabel: string,
  dirAbs: string,
  dirReal: string,
  rawMain: string,
  fieldLabel: string,
  options: {
    readonly missingStatus?: number;
    readonly readFailureCode?: 'plugin_scan_failed' | 'plugin_manifest_invalid';
    readonly readFailureStatus?: number;
    readonly dirDetailKey?: 'dirPath' | 'pluginDir';
    readonly caseAware?: boolean;
  } = {},
): string {
  const dirKey = options.dirDetailKey ?? 'dirPath';
  const caseAware = options.caseAware ?? true;
  const entryAbs = resolve(dirAbs, rawMain);
  if (isLexicallyOutsideDir(dirAbs, dirReal, rawMain, entryAbs, { caseAware })) {
    throw new HelmxError(
      'plugin_manifest_invalid',
      `External plugin ${dirLabel} ${fieldLabel} escapes plugin directory: ${rawMain}`,
      400,
      { [dirKey]: dirLabel, main: rawMain },
    );
  }
  let real: string;
  let isFile: boolean;
  try {
    real = nativeRealpathSync(entryAbs);
    isFile = statSync(real).isFile();
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (isMissingErrno(err)) {
      throw new HelmxError(
        'plugin_entry_missing',
        `External plugin ${dirLabel} entry file is missing: ${rawMain}`,
        options.missingStatus ?? 500,
        { [dirKey]: dirLabel, main: rawMain },
      );
    }
    throw new HelmxError(
      options.readFailureCode ?? 'plugin_scan_failed',
      `External plugin ${dirLabel} entry cannot be read (${rawMain}): ${err instanceof Error ? err.message : String(err)}`,
      options.readFailureStatus ?? 500,
      { [dirKey]: dirLabel, main: rawMain, ...(code !== undefined ? { code } : {}) },
    );
  }
  if (!isFile) {
    throw new HelmxError(
      'plugin_entry_missing',
      `External plugin ${dirLabel} entry is not a regular file: ${rawMain}`,
      options.missingStatus ?? 500,
      { [dirKey]: dirLabel, main: rawMain },
    );
  }
  if (isOutsideBase(dirReal, real, { caseAware })) {
    throw new HelmxError(
      'plugin_manifest_invalid',
      `External plugin ${dirLabel} ${fieldLabel} (resolved symlink) escapes plugin directory: ${rawMain}`,
      400,
      { [dirKey]: dirLabel, main: rawMain },
    );
  }
  return real;
}
```

- [ ] **Step 2: 导出 `plugin-manifest.ts` 共享解析辅助，消解 `standalone-bundle.ts` 重复实现**

修改 `packages/plugin-build/src/plugin-manifest.ts`：
- 导出既有 `isValidClientDependencySpec`、`normalizeClientDependencySpecs`、`normalizeManifestDependencies`；
- 抽取并导出 `dedupePreserveOrder(items: readonly string[]): string[]` 替换 `plugin-manifest.ts` 内三处重复的 `seen`/`out` 去重循环（lines 60–67、81–88、107–118）。

- [ ] **Step 3: 收薄 `prebuilt-client.ts`、`external-loader.ts`、`package-fs.ts` 与 `standalone-bundle.ts`**

1. `packages/plugin-build/src/prebuilt-client.ts`：
   - 删除本地 `nativeRealpathSync` 与 `normalizeContainmentPath` 定义，改为 `export { nativeRealpathSync, normalizeContainmentPath } from './client-paths.js';`；
   - 重写 `resolveOutDirReal`：**必须先保留顶层 `lstatSync(resolvedOut)` 符号链接拒绝守卫**（`if (lstatSync(resolvedOut).isSymbolicLink()) throw invalid_plugin_definition('outDir cannot be a symbolic link')`；因为 `resolveNearestRealpathSync` 会直接解析有效的顶层符号链接并返回 `{ kind: 'ok' }`，跳过顶层拒绝会破坏 `prebuilt-client.test.ts` 与 `standalone-bundle.test.ts` 的 symlink 拒收测试），随后调用 `resolveNearestRealpathSync(resolvedOut)`：在 `kind === 'symlink-loop'` / `kind === 'dangling-symlink'` 时抛出既有 `invalid_plugin_definition` 错误，在 `kind === 'ok'` 时同时校验 `statSync(res.existingAncestor).isDirectory()` 与**双根路径守卫** `dirname(res.real) === res.real || dirname(resolvedOut) === resolvedOut`（拒绝文件系统根目录，删除其余重复祖先循环）。
2. `packages/plugin-build/src/external-loader.ts`：
   - 删除第 165–217 行与第 319–396 行本地重复的 `isOutsideBase`、`isLexicallyOutsidePluginDir`、`resolveNearestRealpathSync`、`assertContainedInPluginDir`、`assertEntryFile`；
   - 直接导入 `assertContainedInPluginDir`、`assertPluginEntryRegularFile`、`isLexicallyOutsideDir`、`dedupePreserveOrder`；保持 100% 既有错误码与 HTTP 状态码（`missingStatus: 500`, `readFailureCode: 'plugin_scan_failed'`, `dirDetailKey: 'dirPath'`）。
3. `packages/plugin-build/src/standalone-bundle.ts`：
   - 删除第 85–177 行本地重复的 `isOutsideBase`、`isLexicallyOutsideDir`、`resolveNearestRealpathSync`、`assertContainedInPluginDir`；
   - 删除第 240–354 行与第 418–427 行本地重复的 `isValidClientDepSpec`、`parseManifestDependencies`、`parseManifestClientDependencies`、`assertEntryRegularFile`、`dedupePreserveOrder`（改用 `client-paths.ts` 与 `plugin-manifest.ts` 导出）；
   - 将 `resolvePrebuiltAssetFileReal` + `loadAndVerifyPrebuiltSourceDir`（**第 578–694 行**；**注意：`copyPrebuiltClientDir` 位于第 696–715 行，必须原样保留，绝不删除**）重构为先调用 `@helmx/env-io` 的 `const { rootReal: prebuiltDirReal, manifest } = verifyPrebuiltClientDir(prebuiltDir, pluginId)`，再从 `manifest.modules` 提取唯一相对文件路径并**完整保留 `loadAndVerifyPrebuiltSourceDir` 中 `readdirSync(prebuiltDirReal)` 对照 `expectedRelPaths` + `manifest.json` 拒绝多余文件的检查**（`COPIED_PREBUILT_FILE_RE` 属于第 958 行 `assertPrebuiltSubdirArtifactsOnly`，原样保留不动）。
4. `packages/plugin-build/src/package-fs.ts`：
   - `assertInsideDataDir(dataDir, target)` 改为同时拒绝等路径与逃逸路径（因为 `isOutsideBase(base, target)` 在两路径相等时返回 `false`，必须显式保持原 `rel === ''` 拒绝契约）：
     ```ts
     const base = resolve(dataDir);
     const resolved = resolve(target);
     if (normalizeContainmentPath(base) === normalizeContainmentPath(resolved) || isOutsideBase(base, resolved)) {
       throw new HelmxError('plugin_install_failed', `Refusing to operate outside dataDir: ${resolved}`, 400);
     }
     ```
   - `fetchIntoStaging` 的本地自安装检查（目录本身或其子路径均禁止作为安装源）使用 `!isOutsideBase(resolve(pluginsDir), resolve(source.path))`（等路径时 `isOutsideBase` 返回 `false`，取反后仍正确拦截自安装）。

- [ ] **Step 4: 构建 `@helmx/plugin-build` 并运行全套测试与 Hygiene 校验**

Run:
```bash
pnpm --filter @helmx/plugin-build run build && node scripts/run-tests.mjs \
  packages/plugin-build/test/standalone-bundle.test.ts \
  packages/plugin-build/test/prebuilt-client.test.ts \
  packages/plugin-build/test/client-containment.test.ts \
  packages/plugin-build/test/external-loader-reload.test.ts \
  packages/plugin-build/test/plugin-package-manager.test.ts \
  packages/plugin-build/test/plugin-doctor-ui-hygiene.test.ts \
  packages/plugin-build/test/plugin-css-scope.test.ts \
  packages/kernel/test/package-boundaries.test.ts && pnpm check:hygiene
```
Expected: 8 个测试文件全部 PASS 且 `pnpm check:hygiene` 零违规（`plugin-ui-hygiene.ts` 与 `plugin-css-scope.ts` 零 diff）。

- [ ] **Step 5: 提交 Task 4**

```bash
git add packages/plugin-build/src/client-paths.ts packages/plugin-build/src/plugin-manifest.ts \
  packages/plugin-build/src/prebuilt-client.ts packages/plugin-build/src/external-loader.ts \
  packages/plugin-build/src/standalone-bundle.ts packages/plugin-build/src/package-fs.ts
git commit -m "refactor(plugin-build): 收敛四处路径逃逸、Manifest 解析与预构建校验重复实现"
```

---

### Task 5: `@helmx/kernel` 内置工具契约与结果包装收薄（Wave 2 Track C1）

**Files:**
- Modify: `packages/kernel/src/runtime/tools/tool-target.ts`
- Modify: `packages/kernel/src/runtime/tools/tool-result-contract.ts`
- Modify: `packages/kernel/src/runtime/tools/edit-engine.ts`
- Modify: `packages/kernel/src/runtime/tools/read-tool.ts`
- Modify: `packages/kernel/src/runtime/tools/file-ops.ts`
- Modify: `packages/kernel/src/runtime/tools/artifact-tools.ts`
- Modify: `packages/kernel/src/runtime/tools/ask-tools.ts`
- **Strictly Untouched:** 所有 `packages/kernel/src/runtime/tools/**` 之外的文件（保证与 Task 6 零重叠！）。

**Interfaces:**
- Consumes: `s`, `compileValidator`, `checkSchema`, `formatValidationIssues`, `READ_TOOL_TRUNCATION_SCHEMA`, `WRITE_TOOL_META_SCHEMA`, `EDIT_TOOL_RESULT_SCHEMA` from `@helmx/protocol`
- Produces:
  - `packages/kernel/src/runtime/tools/tool-target.ts` 新增导出 `toolTextError(text: string, details?: JsonValue): ToolExecutionResult`
  - 保留 `tool-result-contract.ts`（`pluginToolResult`, `actionToolResult`, `guardToolExecutionResult`）、`edit-engine.ts`（`prepareEditArguments`, `extractEditOperations`, `applyEditOperations`）、`read-tool.ts`、`file-ops.ts`、`artifact-tools.ts`、`ask-tools.ts` 全部既有公开导出与错误码/报错前缀 100% 不变。

- [ ] **Step 1: 在 `tool-target.ts` 补入共享 `toolTextError` 辅助**

在 `packages/kernel/src/runtime/tools/tool-target.ts` 顶部补充 `import type { JsonValue } from '@earendil-works/chord/json'` 与 `import type { ToolExecutionResult } from '@earendil-works/pi-durable'`，末尾追加：
```ts
/** Uniform error `ToolExecutionResult` envelope shared across kernel built-in tools. */
export function toolTextError(text: string, details?: JsonValue): ToolExecutionResult {
  return {
    output: [{ type: 'text', text }],
    isError: true,
    ...(details !== undefined ? { details } : {}),
  }
}
```

- [ ] **Step 2: 用 `s.*` + `compileValidator` 收薄 `packages/kernel/src/runtime/tools/tool-result-contract.ts`（663L → ~420L）**

用声明式 Schema 替换第 49–261 行手工 `assertOnlyAllowedKeys` + `typeof` 形状检验（保留 `assertStrictToolResultJson` 的 `assertJsonSafe` 脱敏/深拷贝，保留 `guardToolExecutionResult` 的 symbol/非枚举/accessor/原型键逐项检查，保留 `PLUGIN_TOOL_CONTROL_HANDOFF_MAX_BYTES` 字节数与非空空白校验）：
```ts
import {
  HelmxError,
  assertBoundedPresentationMeta,
  assertJsonSafe,
  compileValidator,
  formatValidationIssues,
  isPlainObject,
  s,
  safeResultText,
  validateOrThrow,
  type JsonSchema,
  type PluginToolControl,
  type PluginToolTextBlock,
} from '@helmx/protocol'

const CONTENT_BLOCK_SCHEMA = s.union([
  s.object({ type: s.literal('text'), text: s.string(), textSignature: s.optional(s.string()) }),
  s.object({ type: s.literal('image'), data: s.string(), mimeType: s.string() }),
])
const TOOL_OUTPUT_VALIDATOR = compileValidator(s.array(CONTENT_BLOCK_SCHEMA))
const TOOL_DIAGNOSTICS_VALIDATOR = compileValidator(
  s.array(
    s.object({
      severity: s.enum(['info', 'warn', 'error'] as const),
      message: s.string(),
      code: s.optional(s.string()),
    }),
  ),
)
const TOOL_USAGE_VALIDATOR = compileValidator(
  s.object({
    input: s.number(),
    output: s.number(),
    cacheRead: s.number(),
    cacheWrite: s.number(),
    totalTokens: s.number(),
    cacheWrite1h: s.optional(s.number()),
    reasoning: s.optional(s.number()),
    cost: s.object({
      input: s.number(),
      output: s.number(),
      cacheRead: s.number(),
      cacheWrite: s.number(),
      total: s.number(),
      totalFromProvider: s.optional(s.boolean()),
    }),
  }),
)
const TOOL_CONTROL_VALIDATOR = compileValidator(
  s.object({
    addTools: s.optional(s.array(s.string())),
    terminate: s.optional(s.boolean()),
    handoff: s.optional(s.string()),
  }),
)
const PLUGIN_TOOL_CONTROL_VALIDATOR = compileValidator(
  s.object({
    handoff: s.optional(s.string()),
    terminate: s.optional(s.boolean()),
  }),
)

function validateSchemaField<T>(
  raw: unknown,
  validator: ReturnType<typeof compileValidator<T>>,
  redact: (text: string) => string,
  where: string,
  field: string,
): T {
  const safe = assertStrictToolResultJson(raw, redact, where, field)
  if (!validator.check(safe)) {
    throw new HelmxError(
      'invalid_tool_result',
      `${where} ${field} is invalid: ${formatValidationIssues(validator.errors(safe))}`,
      500,
      { path: field },
    )
  }
  return safe
}
```
在 `validatePluginToolControl` 中先调用 `assertJsonSafe(..., { requirePlainObject: true })` 再走 `PLUGIN_TOOL_CONTROL_VALIDATOR.check(safe)`，并在 `'handoff' in safe` 时保留既有 `handoff.trim() === ''` 与 `utf8Encoder.encode(handoff).byteLength > PLUGIN_TOOL_CONTROL_HANDOFF_MAX_BYTES` 精确断言。

- [ ] **Step 3: 收薄 `edit-engine.ts`、`read-tool.ts`、`file-ops.ts`、`artifact-tools.ts`、`ask-tools.ts`**

1. `packages/kernel/src/runtime/tools/edit-engine.ts`：
   - 使用 `s.object` + `compileValidator` 校验单项 edit 操作（`oldText: s.string({ minLength: 1 })`, `newText: s.string()`, `replaceAll: s.optional(s.boolean())`, `allowEmbeddedMatch: s.optional(s.boolean())`，`additionalProperties: true` 保持既有对无关字段容忍或与既有 `parseSingleOp` 严格一致）；抽出 `invalidEditArgs(detail)` 统一返回 `{ ok: false, error: \`edit_failed: invalid_edit_args: ${detail}\` }`，保留 `prepareEditArguments` 与精确行/列诊断逻辑不动。
2. `packages/kernel/src/runtime/tools/read-tool.ts`：
   - 用 `s.object(...)` 重写 `READ_STRUCTURED_OUTPUT_SCHEMA`；
   - `extractTruncationMeta(raw)` **不可**对上游 `@earendil-works/pi-durable` 的 `details.truncation` 直接调用 `checkSchema(READ_TOOL_TRUNCATION_SCHEMA, raw)`（因为上游对象含 schema 未声明的 `content: string` 且 `truncatedBy` 可为 `null`，而 `READ_TOOL_TRUNCATION_SCHEMA` 是 `additionalProperties: false` 且 `truncatedBy` 仅允许 `'lines' | 'bytes'`）。先投影允许字段并剥离 `content` 与 `null`，再经 `checkSchema(READ_TOOL_TRUNCATION_SCHEMA, projected)` 校验返回：
     ```ts
     function extractTruncationMeta(raw: unknown): Record<string, JsonValue> | undefined {
       if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return undefined
       const t = raw as Record<string, unknown>
       const projected: Record<string, unknown> = {
         truncated: t['truncated'],
         ...(t['truncatedBy'] === 'lines' || t['truncatedBy'] === 'bytes' ? { truncatedBy: t['truncatedBy'] } : {}),
         totalLines: t['totalLines'],
         totalBytes: t['totalBytes'],
         outputLines: t['outputLines'],
         outputBytes: t['outputBytes'],
         ...(typeof t['lastLinePartial'] === 'boolean' ? { lastLinePartial: t['lastLinePartial'] } : {}),
         ...(typeof t['firstLineExceedsLimit'] === 'boolean' ? { firstLineExceedsLimit: t['firstLineExceedsLimit'] } : {}),
         maxLines: t['maxLines'],
         maxBytes: t['maxBytes'],
       }
       return checkSchema(READ_TOOL_TRUNCATION_SCHEMA, projected) ? (projected as Record<string, JsonValue>) : undefined
     }
     ```
3. `packages/kernel/src/runtime/tools/file-ops.ts`：
   - 用 `s.object(...)` 重写 `write` / `edit` 的 `structuredOutputSchema`；
   - 将重复 `{ output: [{ type: 'text', text: ... }], isError: true }` 统一替换为 `toolTextError(...)`。
4. `packages/kernel/src/runtime/tools/artifact-tools.ts`：
   - 用 `s.object(...)` 重写 `register_artifact` 与 `READ_ARTIFACT_STRUCTURED_OUTPUT_SCHEMA`；
   - `registerFailure` 直接委托 `toolTextError(redact(text))`；合并 `readArtifactSourceFromEnv` 中 `infoR.error.code === 'invalid'` 与 `readerR.error.code === 'invalid'` 重复构造。
5. `packages/kernel/src/runtime/tools/ask-tools.ts`：
   - 删除本地 `toolError`，直接使用 `toolTextError`；
   - 抽取 `formatOptionMatch(options, rawVal, cleanVal)` 消除 `single_select` 与 `multi_select` 重复的选项标签匹配逻辑。

- [ ] **Step 4: 构建 `@helmx/kernel` 并运行全部工具测试与基线校验**

Run:
```bash
pnpm --filter @helmx/kernel run build && node scripts/run-tests.mjs \
  packages/kernel/test/runtime-tool-registry.test.ts \
  packages/kernel/test/tools.test.ts \
  packages/kernel/test/edit-engine.test.ts \
  packages/kernel/test/tool-edit-diff.test.ts \
  packages/kernel/test/ask-lifecycle.test.ts \
  packages/kernel/test/package-boundaries.test.ts
```
Expected: 6 个测试文件全部 PASS，退出码 `0`。

- [ ] **Step 5: 提交 Task 5**

```bash
git add packages/kernel/src/runtime/tools/
git commit -m "refactor(kernel): 使用 protocol s.* 校验器与共享结果辅助收薄内置工具契约"
```

---

### Task 6: `@helmx/kernel` 会话服务转发壳与插件宿主胶水收薄（Wave 2 Track C2）

**Files:**
- Delete: `packages/kernel/src/shared/keyed-mutex.ts`
- Modify: `packages/kernel/src/plugins/host-api.ts`
- Modify: `packages/kernel/src/plugins/plugin-host.ts`
- Modify: `packages/kernel/src/plugins/plugin-host-lifecycle.ts`
- Delete: `packages/kernel/src/plugins/plugin-host-hooks.ts`（单消费者并入 `plugin-host.ts`）
- Delete: `packages/kernel/src/plugins/plugin-host-inuse.ts`（单消费者并入 `plugin-host-lifecycle.ts`）
- Modify: `packages/kernel/src/runtime/conversation-service.ts`
- Modify: `packages/kernel/src/runtime/conversation-profile.ts`
- Modify: `packages/kernel/src/runtime/conversation-service/submit.ts`
- Modify: `packages/kernel/src/runtime/runtime-agent-spawn.ts`
- **Strictly Untouched:** `packages/kernel/src/runtime/tools/**`（Task 5 所有）、`packages/kernel/src/platform-ports.ts`、`packages/kernel/src/runtime/execution-ports.ts`、`packages/kernel/src/runtime/events/event-stream-port.ts`、`packages/kernel/src/runtime/core-skills/**`、`packages/kernel/src/runtime/runtime-bootstrap.ts`、`packages/kernel/src/runtime/node-manager.ts`、`packages/kernel/src/runtime/runtime-host-backend.ts`。

**Interfaces:**
- Consumes: `createKeyedMutex` from `@helmx/env-io` (Task 1); `s`, `compileValidator`, `formatValidationIssues` from `@helmx/protocol`
- Produces: 100% 保持 `PluginHost`、`wrapHostApi`、`normalizeAgentReportOptions`、`ConversationService`、`ConversationSubmit`、`RuntimeAgentSpawn` 全部对外方法签名与语义不变。

- [ ] **Step 1: 删除 `packages/kernel/src/shared/keyed-mutex.ts` 并切换 3 处导入至 `@helmx/env-io`**

1. 删除 `packages/kernel/src/shared/keyed-mutex.ts`。
2. 在以下 3 处将 `import { createKeyedMutex } from '../shared/keyed-mutex.js'` 改为 `import { createKeyedMutex } from '@helmx/env-io'`：
   - `packages/kernel/src/plugins/plugin-host.ts`
   - `packages/kernel/src/runtime/conversation-service.ts`
   - `packages/kernel/src/runtime/conversation-profile.ts`

- [ ] **Step 2: 收薄 `packages/kernel/src/plugins/host-api.ts`（775L → ~540L）**

1. 用 `@helmx/protocol` `s.*` + `compileValidator` 收薄 `normalizeAgentReportOptions`：顶层对象采用默认 `{ additionalProperties: false }` 以由编译校验器一次性替代全部 7 条手工属性校验（拒绝 `replaceFromEntryId` / `attachments` / `origin` 等一切未知键，校验非空白 `requestId`、可选 `whenBusy` 仅 `'followUp' | 'steer'`、必填 `meta` 及其非空白 `meta.renderer` 且允许 `meta` 携带任意扩展键），入口仅保留 `conversationId` 正安全整数与 `typeof text === 'string'` 检查，校验失败统一映射为 `new HelmxError('validation_error', ..., 400)`：
```ts
const AGENT_REPORT_OPTIONS_VALIDATOR = compileValidator(
  s.object({
    requestId: s.string({ pattern: /\S/ }),
    whenBusy: s.optional(s.enum(['followUp', 'steer'] as const)),
    meta: s.object(
      { renderer: s.string({ pattern: /\S/ }) },
      { additionalProperties: true },
    ),
  }),
);

export function normalizeAgentReportOptions(
  conversationId: number,
  text: string,
  opts: HelmxAgentReportOptions,
): NormalizedAgentReportOptions {
  if (!Number.isSafeInteger(conversationId) || conversationId <= 0) {
    throw new HelmxError('validation_error', `invalid conversationId: ${String(conversationId)}`, 400);
  }
  if (typeof text !== 'string') {
    throw new HelmxError('validation_error', 'deliverAgentReport text must be a string', 400);
  }
  if (!AGENT_REPORT_OPTIONS_VALIDATOR.check(opts)) {
    const detail = formatValidationIssues(AGENT_REPORT_OPTIONS_VALIDATOR.errors(opts)) || 'invalid options';
    throw new HelmxError('validation_error', `deliverAgentReport ${detail}`, 400);
  }
  return {
    requestId: opts.requestId,
    whenBusy: opts.whenBusy ?? 'followUp',
    meta: { ...opts.meta, renderer: opts.meta.renderer },
  };
}
```
2. 抽取通用 `wrapOptionalPortGroup` 与 `wrapLiveResourcePort`：
   - 用 `wrapOptionalPortGroup` 收口 `kitSync`（15 个成员，lines 227–275）与 `readOnlyGitHistory`（5 个成员，lines 706–772）：
     ```ts
     function wrapOptionalMethod<TPort, TArgs extends unknown[], TOut>(
       getPort: () => TPort | undefined,
       what: string,
       label: string,
       mode: 'sync' | 'async',
       invoke: (port: TPort, ...args: TArgs) => TOut,
       details?: (...args: TArgs) => Record<string, unknown>,
     ): (...args: TArgs) => TOut {
       const missing = (args: TArgs): never => {
         throw new HelmxError('not_supported', `Current host has not wired ${label} (${what})`, 501, details?.(...args));
       };
       if (mode === 'sync') {
         return (...args: TArgs): TOut => {
           guard(what);
           const port = getPort();
           if (port === undefined) missing(args);
           return invoke(port, ...args);
         };
       }
       return ((...args: TArgs) =>
         tracked(what, () => {
           const port = getPort();
           if (port === undefined) missing(args);
           return Promise.resolve(invoke(port, ...args));
         })) as unknown as (...args: TArgs) => TOut;
     }
     ```
   - 抽取 `trackLiveHostResource` 收口 `openTunnel`（lines 550–595）与 `openPipeProcess`（lines 600–646）完全对称的 `deps.tracker.begin` / `guard` 复核 / `state.hostReleases` / 幂等 `end()` 模式（完整保留 `detachable` 握手后即释放 `liveTasks` 的不变量）。

- [ ] **Step 3: 合并单消费者胶水文件 `plugin-host-hooks.ts` 与 `plugin-host-inuse.ts`**

1. 将 `plugin-host-hooks.ts`（105L，仅 `plugin-host.ts` 一处导入且零测试直接导入）内联进 `packages/kernel/src/plugins/plugin-host.ts`（去除重复 `HookDispatchDeps` 传参壳，直接读 `this.plugins`/`this.pipelines`/`this.tracker`/`this.options.host`），删除 `packages/kernel/src/plugins/plugin-host-hooks.ts`。
2. 将 `plugin-host-inuse.ts`（98L，仅 `plugin-host-lifecycle.ts` 一处导入且零测试直接导入）内联进 `packages/kernel/src/plugins/plugin-host-lifecycle.ts`（去除 `CollectInUseDeps` 壳，直接用既有 `PluginLifecycleContext`），删除 `packages/kernel/src/plugins/plugin-host-inuse.ts`。

- [ ] **Step 4: 收薄 `conversation-service.ts`、`conversation-service/submit.ts` 与 `runtime-agent-spawn.ts`**

1. `packages/kernel/src/runtime/conversation-service.ts`：
   - 抽取 2 个内部方法统一 8 组重复的 unguarded / guarded 转发壳：
     ```ts
     private runGuarded<T>(
       id: number,
       guard: GuardedMutationExpectation,
       op: () => Promise<T>,
     ): Promise<T> {
       this.assertWritable()
       this.assertGuardShape(guard)
       return this.withMutationGate(id, op)
     }

     private runWritable<T>(
       id: number,
       extra: { assertBeforeCommit?: () => void } | undefined,
       op: () => Promise<T>,
       alwaysGate = true,
     ): Promise<T> {
       this.assertWritable()
       return alwaysGate || extra?.assertBeforeCommit !== undefined ? this.withMutationGate(id, op) : op()
     }
     ```
     应用于 `setConversationRuntimeModel`/`Guarded`、`updateConversation`/`Guarded`、`withdrawQueuedInput`/`Guarded`、`promoteQueuedInput`/`Guarded`、`resetConversation`/`Guarded`、`compactConversation`/`Guarded`（保持 `deleteConversation*` 内部自行加锁的既有顺序不变！）。
   - 收薄 `withOwnership(summary)`：用单次构造对象替代 3 段重复 `const { foo: _dropped, ...rest } = next` 拆包逻辑。
2. `packages/kernel/src/runtime/conversation-service/submit.ts`：
   - 用小型 `normalizeSubmitModelOverrides(opts)` 辅助统一 `whenPendingAsk` / `model` / `thinkingLevel` / `modelScope` 校验（第 130–185 行，保持完全一致的 `validation_error` 报错）。
3. `packages/kernel/src/runtime/runtime-agent-spawn.ts`：
   - 抽取私有 `reserveExistingChildExecution(token, childId, expectedParentId, effectiveCwd, mode: 'resume' | 'reattach')` 消除第 123–162 行 `resume` 与 `reattach` 重复的 `assertMutationGuard` + `isSpawnConversationInTurn` + `activeSpawnExecutions` 并发互斥检查。

- [ ] **Step 5: 构建 `@helmx/kernel` 并运行核心运行时、插件宿主与边界测试**

Run:
```bash
pnpm --filter @helmx/kernel run build && node scripts/run-tests.mjs \
  packages/kernel/test/plugins.test.ts \
  packages/kernel/test/plugins-lifecycle.test.ts \
  packages/kernel/test/plugin-lifecycle-races.test.ts \
  packages/kernel/test/plugins-contract.test.ts \
  packages/kernel/test/host-core-ports.test.ts \
  packages/kernel/test/guarded-mutation.test.ts \
  packages/kernel/test/spawn-fork.test.ts \
  packages/kernel/test/runtime-model-override.test.ts \
  packages/kernel/test/package-boundaries.test.ts
```
Expected: 9 个测试文件全部 PASS，退出码 `0`。

- [ ] **Step 6: 提交 Task 6**

```bash
git add packages/kernel/src/plugins/ packages/kernel/src/runtime/conversation-service.ts \
  packages/kernel/src/runtime/conversation-profile.ts \
  packages/kernel/src/runtime/conversation-service/submit.ts \
  packages/kernel/src/runtime/runtime-agent-spawn.ts \
  packages/kernel/src/shared/
git commit -m "refactor(kernel): 收薄 host-api 端口包装、ConversationService 转发壳并复用 env-io keyed-mutex"
```

---

### Task 7: `@helmx/hub-http` 路由分发、端口校验与流式响应样板收口（Wave 2 Track D）

**Files:**
- Modify: `packages/hub-http/src/route-context.ts`
- Modify: `packages/hub-http/src/conversation-routes.ts`
- Modify: `packages/hub-http/src/node-routes.ts`
- Modify: `packages/hub-http/src/asset-routes.ts`
- Modify: `packages/hub-http/src/plugin-routes.ts`
- Modify: `packages/hub-http/src/auth-routes.ts`
- Modify: `packages/hub-http/src/model-routes.ts`
- Modify: `packages/hub-http/src/profile-routes.ts`
- Modify: `packages/hub-http/src/template-routes.ts`
- Modify: `packages/hub-http/src/omnibox-routes.ts`
- Modify: `packages/hub-http/src/session-doc-routes.ts`
- **Strictly Untouched:** `packages/hub-http/src/sse.ts`, `packages/hub-http/src/core-operation-router.ts`, `packages/hub-http/src/hub.ts`, `packages/hub-http/src/node-server.ts`, `packages/hub-http/src/static.ts`

**Interfaces:**
- Consumes: `HelmxError`, `isValidForwardId`, `s`, `compileValidator`, `formatValidationIssues` from `@helmx/protocol`; `parseIdParam`, `ValidationError` from `@helmx/kernel`
- Produces:
  - `packages/hub-http/src/route-context.ts` 新增导出：`routeNotFound`, `routeNotSupported`, `dispatchOrNotFound`, `assertPort`, `createStreamingTextRedactor`
  - 100% 保持 `@helmx/hub-http` 全部公开导出（`createHubHandler`, `startHub`, `handleApi`, `CoreRoutesTarget`, `eventStreamResponse`, `createCoreOperationRouter` 等）与 HTTP 状态码/响应体契约不变。

- [ ] **Step 1: 在 `packages/hub-http/src/route-context.ts` 增加共享路由与端口辅助**

在 `packages/hub-http/src/route-context.ts` 末尾追加（注意区分两类 501 守卫：因为 `handleApi`（`routes.ts:103–107`）会向外重抛普通 `HelmxError` 给 `hub.ts`，凡原本**直接返回** `errorResponse(redactor, 501, ...)` 的站点必须用 `routeNotSupported`，仅原本**抛出** `HelmxError(..., 501)` 的站点才用 `assertPort`）：
```ts
import { HelmxError } from '@helmx/protocol'

export function routeNotFound(redactor: JsonRedactor | undefined): Response {
  return errorResponse(redactor, 404, 'not_found', 'route not found')
}

/** Return a 501 Response directly without throwing (required at sites called directly via `handleApi`). */
export function routeNotSupported(
  redactor: JsonRedactor | undefined,
  message: string,
  code = 'not_supported',
): Response {
  return errorResponse(redactor, 501, code, message)
}

/** Execute a compiled `createCoreOperationRouter` dispatcher and fall back to standard 404 `not_found`. */
export async function dispatchOrNotFound<TTarget>(
  dispatch: (kernel: TTarget) => (ctx: RouteContext, redactor: JsonRedactor | undefined) => Promise<Response | undefined>,
  kernel: TTarget,
  ctx: RouteContext,
  redactor: JsonRedactor | undefined,
): Promise<Response> {
  const matched = await dispatch(kernel)(ctx, redactor)
  return matched ?? routeNotFound(redactor)
}

/** Fail closed with 501 when an optional service port is not wired on the current host (throwing sites only). */
export function assertPort<T>(
  port: T | undefined,
  message: string,
  code = 'not_implemented',
  details?: unknown,
): asserts port is T {
  if (port === undefined) {
    throw new HelmxError(code, message, 501, details)
  }
}

export interface StreamingTextRedactor {
  push(text: string): string
  flush(): string
}

/** Wrap optional `SecretStash.createStreamingRedactor` with a safe buffering fallback when only sync `redact` is wired. */
export function createStreamingTextRedactor(
  stash: { redact(text: string): string; createStreamingRedactor?(): StreamingTextRedactor } | undefined,
): StreamingTextRedactor {
  if (stash?.createStreamingRedactor !== undefined) {
    return stash.createStreamingRedactor()
  }
  const redact = stash !== undefined ? (text: string) => stash.redact(text) : (text: string) => text
  let buffered = ''
  return {
    push(text: string) {
      buffered += text
      return ''
    },
    flush() {
      const safe = redact(buffered)
      buffered = ''
      return safe
    },
  }
}
```

- [ ] **Step 2: 收口 `conversation-routes.ts`、`node-routes.ts`、`asset-routes.ts` 与 `plugin-routes.ts`**

1. `packages/hub-http/src/conversation-routes.ts`：
   - 删除本地 `assertPort`，改用 `route-context.ts` 的 `assertPort` 与 `dispatchOrNotFound`；
   - 抽取 `runGuardedConversationMutation(kernel, id, body, parse, invoke)` 收口 `conversations.update`、`conversations.runtime_model`、`conversations.delete`、`conversations.withdraw`、`conversations.promote`、`conversations.abort`、`conversations.reset`、`conversations.compact` 中重复的 `parse -> prepareExpectedStateSeqAssert -> invoke(..., { assertBeforeCommit })` 样板（保持 `assertNotSelfConversationId` 与 `assertPort` 调用顺序不变）。
2. `packages/hub-http/src/node-routes.ts`：
   - 删除 `requireForwardSegment` 内手写正则，复用 `@helmx/protocol` 的 `isValidForwardId(decoded)`；
   - 用 `assertPort` 替换 8 处 `if (kernel.nodes.foo === undefined) throw new HelmxError('not_implemented', ..., 501)`；
   - 用 `createStreamingTextRedactor(kernel.stash)` 替换 `/api/env/exec` 内手写 `makeStreamRedactor`；
   - 用 `dispatchOrNotFound` 替换 `handleNodeDomain` 尾部。
3. `packages/hub-http/src/asset-routes.ts`：
   - 用 `@helmx/protocol` 的 `s.object` + `compileValidator` 替换 `postConversationArtifact` JSON 分支第 141–157 行手工字段与未知键检查（失败映射为 `ValidationError`，保持 400 语义不变）：
     ```ts
     const ARTIFACT_JSON_UPLOAD_VALIDATOR = compileValidator(
       s.object({
         name: s.string({ minLength: 1 }),
         contentBase64: s.string(),
         mimeType: s.optional(s.string()),
       }),
     )
     ```
   - 用 `assertPort`（含 `details: { pluginId, actionId }` 透传）与 `dispatchOrNotFound` 替换重复 501 / 404 样板。
4. `packages/hub-http/src/plugin-routes.ts`：
   - 用 `@helmx/kernel` 的 `parseIdParam` 收薄 `parseConversationIdQuery`（保留缺失返回 `undefined`、非正整数抛 `ValidationError`）；
   - 用 `dispatchOrNotFound` 收口 `handlePluginsDomain`；在原本**抛出** 501 的 `plugin-routes.ts:87` 使用 `assertPort(kernel.pluginManager, ..., 'unsupported_plugin_management')`；在原本**直接返回** 501 Response 的 3 处（`plugin-routes.ts:101, 108, 312`）使用 `return routeNotSupported(redactor, ...)`（绝不改为 `throw`）；完整保留 `decompressPluginRouteBody` 16 MiB 防护与 `trackReadableStream` `liveTasks` 追踪不变。

- [ ] **Step 3: 将 6 个薄域路由文件切至 `dispatchOrNotFound` / `assertPort` / `routeNotSupported`**

同步更新：
- `packages/hub-http/src/auth-routes.ts`
- `packages/hub-http/src/model-routes.ts`
- `packages/hub-http/src/profile-routes.ts`
- `packages/hub-http/src/template-routes.ts`
- `packages/hub-http/src/omnibox-routes.ts`（**重要**：`omnibox-routes.ts:67` 与 `101` 两处可选端口检查原为直接返回 501 Response，必须改为 `return routeNotSupported(redactor, ...)` 以保持 `omnibox-search.test.ts` 直调 `handleApi` 返回 501 Response 的契约，绝不可改为抛出 `assertPort`）
- `packages/hub-http/src/session-doc-routes.ts`

- [ ] **Step 4: 构建 `@helmx/hub-http` 并运行全量 HTTP 测试与包边界校验**

Run:
```bash
pnpm --filter @helmx/hub-http run build && node scripts/run-tests.mjs \
  packages/hub-http/test/http.test.ts \
  packages/hub-http/test/http-body-schema.test.ts \
  packages/hub-http/test/plugin-routes.test.ts \
  packages/hub-http/test/artifacts-upload.test.ts \
  packages/hub-http/test/events-sse.test.ts \
  packages/hub-http/test/session-docs-http.test.ts \
  packages/hub-http/test/ws-plugin-channels.test.ts \
  packages/hub-http/test/http-concurrency.test.ts \
  packages/kernel/test/omnibox-search.test.ts \
  packages/kernel/test/package-boundaries.test.ts
```
Expected: 10 个测试文件全部 PASS，退出码 `0`。

- [ ] **Step 5: 提交 Task 7**

```bash
git add packages/hub-http/src/
git commit -m "refactor(hub-http): 统一路由分发、可选端口 501 守卫与流式脱敏辅助"
```

---

### Task 8: 后端测试表驱动与共享夹具收薄 + Wave 3 集成验收（Wave 3）

**Files:**
- Create: `packages/hub-http/test/helpers/mock-kernel.ts`
- Modify: `packages/hub-http/test/http-body-schema.test.ts`, `packages/hub-http/test/http.test.ts`
- Modify: `packages/kernel/test/helpers/plugins-fixture.ts`, `packages/kernel/test/helpers/runtime-fixture.ts`
- Modify: `packages/kernel/test/{runtime-tool-registry,tools,store,scoped-skills,core-actions,plugin-subregistries,plugins-contract,plugins-lifecycle,plugin-dependencies,target-platform-paths,env-paths}.test.ts`
- Modify: `packages/env-io/test/update/update-engine.test.ts`
- Modify: `packages/node/test/{node-cli-review,node-upgrade-rpc}.test.ts`
- Modify: `packages/plugin-build/test/plugin-package-manager.test.ts`
- **Strictly Untouched (Hard Baseline Locks):**
  - `packages/hub/test/capability-baseline.integration.test.ts`
  - `packages/hub/test/fixtures/capability-baseline.json`
  - `packages/cli/test/scripts/cli-plugin-sdk-types.test.ts`
  - `packages/web/test/protocol-persistence-baseline.test.ts`
  - `packages/plugin-build/test/client-containment.test.ts`（705L 安全红线套件，且已以 `const cases = [...]` 表驱动覆盖未改动的 `client-compiler.ts`，原样不动）
  - 所有 `*.integration.test.ts` 端到端集成测试与安全红线用例

**Interfaces:**
- Consumes: Wave 1 (Task 1) + Wave 2 (Tasks 2–7) 合拢后的完整 6 包构建产物
- Produces: 共享测试夹具 + 等价表驱动边界用例（断言覆盖 100% 不减、单测净减 ~8.6k~11.3k 行）+ 全仓 `HELMX_CLEAN_DIST=1 pnpm verify` 全绿交付。

- [ ] **Step 1: 在独立集成 worktree 合拢最新 `main` 与 Wave 2 全部 6 个已审分支**

```bash
git fetch origin || true
git merge main
# 依次合入 Wave 2 各验证通过分支（无文件重叠，预期零冲突）
pnpm install --prefer-offline && pnpm build
```
Expected: 零合并冲突且全仓 `pnpm build` 退出码 `0`。

- [ ] **Step 2: 抽取 `@helmx/hub-http` 共享 `mock-kernel.ts` 并表驱动收敛 HTTP 边界单测（~-1,400L）**

1. Create `packages/hub-http/test/helpers/mock-kernel.ts`：抽取 `createMockRoutesKernel(overrides?)`（包含默认 `CallLog` 与完整 `CoreRoutesTarget` stub），替代 `http-body-schema.test.ts`（180L `makeKernel`）与 `http.test.ts` 中重复的 mock kernel 构造。
2. 在 `packages/hub-http/test/http-body-schema.test.ts` 中，将逐端点拷贝的“未知字段 400 / 显式 null 400 / 错类型 400 / UTF-16 代理对超长 400 / 安全整数溢出 400”用例收敛为 `test.each(CASES)` 矩阵表（100% 保留每个端点与每个错误断言）。
3. 在 `packages/hub-http/test/http.test.ts` 中，复用 `createMockRoutesKernel` 并将重复的 404 额外路径段 / 405 方法不允许断言收敛为表驱动矩阵。

Run:
```bash
node scripts/run-tests.mjs packages/hub-http/test/http-body-schema.test.ts packages/hub-http/test/http.test.ts
```
Expected: 2 个测试文件全部 PASS。

- [ ] **Step 3: 抽取 `@helmx/kernel` 共享测试夹具并表驱动收敛高重复单测（~-5,200L）**

严格遵守底线：**零删减安全断言、零删减边界分支、仅合并重复夹具与逐例拷贝**：
1. 在 `packages/kernel/test/helpers/runtime-fixture.ts` 增加 `withTempStore(fn)` 与 `makeSkillFixtureDir(root, id, skillMd, refs?)` 夹具：
   - 收薄 `packages/kernel/test/store.test.ts`（替换 28 处重复 `mkdtemp`/`HelmxDatabase`/`HelmxStore`/`finally` 脚手架）；
   - 收薄 `packages/kernel/test/scoped-skills.test.ts`（替换 30 处重复目录与 `SKILL.md` 写入脚手架）。
2. 在 `packages/kernel/test/helpers/plugins-fixture.ts` 增加 `createTestPluginHost(overrides?)` 与 `makeTestPlugin(id, definePlugin)`：
   - 收薄 `plugin-subregistries.test.ts`、`plugins-contract.test.ts`、`plugins-lifecycle.test.ts`、`plugin-dependencies.test.ts` 中重复的 `PluginHost` / backend stub 脚手架。
3. 表驱动化重复负例矩阵（用 `it.each` / `test.each` 保留 100% 原用例输入与断言）：
   - `packages/kernel/test/runtime-tool-registry.test.ts`：`guardToolExecutionResult` / `pluginToolResult` 非法字段、原型键、accessor、非枚举键、超限 `presentationMeta` 矩阵；
   - `packages/kernel/test/tools.test.ts`：共用 `makeToolDeps` 夹具 + 非法路径/编辑参数/artifact 错误矩阵；
   - `packages/kernel/test/target-platform-paths.test.ts` 与 `packages/kernel/test/env-paths.test.ts`：POSIX / Windows / UNC 路径矩阵表；
   - `packages/kernel/test/core-actions.test.ts`：自毁禁令 `409 self_mutation_forbidden` 动作矩阵、CAS `expectedStateSeq` `409 state_seq_conflict` 矩阵与非法入参 400 矩阵（完整保留真实 `KernelRuntime.open` 集成校验）。

Run:
```bash
node scripts/run-tests.mjs \
  packages/kernel/test/runtime-tool-registry.test.ts \
  packages/kernel/test/tools.test.ts \
  packages/kernel/test/store.test.ts \
  packages/kernel/test/scoped-skills.test.ts \
  packages/kernel/test/core-actions.test.ts \
  packages/kernel/test/plugin-subregistries.test.ts \
  packages/kernel/test/plugins-contract.test.ts \
  packages/kernel/test/plugins-lifecycle.test.ts \
  packages/kernel/test/plugin-dependencies.test.ts \
  packages/kernel/test/target-platform-paths.test.ts \
  packages/kernel/test/env-paths.test.ts
```
Expected: 11 个测试文件全部 PASS。

- [ ] **Step 4: 表驱动与夹具收敛 `env-io` / `node` / `plugin-build` 高重复单测（~-2,075L）**

1. `packages/env-io/test/update/update-engine.test.ts`：抽取 `makeUpdateFixture(t)` 与模拟 registry/tarball 构造辅助，将 SemVer / dist-tag / 路径逃逸拒收用例表驱动化。
2. `packages/node/test/node-upgrade-rpc.test.ts` 与 `packages/node/test/node-cli-review.test.ts`：将 `assertUpgradeCheckInput` / `assertUpgradeRpcInput` / `assertUpgradeCommit` 逐字段负例和 CLI 参数校验矩阵表驱动化。
3. `packages/plugin-build/test/plugin-package-manager.test.ts`：复用 `makeFixturePlugin` / `makeManager` 辅助，并将越界/自安装/重复来源拦截向量表驱动化（`client-containment.test.ts` 属安全红线套件，原样不动）。

Run:
```bash
node scripts/run-tests.mjs \
  packages/env-io/test/update/update-engine.test.ts \
  packages/node/test/node-upgrade-rpc.test.ts \
  packages/node/test/node-cli-review.test.ts \
  packages/plugin-build/test/plugin-package-manager.test.ts
```
Expected: 4 个测试文件全部 PASS。

- [ ] **Step 5: 提交测试收薄并执行全量 SP-4 验收门禁**

```bash
git add packages/hub-http/test/ packages/kernel/test/ packages/env-io/test/ packages/node/test/ packages/plugin-build/test/
git commit -m "test(sp4): 抽取后端共享测试夹具并表驱动收敛重复边界用例"
```

执行全量前台验收（严禁丢后台，单次前台跑通）：
```bash
HELMX_CLEAN_DIST=1 pnpm verify
```
并专项复核全部不可触碰基线与不变量：
```bash
node scripts/run-tests.mjs \
  packages/hub/test/capability-baseline.integration.test.ts \
  packages/cli/test/scripts/cli-plugin-sdk-types.test.ts \
  packages/web/test/protocol-persistence-baseline.test.ts \
  packages/kernel/test/package-boundaries.test.ts
git diff --stat main..HEAD -- \
  packages/plugin-build/src/plugin-ui-hygiene.ts \
  packages/plugin-build/src/plugin-css-scope.ts \
  packages/hub/test/fixtures/capability-baseline.json \
  packages/hub-http/src/sse.ts \
  packages/hub-http/src/core-operation-router.ts \
  packages/kernel/src/platform-ports.ts \
  packages/kernel/src/runtime/core-skills/
git diff --shortstat main..HEAD
```
Expected:
- `HELMX_CLEAN_DIST=1 pnpm verify` 退出码 `0`（0 lint warning/error、0 hygiene 违规、0 typecheck 错误、全部测试文件通过）；
- 4 个基线锁测试文件 100% PASS；
- 不可触碰文件列表 `git diff --stat` 为空（0 行改动）；
- 如实记录 `git diff --shortstat main..HEAD` 实测净减重行数后一步快进合回 `main`。
