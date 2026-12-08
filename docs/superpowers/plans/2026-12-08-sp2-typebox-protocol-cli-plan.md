# SP-2: TypeBox 单真源、Protocol 强类型前端 Client 与 CLI 去镜像实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 在严格保持 16 包单向依赖与零 `typebox` 泄露至浏览器/插件离线 `.d.ts` 快照的前提下，落地零依赖纯 TS `s.*` Schema Builder + `Infer<T>`、统一服务端 TypeBox 编译诊断缓存、浏览器安全强类型 `createCoreRpcClient`，全量迁移 ~403 份插件与核心手写 JSON Schema 并去镜像 CLI 校验与表格输出，使 SP-1 基线快照零缺失且 `HELMX_CLEAN_DIST=1 pnpm verify` 全绿。

**Architecture:** 契约层按“浏览器纯 JS/TS 声明 + 服务端 TypeBox JIT 编译”双轨解耦：① `@helmx/protocol/browser` 导出零依赖 `s.*` Schema Builder（运行时生成 100% 原始标准 JSON Schema 对象，编译期经 `Infer<typeof S>` 推导 TS 类型且 `.d.ts` 零 `typebox` 引用）、轻量无 Schema 的 `CORE_HTTP_ROUTES` 路由表与 `createCoreRpcClient`（供 SP-5 直接替换 932 行 `web/src/lib/api.ts`）以及跨端共享字段规则 `core-input-rules.ts`；② `@helmx/protocol`（仅服务端入口）统一封装 `compileValidator` / `formatValidationIssues` / `findIssueByPathPrefix` / `parseOrThrow` 与 `ACTION_SPEC_SCHEMAS` / `EVENT_PAYLOAD_SCHEMAS`，彻底收薄 `kernel` 五大校验器；③ 21 个内置插件与 `CORE_OPERATIONS` 全量切换至 `s.*` + `Infer<T>`；④ `packages/cli` 保持既有 `from-operations.ts` + `schema-flags.ts`（禁引入 Commander），下沉跨字段互斥校验并统一声明式表格渲染，不动 `generate-sdk-types.mjs` 的离线 `.d.ts` CAS 快照器。

**Tech Stack:** Node.js `>=24.12.0`、`pnpm@12.16.1`、TypeScript 5.x（`strict: true`, `noUncheckedIndexedAccess: true`, 零 `any` 与零 `@ts-*` 抑制）、既有 `typebox@^1.0.0`（严格限于 `@helmx/protocol` 服务端与 `@helmx/kernel`）、Vitest（前置 SP-1 已合入 `main`）。

## Global Constraints

- **前提假设（SP-1 已合入 `main`）**：测试均采用 Vitest 原生契约（`import { describe, test } from 'vitest'` + `import assert from 'node:assert/strict'`，无 `{ timeout: 60_000 }`），执行统一走 `node scripts/run-tests.mjs <file...>` 与 `pnpm test:unit` / `test:integration` / `verify`。
- **Worktree 隔离铁律**：严禁在主仓 `/root/code/helm` 直接改代码，严禁使用 `/tmp`；若宿主未分配受管 worktree，必须在 `/root/code/helm-worktrees/feat-sp2-typebox`（分支 `feat/sp2-typebox`）中实施。
- **零 `typebox` 泄露红线（浏览器与离线 `.d.ts`）**：`packages/protocol/src/browser.ts` 传递闭合集严禁直接或间接引入 `typebox` / `typebox/compile` / `request-schemas.ts` / `ui-schemas.ts` / `plugin.ts`（含 `import type`，由 `packages/kernel/test/package-boundaries.test.ts` 硬拦截）；`@helmx/protocol/browser` 与 `@helmx/protocol` 运行时导出集合必须同步登记至 `packages/protocol/test/browser-boundary.test.ts`；独立外部插件离线类型检查 `packages/cli/test/scripts/cli-plugin-sdk-types.test.ts` 必须保持零 `node_modules` 全绿。
- **16 包单向依赖与零特权红线**：不引入 Hono、不引入 Commander、不新增任何生产运行时依赖；内置与外部插件严格同轨（均通过 `@helmx/protocol` 的 `s.*` 声明 Schema，`plugin-build` 客户端独立编译与 `client-containment` 保持 100% 一致）。
- **零 `any` 与零兼容层**：`packages/*/src` 严禁显式 `any` 或 `@ts-ignore` / `@ts-expect-error` / `@ts-nocheck`；不保留旧手写 JSON Schema 副本或重复手工 `interface` 镜像；所有插件 Schema `description` 保持纯英文执行文案（通过 `packages/plugins/test/plugin-display-metadata.test.ts`）。
- **不动 `generate-sdk-types.mjs` CAS 快照器**：`packages/cli/scripts/generate-sdk-types.mjs`（1,333 行）负责离线 `.d.ts` 生成、React/Radix 最小 shim 与内容哈希 CAS 缓存，不属于重复 JSON Schema，SP-2 不得阉割其核心逻辑（仅在需要时核验 `cli-plugin-sdk-types.test.ts` 全绿）。
- **提交规范**：使用中文 Conventional Commits，严禁附加 `Co-Authored-By`。

---

## File Structure & Honest LOC Budget

### 新建文件
- `packages/protocol/src/schema-builder.ts`（~130L，浏览器安全）：零依赖纯 TS JSON Schema 构建器 `s.*`（`string` / `integer` / `number` / `boolean` / `null` / `literal` / `enum` / `array` / `object` / `record` / `union` / `nullable` / `unknown` / `anyObject` / `optional` / `extend`）、`Infer<S>` 与共享基元 `SCHEMA_PRIMITIVES`。
- `packages/protocol/src/action-schemas.ts`（~105L，仅服务端）：`ACTION_SPEC_SCHEMAS`（TypeBox 单真源，覆盖 `cliConfig`、`cliPositional`、`cliDefaultCwd`、`cliJsonFileFields`、`cliResultExtract`、`exposeAsTool`、`actionMeta`）。
- `packages/protocol/src/event-schemas.ts`（~155L，仅服务端）：`EVENT_PAYLOAD_SCHEMAS`（统一承接 15 个内核事件 TypeBox Schema，含 `AskField` 判别联合与共享基元）。
- `packages/protocol/src/core-rpc-routes.ts`（~245L，浏览器安全）：无 Schema、零 `typebox` 的全量 78 条 `CORE_HTTP_ROUTES` 路由描述表与纯 TS `CoreRpcContract` 输入/输出类型映射。
- `packages/protocol/src/core-rpc-client.ts`（~105L，浏览器安全）：零依赖强类型前端 RPC 客户端 `createCoreRpcClient` 与 `CoreRpcError`（涵盖 Auth token snapshot、401 `onUnauthorized`、path `:param` 编码、query 别名映射、`bodyMode`、二进制 `requestRaw` 与 `invokeAction`，供 SP-5 直接替掉 932 行 `web/src/lib/api.ts`）。
- `packages/protocol/src/core-input-rules.ts`（~115L，浏览器安全）：CLI / Kernel / Hub-HTTP 共享的跨字段语义校验（`validateConversationListFilter`、`validateConversationGetPagination`、`validateConversationRuntimeModelInput`、`FORWARD_ID_PATTERN` / `isValidForwardId`）。
- `packages/protocol/test/schema-builder.test.ts`（~110L）：`s.*` 运行时纯 JSON Schema、WeakSet `optional` 零键污染、`Infer<T>` 类型锁与 `compileValidator` 诊断单测。
- `packages/protocol/test/core-rpc-client.test.ts`（~150L）：`createCoreRpcClient` 路径插值、query 别名、`bodyMode`、401 epoch 回调、`CoreRpcError` 与 `AbortSignal` 单测。

### 修改文件
- `packages/protocol/src/schema.ts`（269L → ~335L）：基于既有 `compiledCache` + `structuralCache` 导出 `compileValidator`、`checkSchema`、`formatValidationIssues`、`findIssueByPathPrefix`、`parseOrThrow` 与 `ValidationIssue`。
- `packages/protocol/src/tool-presentation.ts`（358L → ~285L）：用 `s.*` + `Infer<T>` 统一内置工具展示 Schema 与 TS 接口。
- `packages/protocol/src/browser.ts` & `packages/protocol/src/index.ts` & `packages/protocol/test/browser-boundary.test.ts`：按浏览器/服务端严格分层导出新符号并锁定导出清单。
- `packages/protocol/src/core-ops/{types,index,asks,auth,conversations,models,nodes,omnibox,plugins,profiles,skills,templates}.ts`（2,700L → ~2,340L）：路由字段直接复用 `CORE_HTTP_ROUTES[key]`，内联手写 JSON Schema 迁至 `s.*`，`index.ts` 增加 `CORE_HTTP_ROUTES` 全覆盖编译期锁。
- `packages/kernel/src/plugins/ui-spec-validators.ts`（813L → ~340L）：用 `compileValidator` + 声明式路径诊断表替换 10 处 `Compile(...)` 与 ~350 行手工 `instancePath.startsWith` 分支。
- `packages/kernel/src/plugins/action-validation.ts`（766L → ~350L）：用 `ACTION_SPEC_SCHEMAS` + `compileValidator` 替换 ~380 行手工 `isPlainObject` / `typeof` 形状守卫。
- `packages/kernel/src/runtime/event-validation.ts`（800L → ~310L）& `packages/kernel/src/shared/conversation-shape.ts`（57L → ~30L）& `packages/kernel/src/shared/request-validation.ts`（586L → ~470L）：消费 `@helmx/protocol` 统一校验缓存与 `EVENT_PAYLOAD_SCHEMAS` / `core-input-rules.ts`。
- `packages/hub-http/src/core-operation-router.ts`：复用 `@helmx/protocol` 的 `FORWARD_ID_PATTERN`（删去本地重复正则）。
- `packages/plugins/src/` 全部 21 个内置插件的契约与动作 Schema 文件（29 个 `.ts` 文件）：全量迁移至 `s.*` + `Infer<T>`，删除重复手工 `interface` 与多余边界 `typeof` 守卫。
- `packages/cli/src/output.ts`、`packages/cli/src/commands/from-operations.ts` 与 `packages/cli/src/commands/{conversations-crud,conversations,nodes,asks,profiles,models,templates,plugins,artifacts}.ts`：接入自动前置 Schema 校验、`core-input-rules.ts` 与 `formatTableHuman<T>` 声明式表格辅助，消除客户端镜像 `validateInput` 与重复表格/响应守卫。
- `packages/kernel/test/{ui-spec-validators,event-validation,ui-registry-contracts}.test.ts` 与 `packages/plugins/test/contracts.test.ts`：将冗长白盒字段单测收敛为等价表驱动边界测试。

### 诚实减重预算（基于 2026-12-08 源码实测）

> 说明：总体设计文档早期对 SP-2 粗估 `-18k~22k`，源码深查后确认三项客观基线差异：① `request-schemas.ts` / `ui-schemas.ts` / `conversation-schemas.ts` 现状已采用 TypeBox；② `packages/cli/scripts/generate-sdk-types.mjs`（1,333 行）是离线 `.d.ts` CAS 快照打包器而非重复 Schema，按架构复核决议保持不动；③ `packages/web/src/lib/api.ts`（-932 行）的删除归属 SP-5，SP-2 在 `@helmx/protocol/browser` 交付其零依赖替代品 `createCoreRpcClient`。以下为 SP-2 各任务实打实的净增减行预算：

| 任务 | 范围 | 生产源码净变化 | 测试净变化 | 关键交付 |
| --- | --- | ---: | ---: | --- |
| Task 1 | `protocol` `schema-builder.ts` + `schema.ts` + `tool-presentation.ts` | +130L | +120L | 零依赖 `s.*` + `Infer<T>`、统一编译诊断缓存 |
| Task 2 | `kernel` 5 大校验器 + `protocol` `action/event-schemas.ts` | **-1,260L** | 0L | 砍 50%+ 手工守卫与 `Compile` 重复样板 |
| Task 3 | `protocol/browser` `CORE_HTTP_ROUTES` + `createCoreRpcClient` + `core-ops` | **-10L** | +150L | 路由单真源 + 直接解锁 SP-5 删 932L `web/api.ts` |
| Task 4 | 插件三巨头（`terminal` / `notes` / `workflow` / `contracts.ts`） | **-2,520L** | 0L | 160+ 原始 Schema 与重复接口合一 |
| Task 5 | 高密度 7 插件（`memory` / `tiers` / `worktree` / `btw` / `triggers` / `magpie` / `port-forward`） | **-1,350L** | 0L | ~110 原始 Schema 迁至 `s.*` + `Infer<T>` |
| Task 6 | 其余 11 插件（`mentions` / `context-receipt` / `git-diff` / `plan` / `steps` / `changes` / `title` / `swarm` / `skill-kits`） | **-950L** | 0L | 全仓插件手写 Action/Tool JSON Schema 清零 |
| Task 7 | `cli` 去镜像 + `protocol/core-input-rules.ts` + `hub-http` 去重 | **-480L** | +60L | 删除客户端 `validateInput` 镜像与表格样板 |
| Task 8 | 白盒单测表驱动收薄 + 基线锁与 `pnpm verify` 验收 | 0L | **-1,800L~-2,500L** | SP-1 基线零漂移 + 干净合入 `main` |
| **合计** | **SP-2 实测净减重** | **~-6,440L**（+ 解锁 SP-5 `-932L`） | **~-1,500L~-2,200L** | 16 包零破壁、`typebox` 零入浏览器 |

---

### Task 1: `@helmx/protocol` 零依赖 `s.*` Schema Builder 与统一 TypeBox 编译诊断缓存

**Files:**
- Create: `packages/protocol/src/schema-builder.ts`
- Modify: `packages/protocol/src/schema.ts`
- Modify: `packages/protocol/src/tool-presentation.ts`
- Modify: `packages/protocol/src/browser.ts`
- Modify: `packages/protocol/src/index.ts`
- Modify: `packages/protocol/test/browser-boundary.test.ts`
- Test: `packages/protocol/test/schema-builder.test.ts`

**Interfaces:**
- Consumes: `JsonSchema` from `packages/protocol/src/plugin-dto.ts`, `HelmxError` from `packages/protocol/src/error.ts`, `NODE_ID_PATTERN` from `packages/protocol/src/agent-exec.ts`
- Produces:
  - Browser-safe (`@helmx/protocol/browser` & `@helmx/protocol`):
    - `export type Schema<T = unknown>`
    - `export type OptionalSchema<T = unknown>`
    - `export type Infer<S>`
    - `export const s`: `{ string, integer, number, boolean, null, literal, enum, array, object, record, union, nullable, unknown, anyObject, optional, extend }`
    - `export const SCHEMA_PRIMITIVES`: `{ nonEmptyString, nonWhitespaceString, safePositiveInt, safeNonNegativeInt, idString, nodeIdString, emptyObject, okOutput }`
  - Server-only (`@helmx/protocol` ONLY):
    - `export interface ValidationIssue { instancePath?: string; message?: string; keyword?: string; params?: Record<string, unknown> }`
    - `export interface CompiledSchemaValidator<T = unknown> { check(value: unknown): value is T; errors(value: unknown): ValidationIssue[]; parse(value: unknown, message: string, code?: string, status?: number, extraDetails?: Record<string, unknown>): T }`
    - `export function compileValidator<T = unknown>(schema: Schema<T> | JsonSchema | TSchema): CompiledSchemaValidator<T>`
    - `export function checkSchema<T = unknown>(schema: Schema<T> | JsonSchema | TSchema, value: unknown): value is T`
    - `export function formatValidationIssues(errors: readonly ValidationIssue[] | null | undefined, maxIssues?: number): string`
    - `export function findIssueByPathPrefix(errors: readonly ValidationIssue[], prefixes: readonly string[]): ValidationIssue | undefined`
    - `export function parseOrThrow<T = unknown>(schema: Schema<T> | JsonSchema | TSchema, value: unknown, message: string, code?: string, status?: number, extraDetails?: Record<string, unknown>): T`

- [ ] **Step 1: 核验隔离 Worktree 并完成首轮构建**

Run:
```bash
pwd && git worktree list --porcelain
```
若当前位于主仓 `/root/code/helm`，创建并进入独立 worktree（后续全部步骤在该 worktree 执行）：
```bash
git worktree add -b feat/sp2-typebox /root/code/helm-worktrees/feat-sp2-typebox main
cd /root/code/helm-worktrees/feat-sp2-typebox
pnpm install --prefer-offline && pnpm build
```
Expected: `pnpm build` 退出码 `0`。

- [ ] **Step 2: 编写失败测试 `packages/protocol/test/schema-builder.test.ts`**

Create `packages/protocol/test/schema-builder.test.ts`:
```ts
import assert from 'node:assert/strict'
import { describe, test } from 'vitest'
import { s, SCHEMA_PRIMITIVES, type Infer } from '../src/browser.js'
import {
  assertSchemaCompilable,
  checkSchema,
  compileValidator,
  findIssueByPathPrefix,
  formatValidationIssues,
  HelmxError,
  parseOrThrow,
} from '../src/index.js'

describe('s.* zero-dep pure-TS JSON Schema builder & Infer<S>', () => {
  test('emits pure symbol-free standard JSON Schema objects with accurate required arrays', () => {
    const UserInput = s.object({
      id: SCHEMA_PRIMITIVES.idString,
      name: s.string({ minLength: 1, maxLength: 80, description: 'Display name' }),
      role: s.enum(['admin', 'member'] as const, { description: 'Role' }),
      retries: s.optional(s.integer({ minimum: 0, maximum: 5 })),
      tags: s.optional(s.array(s.string({ minLength: 1 }))),
      exitCode: s.optional(s.nullable(s.integer())),
      meta: s.optional(s.record(s.string())),
    })

    type ExpectedUser = {
      id: string
      name: string
      role: 'admin' | 'member'
      retries?: number
      tags?: string[]
      exitCode?: number | null
      meta?: Record<string, string>
    }
    type AssertExact<A, B> = [A] extends [B] ? ([B] extends [A] ? true : never) : never
    const _exact: AssertExact<Infer<typeof UserInput>, ExpectedUser> = true
    assert.equal(_exact, true)

    assert.deepEqual(UserInput, {
      type: 'object',
      properties: {
        id: { type: 'string', pattern: '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$' },
        name: { type: 'string', minLength: 1, maxLength: 80, description: 'Display name' },
        role: { type: 'string', enum: ['admin', 'member'], description: 'Role' },
        retries: { type: 'integer', minimum: 0, maximum: 5 },
        tags: { type: 'array', items: { type: 'string', minLength: 1 } },
        exitCode: { anyOf: [{ type: 'integer' }, { type: 'null' }] },
        meta: { type: 'object', additionalProperties: { type: 'string' } },
      },
      required: ['id', 'name', 'role'],
      additionalProperties: false,
    })
    assert.equal(Object.getOwnPropertySymbols(UserInput).length, 0)
    assertSchemaCompilable(UserInput)
  })

  test('s.extend merges properties and required keys while preserving strictness', () => {
    const Base = s.object({ id: s.string({ minLength: 1 }), note: s.optional(s.string()) })
    const Extended = s.extend(Base, { force: s.optional(s.boolean()), count: s.integer({ minimum: 1 }) })

    assert.deepEqual(Extended.required, ['id', 'count'])
    assert.equal(Extended.additionalProperties, false)
    assert.equal(checkSchema(Extended, { id: 'a', count: 2 }), true)
    assert.equal(checkSchema(Extended, { id: 'a', count: 2, extra: 1 }), false)
  })

  test('compileValidator, findIssueByPathPrefix, formatValidationIssues, and parseOrThrow work end-to-end', () => {
    const Payload = s.object({
      target: s.string({ minLength: 1 }),
      limit: s.optional(s.integer({ minimum: 1, maximum: 50 })),
    })
    const validator = compileValidator(Payload)
    assert.equal(validator, compileValidator(Payload), 'WeakMap cache returns identical compiled validator')

    const ok = parseOrThrow(Payload, { target: 'main', limit: 10 }, 'payload')
    assert.deepEqual(ok, { target: 'main', limit: 10 })

    const errs = validator.errors({ target: '', limit: 99 })
    assert.equal(findIssueByPathPrefix(errs, ['/limit', '/target'])?.instancePath, '/limit')
    assert.match(formatValidationIssues(errs), /\/target|\/limit/)

    assert.throws(
      () => validator.parse({ target: '' }, 'invalid payload', 'custom_code', 422),
      (err: unknown) => err instanceof HelmxError && err.code === 'custom_code' && err.status === 422,
    )
  })
})
```

- [ ] **Step 3: 运行测试确认失败**

Run:
```bash
node scripts/run-tests.mjs packages/protocol/test/schema-builder.test.ts
```
Expected: FAIL（`s`, `SCHEMA_PRIMITIVES`, `compileValidator`, `checkSchema`, `findIssueByPathPrefix`, `formatValidationIssues`, `parseOrThrow` 尚未导出）。

- [ ] **Step 4: 实现 `packages/protocol/src/schema-builder.ts`（零依赖、浏览器安全、零 `any`）**

Create `packages/protocol/src/schema-builder.ts`:
```ts
/**
 * Zero-dependency pure-TS JSON Schema builder with static type inference (`Infer<typeof S>`).
 *
 * Browser-safe (`@helmx/protocol/browser` & `@helmx/protocol`):
 * - Zero `typebox`, zero `node:*`, zero runtime overhead (<1 KB);
 * - Returns plain, symbol-free standard JSON Schema objects directly consumable by
 *   TypeBox JIT `compileValidator`/`validateOrThrow`, LLM tool catalogs, CLI `schema-flags`,
 *   and plugin browser bundles (`client-containment` safe);
 * - Uses module-private `WeakSet` tracking for `s.optional(...)` so emitted schemas carry
 *   zero non-standard properties or symbols.
 */
import { NODE_ID_PATTERN } from './agent-exec.js'
import type { JsonSchema } from './plugin-contract-types.js'

declare const SCHEMA_TYPE: unique symbol
declare const SCHEMA_OPTIONAL: unique symbol

/** Phantom-typed JSON Schema (assignable to `JsonSchema`, zero runtime brand keys). */
export type Schema<T = unknown> = JsonSchema & { readonly [SCHEMA_TYPE]: () => T }

/** Optional property marker inside `s.object(...)` / `s.extend(...)`. */
export type OptionalSchema<T = unknown> = Schema<T> & { readonly [SCHEMA_OPTIONAL]: true }

/** Extract the static TypeScript type from a `Schema<T>` (pure TS, zero `typebox` import in `.d.ts`). */
export type Infer<S> = S extends Schema<infer T> ? T : never

type SchemaProperties = Record<string, Schema<unknown>>

type Expand<T> = { [K in keyof T]: T[K] }

type ObjectInfer<P extends SchemaProperties> = Expand<
  { [K in keyof P as P[K] extends OptionalSchema<unknown> ? never : K]: Infer<P[K]> } & {
    [K in keyof P as P[K] extends OptionalSchema<unknown> ? K : never]?: Infer<P[K]>
  }
>

export interface SchemaMeta {
  readonly description?: string
  readonly title?: string
  readonly default?: unknown
}

export interface StringSchemaOptions extends SchemaMeta {
  readonly minLength?: number
  readonly maxLength?: number
  readonly pattern?: string | RegExp
  readonly format?: string
}

export interface NumberSchemaOptions extends SchemaMeta {
  readonly minimum?: number
  readonly maximum?: number
  readonly exclusiveMinimum?: number
  readonly exclusiveMaximum?: number
  readonly multipleOf?: number
}

export interface ArraySchemaOptions extends SchemaMeta {
  readonly minItems?: number
  readonly maxItems?: number
  readonly uniqueItems?: boolean
}

export interface ObjectSchemaOptions extends SchemaMeta {
  readonly additionalProperties?: boolean | JsonSchema
  readonly minProperties?: number
  readonly maxProperties?: number
  readonly oneOf?: readonly JsonSchema[]
  readonly anyOf?: readonly JsonSchema[]
  readonly allOf?: readonly JsonSchema[]
  readonly not?: JsonSchema
}

export interface RecordSchemaOptions extends SchemaMeta {
  readonly minProperties?: number
  readonly maxProperties?: number
  readonly propertyNames?: JsonSchema
}

const optionalRegistry = new WeakSet<object>()

function asSchema<T>(raw: JsonSchema): Schema<T> {
  return raw as Schema<T>
}

function withMeta<T>(base: JsonSchema, meta?: SchemaMeta): Schema<T> {
  return asSchema<T>(meta ? { ...base, ...meta } : base)
}

function buildObjectSchema(
  properties: Record<string, JsonSchema>,
  required: string[],
  opts?: ObjectSchemaOptions,
): JsonSchema {
  const { additionalProperties = false, ...rest } = opts ?? {}
  return {
    type: 'object',
    properties,
    ...(required.length > 0 ? { required } : {}),
    additionalProperties,
    ...rest,
  }
}

export const s = {
  string(opts?: StringSchemaOptions): Schema<string> {
    if (!opts) return asSchema<string>({ type: 'string' })
    const { pattern, ...rest } = opts
    return asSchema<string>({
      type: 'string',
      ...rest,
      ...(pattern !== undefined ? { pattern: typeof pattern === 'string' ? pattern : pattern.source } : {}),
    })
  },

  integer(opts?: NumberSchemaOptions): Schema<number> {
    return asSchema<number>(opts ? { type: 'integer', ...opts } : { type: 'integer' })
  },

  number(opts?: NumberSchemaOptions): Schema<number> {
    return asSchema<number>(opts ? { type: 'number', ...opts } : { type: 'number' })
  },

  boolean(opts?: SchemaMeta): Schema<boolean> {
    return withMeta<boolean>({ type: 'boolean' }, opts)
  },

  null(opts?: SchemaMeta): Schema<null> {
    return withMeta<null>({ type: 'null' }, opts)
  },

  literal<const T extends string | number | boolean>(value: T, opts?: SchemaMeta): Schema<T> {
    const type = typeof value === 'boolean' ? 'boolean' : typeof value === 'number' ? 'number' : 'string'
    return withMeta<T>({ type, const: value }, opts)
  },

  enum<const T extends readonly (string | number)[]>(values: T, opts?: SchemaMeta): Schema<T[number]> {
    const type = typeof values[0] === 'number' ? 'number' : 'string'
    return withMeta<T[number]>({ type, enum: [...values] }, opts)
  },

  array<T extends Schema<unknown>>(items: T, opts?: ArraySchemaOptions): Schema<Infer<T>[]> {
    return asSchema<Infer<T>[]>(opts ? { type: 'array', items, ...opts } : { type: 'array', items })
  },

  record<V extends Schema<unknown>>(
    additionalProperties: V,
    opts?: RecordSchemaOptions,
  ): Schema<Record<string, Infer<V>>> {
    return asSchema<Record<string, Infer<V>>>(
      opts ? { type: 'object', additionalProperties, ...opts } : { type: 'object', additionalProperties },
    )
  },

  union<const T extends readonly Schema<unknown>[]>(anyOf: T, opts?: SchemaMeta): Schema<Infer<T[number]>> {
    return withMeta<Infer<T[number]>>({ anyOf: [...anyOf] }, opts)
  },

  nullable<T extends Schema<unknown>>(inner: T, opts?: SchemaMeta): Schema<Infer<T> | null> {
    return withMeta<Infer<T> | null>({ anyOf: [inner, { type: 'null' }] }, opts)
  },

  unknown(opts?: SchemaMeta): Schema<unknown> {
    return withMeta<unknown>({}, opts)
  },

  anyObject(opts?: ObjectSchemaOptions): Schema<Record<string, unknown>> {
    return asSchema<Record<string, unknown>>(opts ? { type: 'object', ...opts } : { type: 'object' })
  },

  optional<T extends Schema<unknown>>(inner: T): OptionalSchema<Infer<T>> {
    const clone: JsonSchema = { ...inner }
    optionalRegistry.add(clone)
    return clone as unknown as OptionalSchema<Infer<T>>
  },

  object<P extends SchemaProperties>(properties: P, opts?: ObjectSchemaOptions): Schema<ObjectInfer<P>> {
    const required: string[] = []
    const cleanProps: Record<string, JsonSchema> = {}
    for (const [key, propSchema] of Object.entries(properties)) {
      cleanProps[key] = propSchema
      if (!optionalRegistry.has(propSchema)) required.push(key)
    }
    return asSchema<ObjectInfer<P>>(buildObjectSchema(cleanProps, required, opts))
  },

  extend<B extends Schema<Record<string, unknown>>, E extends SchemaProperties>(
    base: B,
    extra: E,
    opts?: ObjectSchemaOptions,
  ): Schema<Expand<Omit<Infer<B>, keyof E> & ObjectInfer<E>>> {
    const baseProps = (base['properties'] ?? {}) as Record<string, JsonSchema>
    const baseRequired = Array.isArray(base['required']) ? (base['required'] as string[]) : []
    const requiredSet = new Set<string>(baseRequired)
    const mergedProps: Record<string, JsonSchema> = { ...baseProps }
    for (const [key, propSchema] of Object.entries(extra)) {
      mergedProps[key] = propSchema
      if (optionalRegistry.has(propSchema)) requiredSet.delete(key)
      else requiredSet.add(key)
    }
    const mergedOpts: ObjectSchemaOptions = {
      ...(base['additionalProperties'] !== undefined
        ? { additionalProperties: base['additionalProperties'] as boolean | JsonSchema }
        : {}),
      ...(base['oneOf'] !== undefined ? { oneOf: base['oneOf'] as readonly JsonSchema[] } : {}),
      ...(base['anyOf'] !== undefined ? { anyOf: base['anyOf'] as readonly JsonSchema[] } : {}),
      ...(base['allOf'] !== undefined ? { allOf: base['allOf'] as readonly JsonSchema[] } : {}),
      ...(base['not'] !== undefined ? { not: base['not'] as JsonSchema } : {}),
      ...(opts ?? {}),
    }
    return asSchema<Expand<Omit<Infer<B>, keyof E> & ObjectInfer<E>>>(
      buildObjectSchema(mergedProps, [...requiredSet], mergedOpts),
    )
  },
} as const

/** Common protocol-grade JSON Schema primitives reusable across browser, core-ops, and plugins. */
export const SCHEMA_PRIMITIVES = Object.freeze({
  nonEmptyString: s.string({ minLength: 1 }),
  nonWhitespaceString: s.string({ pattern: /\S/ }),
  safePositiveInt: s.integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }),
  safeNonNegativeInt: s.integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }),
  idString: s.string({ pattern: '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$' }),
  nodeIdString: s.string({ pattern: NODE_ID_PATTERN }),
  emptyObject: s.object({}),
  okOutput: s.object({ ok: s.boolean() }),
})
```

- [ ] **Step 5: 增强 `packages/protocol/src/schema.ts` 并迁薄 `packages/protocol/src/tool-presentation.ts`**

1. 修改 `packages/protocol/src/schema.ts`：
   - 将内部 `ValidationIssue` 与 `CompiledValidator` 导出为公共契约：
     ```ts
     export interface ValidationIssue {
       instancePath?: string
       message?: string
       keyword?: string
       params?: Record<string, unknown>
     }

     export interface CompiledSchemaValidator<T = unknown> {
       check(value: unknown): value is T
       errors(value: unknown): ValidationIssue[]
       parse(
         value: unknown,
         message: string,
         code?: string,
         status?: number,
         extraDetails?: Record<string, unknown>,
       ): T
     }
     ```
   - 导出 `compileValidator`、`checkSchema`、`formatValidationIssues`、`findIssueByPathPrefix`、`parseOrThrow`（复用现有 `compile` 的 `WeakMap` + `structuralCache` 缓存与 `formatErrors`）：
     ```ts
     const publicValidatorCache = new WeakMap<CompiledValidator, CompiledSchemaValidator<unknown>>()

     export function formatValidationIssues(
       errors: readonly ValidationIssue[] | null | undefined,
       maxIssues = 5,
     ): string {
       if (errors === null || errors === undefined || errors.length === 0) return 'Unknown validation error'
       return errors
         .slice(0, maxIssues)
         .map((e) => `${e.instancePath || '(root)'} ${e.message ?? ''}`.trim())
         .join('; ')
     }

     export function findIssueByPathPrefix(
       errors: readonly ValidationIssue[],
       prefixes: readonly string[],
     ): ValidationIssue | undefined {
       for (const prefix of prefixes) {
         const match = errors.find(
           (e) => e.instancePath === prefix || (e.instancePath?.startsWith(`${prefix}/`) ?? false),
         )
         if (match) return match
       }
       return errors[0]
     }

     export function compileValidator<T = unknown>(
       schema: Schema<T> | JsonSchema | TSchema,
     ): CompiledSchemaValidator<T> {
       const compiled = compile(schema as JsonSchema | TSchema)
       const cached = publicValidatorCache.get(compiled)
       if (cached) return cached as CompiledSchemaValidator<T>
       const wrapped: CompiledSchemaValidator<T> = {
         check: (value): value is T => compiled.check(value),
         errors: (value) => compiled.errors(value),
         parse(value, message, code = 'validation_error', status = 400, extraDetails) {
           if (!compiled.check(value)) {
             const issues = compiled.errors(value)
             throw new HelmxError(code, `${message}: ${formatValidationIssues(issues)}`, status, {
               ...(extraDetails ?? {}),
               errors: issues,
             })
           }
           return value as T
         },
       }
       publicValidatorCache.set(compiled, wrapped)
       return wrapped
     }

     export function checkSchema<T = unknown>(
       schema: Schema<T> | JsonSchema | TSchema,
       value: unknown,
     ): value is T {
       return compileValidator<T>(schema).check(value)
     }

     export function parseOrThrow<T = unknown>(
       schema: Schema<T> | JsonSchema | TSchema,
       value: unknown,
       message: string,
       code = 'validation_error',
       status = 400,
       extraDetails?: Record<string, unknown>,
     ): T {
       return compileValidator<T>(schema).parse(value, message, code, status, extraDetails)
     }
     ```
     （`publicValidatorCache = new WeakMap<CompiledValidator, CompiledSchemaValidator<unknown>>()`，确保同一 schema 多次 `compileValidator(S)` 返回同一引用；保留现有 `validateOrThrow` 内部直接委托 `compileValidator(schema).parse(...)` 并保持对非合法 schema 的 `invalidSchemaError` 异常透传。）
2. 修改 `packages/protocol/src/tool-presentation.ts`：
   - 用 `s.*` 重写 `READ_TOOL_TRUNCATION_SCHEMA`、`READ_TOOL_META_SCHEMA`、`WRITE_TOOL_META_SCHEMA`、`BASH_TOOL_META_SCHEMA`、`ARTIFACT_REGISTER_META_SCHEMA`、`ARTIFACT_READ_META_SCHEMA`、`ASK_USER_TOOL_META_SCHEMA`（注意 `EDIT_TOOL_RESULT_SCHEMA` 仍保留 `oneOf` 供 `validateEditToolResult` 精确检验，可用 `s.object({ ..., rows: s.array({ oneOf: [...] } as Schema<ToolDiffRow>, { maxItems: TOOL_DIFF_MAX_ROWS }) })` 收薄并保持 `Infer<typeof EDIT_TOOL_RESULT_SCHEMA>` 与 `EditToolResult` 完全等价）。
3. 在 `packages/protocol/src/browser.ts` 与 `packages/protocol/src/index.ts` 中导出 `export * from './schema-builder.js'`。
4. 在 `packages/protocol/test/browser-boundary.test.ts` 中：
   - `requiredRuntimeExports` 追加 `'s'`, `'SCHEMA_PRIMITIVES'`；
   - `serverOnlyRuntimeExports` 追加 `'compileValidator'`, `'checkSchema'`, `'formatValidationIssues'`, `'findIssueByPathPrefix'`, `'parseOrThrow'`。

- [ ] **Step 6: 构建 `@helmx/protocol` 并运行边界与新单测验证通过**

Run:
```bash
pnpm --filter @helmx/protocol run build && node scripts/run-tests.mjs \
  packages/protocol/test/schema-builder.test.ts \
  packages/protocol/test/browser-boundary.test.ts \
  packages/protocol/test/tool-presentation.test.ts \
  packages/kernel/test/package-boundaries.test.ts
```
Expected: 4 个测试文件全部 PASS（含零 `typebox` 入浏览器、零 `any` 校验）。

- [ ] **Step 7: 提交 Task 1**

```bash
git add packages/protocol/src/schema-builder.ts packages/protocol/src/schema.ts \
  packages/protocol/src/tool-presentation.ts packages/protocol/src/browser.ts \
  packages/protocol/src/index.ts packages/protocol/test/schema-builder.test.ts \
  packages/protocol/test/browser-boundary.test.ts
git commit -m "feat(protocol): 新增零依赖纯 TS Schema Builder 与统一 TypeBox 编译诊断缓存"
```

---

### Task 2: 瘦身 `@helmx/kernel` 五大校验器并抽取 `ACTION_SPEC_SCHEMAS` / `EVENT_PAYLOAD_SCHEMAS`

**Files:**
- Create: `packages/protocol/src/action-schemas.ts`
- Create: `packages/protocol/src/event-schemas.ts`
- Modify: `packages/protocol/src/index.ts`
- Modify: `packages/protocol/test/browser-boundary.test.ts`
- Modify: `packages/kernel/src/plugins/ui-spec-validators.ts`
- Modify: `packages/kernel/src/plugins/action-validation.ts`
- Modify: `packages/kernel/src/runtime/event-validation.ts`
- Modify: `packages/kernel/src/shared/conversation-shape.ts`
- Modify: `packages/kernel/src/shared/request-validation.ts`

**Interfaces:**
- Consumes: `compileValidator`, `findIssueByPathPrefix`, `formatValidationIssues`, `parseOrThrow`, `ValidationIssue` from `@helmx/protocol` (Task 1)
- Produces:
  - Server-only `@helmx/protocol`:
    - `export const ACTION_SPEC_SCHEMAS`: `{ cliCommand, cliPositionalItem, cliDefaultCwd, cliResultExtract, exposeAsToolObject, visibility }`
    - `export const EVENT_PAYLOAD_SCHEMAS`: `{ conversationSummary, conversationLive, conversationStream, conversationTurnContext, askSpec, conversationDeleted, conversationEntry, askResolved, pluginChanged, pluginDocUpdated, nodeChanged, profileChanged, templatesChanged, notification, sessionDocUpdate }`
  - Kernel validators preserve 100% of existing exported signatures (`validateUiSpecEarly`, `validateUiSpecLate`, `validateActionBasics`, `validateActionCliConfig`, `parseExposeAsToolSpec`, `validateActionVisibilityAndMeta`, `validateCoreNamespaceAction`, `assertNoIntraPluginActionConflicts`, `assembleHelmxEvent`, `assertSessionDocUpdateShape`, `validateAndRedactConversationLive`, `validateConversationStreamEvent`, `validateConversationTurnContextEvent`, `conversationSummaryViolation`, `conversationInputViolation`, `contextReferenceViolation`, `contextReferencesViolation`).

- [ ] **Step 1: 在 `@helmx/protocol` 建立 `action-schemas.ts` 与 `event-schemas.ts`（仅服务端导出）**

Create `packages/protocol/src/action-schemas.ts`:
```ts
/**
 * Server-only TypeBox schemas for `ctx.action(...)` registration-time shape validation.
 * Exported ONLY from `@helmx/protocol` (never `@helmx/protocol/browser`).
 */
import { Type } from 'typebox'

const NonEmptyString = Type.String({ minLength: 1 })
const NonWhitespaceString = Type.String({ pattern: /\S/.source })

const CliCommandSchema = Type.Array(NonEmptyString, { minItems: 1 })

const CliPositionalItemSchema = Type.Object(
  {
    field: NonEmptyString,
    required: Type.Optional(Type.Boolean()),
    readFileInto: Type.Optional(NonEmptyString),
  },
  { additionalProperties: false },
)

const CliDefaultCwdSchema = Type.Object(
  {
    field: NonEmptyString,
    nodeIdField: Type.Optional(NonEmptyString),
    unlessFields: Type.Optional(Type.Array(NonEmptyString, { minItems: 1 })),
  },
  { additionalProperties: false },
)

const CliResultExtractSchema = Type.Object(
  {
    path: Type.Array(NonEmptyString, { minItems: 1 }),
    requiresFlag: Type.Optional(NonEmptyString),
  },
  { additionalProperties: false },
)

const ExposeAsToolObjectSchema = Type.Object(
  {
    name: Type.Optional(Type.String()),
    description: Type.Optional(NonWhitespaceString),
    replay: Type.Optional(Type.Enum(['safe', 'unsafe'] as const)),
    formatOutput: Type.Optional(Type.Unknown()),
  },
  { additionalProperties: false },
)

const ActionVisibilitySchema = Type.Enum(['public', 'ui', 'internal'] as const)

export const ACTION_SPEC_SCHEMAS = Object.freeze({
  cliCommand: CliCommandSchema,
  cliPositionalItem: CliPositionalItemSchema,
  cliDefaultCwd: CliDefaultCwdSchema,
  cliResultExtract: CliResultExtractSchema,
  exposeAsToolObject: ExposeAsToolObjectSchema,
  visibility: ActionVisibilitySchema,
})
```

Create `packages/protocol/src/event-schemas.ts`:
- 将 `packages/kernel/src/runtime/event-validation.ts` 第 37–296、408–525 行的全部 15 个 TypeBox 事件 Schema 完整迁入 `packages/protocol/src/event-schemas.ts` 并冻结导出为 `EVENT_PAYLOAD_SCHEMAS`；
- 将 `ASK_FIELD_SCHEMA` 改写为按 `type` 判别的 `Type.Union` 5 分支（`'text'` / `'select'` / `'confirm'` / `'choice'` / `'model'`），直接用 Schema 表达：
  - `multiline` 仅 `'text'`；`placeholder` 仅 `'text'` 或 `'choice'`；
  - `confirmLabel` / `rejectLabel` 仅 `'confirm'`；
  - `multiple` / `allowCustom` 仅 `'choice'`；
  - `options` 在 `'select'` / `'choice'` 必填且 `minItems: 1`；
  - `thinkingLevelField` 仅 `'model'`（且 `pattern: /\S/.source`）；
  - `defaultValue: Type.Array(NonEmptyString)` 仅 `'choice'`。
- 在 `packages/protocol/src/index.ts` 追加 `export * from './action-schemas.js'` 与 `export * from './event-schemas.js'`；在 `packages/protocol/test/browser-boundary.test.ts` 的 `serverOnlyRuntimeExports` 追加 `'ACTION_SPEC_SCHEMAS'`, `'EVENT_PAYLOAD_SCHEMAS'`。

- [ ] **Step 2: 重构 `packages/kernel/src/plugins/ui-spec-validators.ts`（813L → ~340L）**

用统一声明式路径错误表替换 10 处 `Compile(...)` 与 ~350 行手写 `if (err?.instancePath.startsWith(...))` 分支：
```ts
import {
  HelmxError,
  OMNIBOX_SURFACE_KINDS,
  RESERVED_SLASH_COMMANDS,
  SIDEBAR_ITEM_BADGE_FIELDS,
  UI_SPEC_PATTERNS,
  UI_SPEC_SCHEMAS,
  UI_SURFACES,
  WORKBENCH_PANEL_BADGE_FIELDS,
  compileValidator,
  findIssueByPathPrefix,
  isPlainObject,
  isReservedPluginCommandShortcut,
  parseNonEmptyLocalizedText,
  parsePluginCommandShortcut,
  pluginShortcutConflictKey,
  type CompiledSchemaValidator,
  type PluginUiContribution,
  type UiSurfaceMethodName,
  type UiSurfaceName,
  type UiSurfacePhase,
  type ValidationIssue,
} from '@helmx/protocol';

interface DiagnosticRule {
  readonly prefix: string;
  readonly resolve: (spec: Record<string, unknown>, id: string, ctx: UiSpecContext) => DiagnosticError;
}

const SURFACE_VALIDATOR_CACHE = Object.fromEntries(
  (Object.keys(UI_SPEC_SCHEMAS) as UiSurfaceName[]).map((surface) => [
    surface,
    compileValidator(UI_SPEC_SCHEMAS[surface]),
  ]),
) as Record<UiSurfaceName, CompiledSchemaValidator>;

function validateWithRules(
  surface: UiSurfaceName,
  spec: Record<string, unknown>,
  id: string,
  ctx: UiSpecContext,
  rules: readonly DiagnosticRule[],
  fallback: (spec: Record<string, unknown>, id: string, ctx: UiSpecContext, issues: readonly ValidationIssue[]) => DiagnosticError,
): void {
  const validator = SURFACE_VALIDATOR_CACHE[surface];
  if (validator.check(spec)) return;
  const issues = validator.errors(spec);
  const hit = findIssueByPathPrefix(issues, rules.map((r) => r.prefix));
  const matchedRule = hit
    ? rules.find((r) => hit.instancePath === r.prefix || hit.instancePath?.startsWith(`${r.prefix}/`))
    : undefined;
  const { message, details } = matchedRule
    ? matchedRule.resolve(spec, id, ctx)
    : fallback(spec, id, ctx, issues);
  throw new HelmxError('invalid_ui_spec', message, 400, details);
}
```
保留全部 10 个 surface 的既有错误码、精准报错文本前缀、details 字段以及跨字段语义检查（`RESERVED_COMMAND_SLASH`、`parsePluginCommandShortcut`、`duplicate_command_shortcut`、`duplicate_command_slash`、`UNSAFE_TOP_LEVEL_KEYS`、slot 双段 `/` 切分、`workspaceTabs.keyParams` 包含关系）；删除对 `typebox` / `typebox/compile` / `typebox/error` 的直接 import。

- [ ] **Step 3: 重构 `packages/kernel/src/plugins/action-validation.ts`（766L → ~350L）**

- 用 `compileValidator(ACTION_SPEC_SCHEMAS.*)` 替换 `validateActionCliConfig`、`validateCliDefaultCwd`、`validateCliResultExtract`、`validateCliPositionals`、`parseExposeAsToolSpec`、`validateActionVisibilityAndMeta` 中的全部手工 `isPlainObject` / `Object.keys().some(...)` / `typeof` 形状守卫：
  ```ts
  const CLI_COMMAND_VALIDATOR = compileValidator(ACTION_SPEC_SCHEMAS.cliCommand);
  const CLI_POSITIONAL_VALIDATOR = compileValidator(ACTION_SPEC_SCHEMAS.cliPositionalItem);
  const CLI_DEFAULT_CWD_VALIDATOR = compileValidator(ACTION_SPEC_SCHEMAS.cliDefaultCwd);
  const CLI_RESULT_EXTRACT_VALIDATOR = compileValidator(ACTION_SPEC_SCHEMAS.cliResultExtract);
  const EXPOSE_AS_TOOL_VALIDATOR = compileValidator(ACTION_SPEC_SCHEMAS.exposeAsToolObject);
  const VISIBILITY_VALIDATOR = compileValidator(ACTION_SPEC_SCHEMAS.visibility);
  ```
- 保留全部业务语义不变量：原型键拦截（`FORBIDDEN_CLI_FIELD_KEYS`）、`inputSchema.properties` 字段存在性与类型断言（`assertSafeCliFieldRef`）、`cli.positional` 必填连续性与去重、`--<field>-file` / `--result-only` 冲突检查、`exposeAsTool.name` 正则与 `formatOutput` 函数检查、`visibility !== 'public'` 限制、`core:` 命名空间与 `assertNoIntraPluginActionConflicts`。

- [ ] **Step 4: 重构 `event-validation.ts`、`conversation-shape.ts` 与 `request-validation.ts`**

1. `packages/kernel/src/runtime/event-validation.ts`（800L → ~310L）：
   - 删除直接 `typebox` / `typebox/compile` / `typebox/error` 导入以及 15 处内联 Schema 定义、`formatTypeBoxErrors`；
   - 通过 `compileValidator(EVENT_PAYLOAD_SCHEMAS.<name>)` 与 `parseEventShape(validator, value, what)`（底层直接调 `validator.parse(value, what, 'invalid_event', 500)`）完成全部 15 类事件校验；
   - `assertAskSpecShape` 中已被 `EVENT_PAYLOAD_SCHEMAS.askSpec` 判别联合覆盖的分支（`multiline`/`confirmLabel`/`rejectLabel`/`multiple`/`allowCustom`/`options` 存在性/`thinkingLevelField`）不再手工重复 `if`，仅保留跨字段组合规则（`placeholder` 在 `choice` 上要求 `allowCustom === true`、`defaultValue` 数组要求 `multiple === true`）以及 `parseLocalizedText` / `parseNonEmptyLocalizedText` 空白字符语义检查。
2. `packages/kernel/src/shared/conversation-shape.ts`（57L → ~30L）：
   - 改用 `compileValidator` + `formatValidationIssues`（仅 `HOOK_CONVERSATION_SUMMARY_SCHEMA` 需叠加 `title: s.string({ minLength: 1 })` 经 `s.extend` 构造，彻底消除直接 `typebox/compile` 导入）。
3. `packages/kernel/src/shared/request-validation.ts`（586L → ~470L）：
   - 将 `assertBodySchema` 改为复用 `compileValidator(schema)` + `formatValidationIssues`；
   - 抽取共享 `extractOptionalSafeNonNegativeIntField` 精简 `extractOptionalExpectedStateSeq` / `resolveHttpCreateForkOwnership`；
   - 保持 `ValidationError` 与全部 `parse*Body` 导出签名 100% 不变。

- [ ] **Step 5: 构建 `@helmx/protocol` & `@helmx/kernel` 并运行全部内核校验测试**

Run:
```bash
pnpm --filter @helmx/protocol run build && pnpm --filter @helmx/kernel run build && node scripts/run-tests.mjs \
  packages/protocol/test/browser-boundary.test.ts \
  packages/kernel/test/ui-spec-validators.test.ts \
  packages/kernel/test/ui-registry-contracts.test.ts \
  packages/kernel/test/action-prompt-metadata.test.ts \
  packages/kernel/test/event-validation.test.ts \
  packages/kernel/test/events.test.ts \
  packages/kernel/test/request-validation.test.ts \
  packages/kernel/test/core-actions.test.ts \
  packages/kernel/test/package-boundaries.test.ts
```
Expected: 9 个测试文件全部 PASS。

- [ ] **Step 6: 提交 Task 2**

```bash
git add packages/protocol/src/action-schemas.ts packages/protocol/src/event-schemas.ts \
  packages/protocol/src/index.ts packages/protocol/test/browser-boundary.test.ts \
  packages/kernel/src/plugins/ui-spec-validators.ts packages/kernel/src/plugins/action-validation.ts \
  packages/kernel/src/runtime/event-validation.ts packages/kernel/src/shared/conversation-shape.ts \
  packages/kernel/src/shared/request-validation.ts
git commit -m "refactor(kernel): 收薄五大边界校验器并统一接入 protocol 编译诊断缓存"
```

---

### Task 3: 浏览器安全 `CORE_HTTP_ROUTES`、零依赖 `createCoreRpcClient` 与 `CORE_OPERATIONS` 路由去重

**Files:**
- Create: `packages/protocol/src/core-rpc-routes.ts`
- Create: `packages/protocol/src/core-rpc-client.ts`
- Modify: `packages/protocol/src/browser.ts`
- Modify: `packages/protocol/src/index.ts`
- Modify: `packages/protocol/src/core-ops/{types,index,asks,auth,conversations,models,nodes,omnibox,plugins,profiles,skills,templates}.ts`
- Modify: `packages/protocol/test/browser-boundary.test.ts`
- Modify: `packages/protocol/test/core-ops-parity.test.ts`
- Test: `packages/protocol/test/core-rpc-client.test.ts`

**Interfaces:**
- Consumes: 既有浏览器安全 DTO（`conversation.ts`, `assets.ts`, `ask.ts`, `artifact.ts`, `env-rpc.ts`, `node-connect.ts`, `node-forward.ts`, `plugin-dto.ts`, `http.ts`, `search.ts`, `skill-contract.ts`, `skill-kits.ts`）与 `s`（仅服务端 `core-ops/*.ts`）
- Produces (Browser-safe `@helmx/protocol/browser` & `@helmx/protocol`, ZERO `typebox` imports):
  - `export const CORE_HTTP_ROUTES`: 全量 78 条核心路由描述（`method`, `path`, `pathParams?`, `queryParams?`, `bodyMode?`）
  - `export type CoreHttpRouteKey = keyof typeof CORE_HTTP_ROUTES`
  - `export interface CoreRpcContract`: 按 `CoreHttpRouteKey` 映射 `{ input: ...; output: ... }`
  - `export class CoreRpcError extends Error { readonly code: string; readonly status: number; readonly details?: Record<string, unknown> }`
  - `export function createCoreRpcClient(options?: CoreRpcClientOptions): CoreRpcClient`
    - `client.call(key, input?, opts?)`（入参为空对象 `Record<string, never>` 的路由允许省略 `input`）
    - `client.request<T>(method, path, body?, opts?)`
    - `client.requestRaw(method, path, opts?)`
    - `client.invokeAction<T = unknown>(pluginId, actionId, input?, conversationId?, opts?)`

- [ ] **Step 1: 编写失败测试 `packages/protocol/test/core-rpc-client.test.ts`**

Create `packages/protocol/test/core-rpc-client.test.ts`:
```ts
import assert from 'node:assert/strict'
import { describe, test } from 'vitest'
import {
  CORE_HTTP_ROUTES,
  CoreRpcError,
  createCoreRpcClient,
  type CoreRpcFetch,
} from '../src/browser.js'

interface RecordedRequest {
  url: string
  method: string
  headers: Record<string, string>
  body?: string
}

function makeMockFetch(
  handler: (req: RecordedRequest) => { status?: number; body?: unknown; raw?: Response },
): { fetch: CoreRpcFetch; requests: RecordedRequest[] } {
  const requests: RecordedRequest[] = []
  const fetchFn: CoreRpcFetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input.toString()
    const method = init?.method ?? 'GET'
    const headers: Record<string, string> = {}
    if (init?.headers) {
      const h = new Headers(init.headers)
      h.forEach((v, k) => {
        headers[k.toLowerCase()] = v
      })
    }
    const body = typeof init?.body === 'string' ? init.body : undefined
    const rec: RecordedRequest = { url, method, headers, ...(body !== undefined ? { body } : {}) }
    requests.push(rec)
    const reply = handler(rec)
    if (reply.raw) return reply.raw
    const status = reply.status ?? 200
    return new Response(JSON.stringify(reply.body ?? { ok: true }), {
      status,
      headers: { 'content-type': 'application/json' },
    })
  }
  return { fetch: fetchFn, requests }
}

describe('createCoreRpcClient (@helmx/protocol/browser)', () => {
  test('interpolates :params, maps aliased queryParams (parentConversationId -> parent), and strips consumed fields from body', async () => {
    const mock = makeMockFetch(() => ({ body: [] }))
    const rpc = createCoreRpcClient({
      fetch: mock.fetch,
      getToken: () => 'tok-1',
    })

    await rpc.call('conversations.list', { parentConversationId: 42, ownedBy: 'human', all: false })
    assert.equal(mock.requests[0]?.method, 'GET')
    assert.equal(mock.requests[0]?.url, '/api/conversations?ownedBy=human&parent=42&all=false')
    assert.equal(mock.requests[0]?.headers['authorization'], 'Bearer tok-1')
    assert.equal(mock.requests[0]?.body, undefined)

    await rpc.call('conversations.send', { conversationId: 7, wait: true, text: 'hello' })
    assert.equal(mock.requests[1]?.method, 'POST')
    assert.equal(mock.requests[1]?.url, '/api/conversations/7/input?wait=true')
    assert.deepEqual(JSON.parse(mock.requests[1]!.body!), { text: 'hello' })

    await rpc.call('plugins.doc', { pluginId: 'builtin:notes', name: 'meta', conversationId: 9 })
    assert.equal(mock.requests[2]?.url, '/api/plugins/builtin%3Anotes/docs/meta?conversationId=9')
  })

  test('fires onUnauthorized with captured auth snapshot on 401 and throws structured CoreRpcError', async () => {
    const unauthorized: Array<{ path: string; snapshot: unknown }> = []
    const mock = makeMockFetch(() => ({
      status: 401,
      body: { error: { code: 'unauthorized', message: 'token expired', details: { reason: 'expired' } } },
    }))
    const rpc = createCoreRpcClient({
      fetch: mock.fetch,
      captureAuthSnapshot: () => ({ token: 'stale', epoch: 3 }),
      onUnauthorized: (_res, path, snapshot) => {
        unauthorized.push({ path, snapshot })
      },
    })

    await assert.rejects(
      () => rpc.call('nodes.list'),
      (err: unknown) =>
        err instanceof CoreRpcError &&
        err.code === 'unauthorized' &&
        err.status === 401 &&
        err.message === 'token expired' &&
        err.details?.['reason'] === 'expired',
    )
    assert.deepEqual(unauthorized, [{ path: '/api/nodes', snapshot: { token: 'stale', epoch: 3 } }])
  })

  test('supports invokeAction and binary requestRaw while covering all 78 core routes', async () => {
    const mock = makeMockFetch(() => ({ body: { ok: true } }))
    const rpc = createCoreRpcClient({ baseUrl: 'http://127.0.0.1:3202', fetch: mock.fetch })
    await rpc.invokeAction('builtin:notes', 'list', { vault: 'default' }, 12)
    assert.equal(mock.requests[0]?.url, 'http://127.0.0.1:3202/api/actions/builtin%3Anotes/list')
    assert.deepEqual(JSON.parse(mock.requests[0]!.body!), { input: { vault: 'default' }, conversationId: 12 })
    assert.equal(Object.keys(CORE_HTTP_ROUTES).length, 78)
  })
})
```

- [ ] **Step 2: 运行测试确认失败**

Run:
```bash
node scripts/run-tests.mjs packages/protocol/test/core-rpc-client.test.ts
```
Expected: FAIL（`CORE_HTTP_ROUTES`, `CoreRpcError`, `createCoreRpcClient` 尚未定义）。

- [ ] **Step 3: 创建浏览器安全的 `packages/protocol/src/core-rpc-routes.ts` 与 `packages/protocol/src/core-rpc-client.ts`**

1. Create `packages/protocol/src/core-rpc-routes.ts`（**零 `typebox`、零 `request-schemas.ts`、零 `plugin.ts`**）：
   - 声明 `CoreHttpRouteDescriptor`（`method`, `path`, `pathParams?`, `queryParams?`, `bodyMode?`）；
   - 将全部 78 条核心操作路由（覆盖 `asks.*` 3 条、`auth.*` 3 条、`conversations.*` 18 条、`credentials.*` 3 条、`models.*` 6 条、`nodes.*` 11 条、`omnibox.*` 2 条、`plugins.*` 14 条、`profiles.*` 5 条、`providers.*` 2 条、`skills.*` 8 条、`templates.*` 3 条）以 `export const CORE_HTTP_ROUTES = { ... } as const satisfies Record<string, CoreHttpRouteDescriptor>` 定义为唯一权威 HTTP 路由描述表；
   - 基于浏览器安全 DTO 导出 `export interface CoreRpcContract`（精确标注全部 78 条路由的 `{ input; output }`，涵盖 `ConversationSummary`、`ConversationDetail`、`ConversationEntry`、`ConversationInit`、`ConversationPatch`、`ConversationCompactResponse`、`ConversationBulkDeleteResponse`、`ConversationWithdrawResponse`、`ConversationPromoteQueuedResponse`、`ArtifactMetadata`、`SearchHit`、`AskSpec`、`AuthStatus`、`AuthToken`、`Profile`、`PromptTemplate`、`ProviderConfig`、`CredentialSummary`、`ModelCatalog`、`ModelProviderSummary`、`ModelProvidersRefreshResult`、`SetModelFilterBody`、`SetModelFilterResult`、`NodeInfo`、`HubAccessInfo`、`NodeDirectoryListing`、`NodeIssuedToken`、`NodeUpgradeCheckResult`、`NodeUpgradeResult`、`NodeAutoUpgradeStatus`、`NodeForwardSession`、`PluginSummary`、`PluginConfigCatalogEntry`、`PluginManifestProjection`、`PublicPluginDoc`、`PublicPluginSessionDoc`、`PluginConfigResponse`、`PluginDoctorReport`、`PluginReloadResult`、`PluginRescanResult`、`PluginInstallResult`、`PluginUpdateResult`、`PluginRemoveResult`、`SkillSummary`、`ScopedSkillCatalog`、`SkillKitsStatusResponse`、`SkillKitRecordResult`、`SkillKitExportResult`、`OmniboxSearchResponse`、`OmniboxSuggestResponse`）。

2. Create `packages/protocol/src/core-rpc-client.ts`（~105L，零 `typebox`、零外部依赖）：
```ts
/**
 * Zero-dependency browser-safe typed Core RPC client driven by `CORE_HTTP_ROUTES`.
 *
 * Lives in `@helmx/protocol/browser` (strictly obeying `@helmx/web -> @helmx/protocol`
 * one-way dependency with zero `typebox` runtime imports). Ready for SP-5 to replace
 * `packages/web/src/lib/api.ts`.
 */
import {
  CORE_HTTP_ROUTES,
  type CoreHttpRouteDescriptor,
  type CoreHttpRouteKey,
  type CoreRpcContract,
} from './core-rpc-routes.js'

export class CoreRpcError extends Error {
  readonly code: string
  readonly status: number
  readonly details?: Record<string, unknown>

  constructor(code: string, message: string, status: number, details?: Record<string, unknown>) {
    super(message)
    this.name = 'CoreRpcError'
    this.code = code
    this.status = status
    this.details = details
  }
}

export type CoreRpcFetch = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>

export interface CoreRpcAuthSnapshot {
  readonly token: string | null
  readonly epoch?: number
}

export interface CoreRpcClientOptions<TSnapshot extends CoreRpcAuthSnapshot = CoreRpcAuthSnapshot> {
  readonly baseUrl?: string
  readonly fetch?: CoreRpcFetch
  readonly getToken?: () => string | null
  readonly captureAuthSnapshot?: () => TSnapshot
  readonly onUnauthorized?: (res: Pick<Response, 'status'>, path: string, snapshot: TSnapshot) => void
  readonly defaultHeaders?: Readonly<Record<string, string>>
}

export interface CoreRpcCallOptions {
  readonly signal?: AbortSignal
  readonly headers?: Readonly<Record<string, string>>
}

export type CoreRpcInput<K extends CoreHttpRouteKey> = CoreRpcContract[K]['input']
export type CoreRpcOutput<K extends CoreHttpRouteKey> = CoreRpcContract[K]['output']

type EmptyInputKeys = {
  [K in CoreHttpRouteKey]: keyof CoreRpcInput<K> extends never ? K : never
}[CoreHttpRouteKey]

type CallArgs<K extends CoreHttpRouteKey> = K extends EmptyInputKeys
  ? [input?: CoreRpcInput<K>, opts?: CoreRpcCallOptions]
  : [input: CoreRpcInput<K>, opts?: CoreRpcCallOptions]

function queryEntriesOf(
  queryParams: CoreHttpRouteDescriptor['queryParams'],
): Array<readonly [queryKey: string, fieldName: string]> {
  if (!queryParams) return []
  if (Array.isArray(queryParams)) {
    return (queryParams as readonly string[]).map((name) => [name, name] as const)
  }
  return Object.entries(queryParams as Readonly<Record<string, string>>)
}

function buildRouteTarget(
  route: CoreHttpRouteDescriptor,
  input: Record<string, unknown>,
): { path: string; body: Record<string, unknown> | undefined } {
  const consumed = new Set<string>()
  const interpolated = route.path.replace(/:([A-Za-z0-9_]+)/g, (_m, param: string) => {
    const field = route.pathParams?.[param] ?? param
    const val = input[field]
    if (val === undefined || val === null) {
      throw new CoreRpcError('validation_error', `Missing required path parameter "${field}"`, 400, { field })
    }
    consumed.add(field)
    return encodeURIComponent(String(val))
  })

  const qs = new URLSearchParams()
  for (const [queryKey, field] of queryEntriesOf(route.queryParams)) {
    const val = input[field]
    if (val !== undefined) qs.set(queryKey, String(val))
    consumed.add(field)
  }
  const queryStr = qs.toString()
  const path = queryStr.length > 0 ? `${interpolated}?${queryStr}` : interpolated

  const bodyMode = route.bodyMode ?? (route.method === 'GET' || route.method === 'DELETE' ? 'none' : 'required')
  if (bodyMode === 'none') return { path, body: undefined }

  const body: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(input)) {
    if (!consumed.has(k) && v !== undefined) body[k] = v
  }
  if (Object.keys(body).length === 0 && bodyMode === 'optional') {
    return { path, body: undefined }
  }
  return { path, body }
}

async function parseError(res: Response): Promise<CoreRpcError> {
  try {
    const data = (await res.json()) as {
      error?: { code?: string; message?: string; details?: Record<string, unknown> }
    }
    if (data && typeof data === 'object' && data.error) {
      return new CoreRpcError(
        data.error.code ?? `http_${res.status}`,
        data.error.message ?? `Request failed (${res.status})`,
        res.status,
        data.error.details,
      )
    }
  } catch {
    // Non-JSON error response falls through to generic HTTP status error.
  }
  return new CoreRpcError(`http_${res.status}`, `Request failed (${res.status} ${res.statusText})`, res.status)
}

export interface CoreRpcClient {
  call<K extends CoreHttpRouteKey>(key: K, ...args: CallArgs<K>): Promise<CoreRpcOutput<K>>
  request<T>(
    method: CoreHttpRouteDescriptor['method'],
    path: string,
    body?: unknown,
    opts?: CoreRpcCallOptions,
  ): Promise<T>
  requestRaw(
    method: CoreHttpRouteDescriptor['method'],
    path: string,
    opts?: CoreRpcCallOptions & { body?: BodyInit },
  ): Promise<Response>
  invokeAction<T = unknown>(
    pluginId: string,
    actionId: string,
    input?: unknown,
    conversationId?: number,
    opts?: CoreRpcCallOptions,
  ): Promise<T>
}

export function createCoreRpcClient<TSnapshot extends CoreRpcAuthSnapshot = CoreRpcAuthSnapshot>(
  options: CoreRpcClientOptions<TSnapshot> = {},
): CoreRpcClient {
  const baseUrl = (options.baseUrl ?? '').replace(/\/+$/, '')
  const fetchImpl: CoreRpcFetch = options.fetch ?? ((input, init) => globalThis.fetch(input, init))
  const captureAuth = (): TSnapshot =>
    options.captureAuthSnapshot
      ? options.captureAuthSnapshot()
      : ({ token: options.getToken?.() ?? null } as TSnapshot)

  const requestRaw: CoreRpcClient['requestRaw'] = async (method, path, opts) => {
    const auth = captureAuth()
    const headers: Record<string, string> = { ...(options.defaultHeaders ?? {}), ...(opts?.headers ?? {}) }
    if (auth.token) headers['Authorization'] = `Bearer ${auth.token}`
    const res = await fetchImpl(`${baseUrl}${path}`, {
      method,
      headers,
      ...(opts?.body !== undefined ? { body: opts.body } : {}),
      ...(opts?.signal !== undefined ? { signal: opts.signal } : {}),
    })
    if (res.status === 401) options.onUnauthorized?.(res, path, auth)
    if (!res.ok) throw await parseError(res)
    return res
  }

  const request: CoreRpcClient['request'] = async <T>(
    method: CoreHttpRouteDescriptor['method'],
    path: string,
    body?: unknown,
    opts?: CoreRpcCallOptions,
  ): Promise<T> => {
    const hasBody = method !== 'GET' && body !== undefined
    const res = await requestRaw(method, path, {
      ...opts,
      headers: { ...(hasBody ? { 'Content-Type': 'application/json' } : {}), ...(opts?.headers ?? {}) },
      ...(hasBody ? { body: JSON.stringify(body) } : {}),
    })
    return (await res.json()) as T
  }

  return {
    call<K extends CoreHttpRouteKey>(key: K, ...args: CallArgs<K>): Promise<CoreRpcOutput<K>> {
      const [input, opts] = args as [Record<string, unknown> | undefined, CoreRpcCallOptions | undefined]
      const route = CORE_HTTP_ROUTES[key]
      const { path, body } = buildRouteTarget(route, input ?? {})
      return request<CoreRpcOutput<K>>(route.method, path, body, opts)
    },
    request,
    requestRaw,
    invokeAction<T = unknown>(
      pluginId: string,
      actionId: string,
      input?: unknown,
      conversationId?: number,
      opts?: CoreRpcCallOptions,
    ): Promise<T> {
      return request<T>(
        'POST',
        `/api/actions/${encodeURIComponent(pluginId)}/${encodeURIComponent(actionId)}`,
        { input: input ?? {}, ...(conversationId !== undefined ? { conversationId } : {}) },
        opts,
      )
    },
  }
}
```

- [ ] **Step 4: 导出浏览器安全 RPC 模块并让 `CORE_OPERATIONS` 复用 `CORE_HTTP_ROUTES` 与 `s.*`**

1. 在 `packages/protocol/src/browser.ts` 与 `packages/protocol/src/index.ts` 增加：
   ```ts
   export * from './core-rpc-routes.js'
   export * from './core-rpc-client.js'
   ```
2. 修改 `packages/protocol/src/core-ops/types.ts`：
   - 用 `s.*` / `SCHEMA_PRIMITIVES` 定义 `CORE_EMPTY_INPUT_SCHEMA`、`CORE_OK_OUTPUT_SCHEMA`、`CORE_OBJECT_OUTPUT_SCHEMA`、`CORE_ARRAY_OUTPUT_SCHEMA`、`CORE_ID_SCHEMA`、`CORE_SKILL_ID_SCHEMA`、`CORE_NODE_ID_SCHEMA`、`CORE_FORWARD_ID_SCHEMA`（零手写 `{ type: 'object', ... }` 样板）。
3. 修改 `packages/protocol/src/core-ops/{asks,auth,conversations,models,nodes,omnibox,plugins,profiles,skills,templates}.ts`：
   - 所有 78 条 `http` 对象展开 `...CORE_HTTP_ROUTES['<key>']`（仅在旁边声明服务端专属字段如 `status`, `pathValidators`, `bodySchema`, `responseHeaders`, `redactResponse`, `methodNotAllowed`, `processAuth`），彻底消除 HTTP method/path/pathParams/queryParams/bodyMode 双处声明；
   - 将文件内全部 ~49 处内联手写 JSON Schema 对象（如 `conversations.get`、`conversations.entry`、`nodes.dirs`、`skills.catalog`、`skills.read`、`plugins.doc`、`plugins.config_get`、`asks.list` 等）替换为 `s.object(...)` + `SCHEMA_PRIMITIVES`。
4. 在 `packages/protocol/src/core-ops/index.ts` 添加编译期双锁：
   ```ts
   import type { CoreHttpRouteKey } from '../core-rpc-routes.js'
   type AssertExact<A, B> = [A] extends [B] ? ([B] extends [A] ? true : never) : never
   const _coreHttpRouteParityLock: AssertExact<AnyCoreOperationKey, CoreHttpRouteKey> = true
   void _coreHttpRouteParityLock
   ```
5. 更新 `packages/protocol/test/browser-boundary.test.ts`（`requiredRuntimeExports` 加入 `'CORE_HTTP_ROUTES'`, `'CoreRpcError'`, `'createCoreRpcClient'`），并在 `packages/protocol/test/core-ops-parity.test.ts` 追加断言：每条 `CORE_OPERATIONS` 的 `http.{method,path,pathParams,queryParams,bodyMode}` 与 `CORE_HTTP_ROUTES[op.key]` 严格全等。

- [ ] **Step 5: 构建 `@helmx/protocol` 并运行全部协议与边界测试**

Run:
```bash
pnpm --filter @helmx/protocol run build && node scripts/run-tests.mjs \
  packages/protocol/test/core-rpc-client.test.ts \
  packages/protocol/test/core-ops-parity.test.ts \
  packages/protocol/test/core-ops-profiles-models.test.ts \
  packages/protocol/test/browser-boundary.test.ts \
  packages/kernel/test/package-boundaries.test.ts
```
Expected: 5 个测试文件全部 PASS（`browser.ts` 零 `typebox` 泄露、`CORE_HTTP_ROUTES` 78 条 1:1 锁定）。

- [ ] **Step 6: 提交 Task 3**

```bash
git add packages/protocol/src/core-rpc-routes.ts packages/protocol/src/core-rpc-client.ts \
  packages/protocol/src/browser.ts packages/protocol/src/index.ts packages/protocol/src/core-ops \
  packages/protocol/test/core-rpc-client.test.ts packages/protocol/test/core-ops-parity.test.ts \
  packages/protocol/test/browser-boundary.test.ts
git commit -m "feat(protocol): 提供浏览器安全强类型 createCoreRpcClient 并统一 CORE_HTTP_ROUTES 单真源"
```

---

### Task 4: 迁移内置插件三巨头契约至 `s.*` + `Infer<T>`（`terminal`、`notes`、`workflow` 与共享 `contracts.ts`）

**Files:**
- Modify: `packages/plugins/src/terminal/contracts.ts` (1,686L → ~880L)
- Modify: `packages/plugins/src/notes/contracts.ts` (1,302L → ~640L)
- Modify: `packages/plugins/src/notes/assets.ts` (1,481L → ~1,300L)
- Modify: `packages/plugins/src/workflow/runs/script-source.ts`
- Modify: `packages/plugins/src/workflow/actions.ts` (840L → ~520L)
- Modify: `packages/plugins/src/workflow/tools.ts` (851L → ~680L)
- Modify: `packages/plugins/src/contracts.ts` (590L → ~420L)

**Interfaces:**
- Consumes: `s`, `SCHEMA_PRIMITIVES`, `type Infer`, `type Schema` from `@helmx/protocol` (Task 1)
- Produces: 保持 `packages/plugins/package.json` 全部子路径导出名（`./terminal/contracts`, `./notes/contracts`, `./workflow`, `./contracts`）与全部 Schema / TS 类型名 100% 不变，消除重复手工 `interface` 与原始 `{ type: 'object', ... }` 声明

- [ ] **Step 1: 迁移 `packages/plugins/src/terminal/contracts.ts`（54 处对象 Schema）**

- 顶部引入 `import { s, SCHEMA_PRIMITIVES, type Infer, type LocalizedText, type WorkspaceTabStatusItem, type WorkspaceTabStatusTone } from '@helmx/protocol'`（注意 `s.*` 属于浏览器安全纯 TS 模块，不会引入 `typebox`）；
- 以 `s.enum` / `s.object` / `s.optional` / `s.nullable` / `s.array` / `s.record` / `s.extend` 重写全部 54 处手写 JSON Schema（`TERMINAL_SESSION_SCHEMA`、`TERMINAL_VIEW_ITEM_SCHEMA`、`CREATE_TERMINAL_INPUT_SCHEMA`、`SEND_TERMINAL_INPUT_SCHEMA`、`READ_TERMINAL_INPUT_SCHEMA`、`WAIT_TERMINAL_INPUT_SCHEMA`、`RESIZE_TERMINAL_INPUT_SCHEMA`、`CLOSE_TERMINAL_INPUT_SCHEMA`、`PRESET_SCHEMA`、`KEYBINDING_SCHEMA` 等），保留全部纯英文 `description` 与全部约束值（`MAX_TITLE_LENGTH`, `MAX_SEND_STEPS`, `MIN_TERMINAL_COLS` 等）；
- 将成对重复的手工 `export interface ...` / `export type ...` 全部替换为单行 `export type <Name> = Infer<typeof <SCHEMA>>`（例如：
  ```ts
  export const TERMINAL_AGENT_SIGNAL_SCHEMA = s.object({
    kind: s.enum(['unknown', 'working', 'needs_attention', 'idle_hint'] as const),
    source: s.enum(['none', 'hook', 'osc_bell', 'tmux_meta', 'output_heuristic'] as const),
    confidence: s.enum(['high', 'medium', 'low'] as const),
    summary: s.optional(s.string()),
    updatedAt: s.number(),
  })
  export type TerminalAgentSignal = Infer<typeof TERMINAL_AGENT_SIGNAL_SCHEMA>
  ```
  ）；
- 仅保留无对应 JSON Schema 的纯运行时类型（如 WS 联合帧 `TerminalServerControlMessage` / `TerminalClientControlMessage`）。

- [ ] **Step 2: 迁移 `packages/plugins/src/notes/contracts.ts`（48 处对象 Schema）与 `packages/plugins/src/notes/assets.ts`（7 处 Schema）**

- 在 `packages/plugins/src/notes/contracts.ts` 用 `s.*` 重写全部 48 处对象 Schema（`VAULT_INFO_SCHEMA`、`VAULTS_INPUT_SCHEMA`、`VAULTS_OUTPUT_SCHEMA`、`ADD_VAULT_INPUT_SCHEMA`、`UPDATE_VAULT_INPUT_SCHEMA`、`REMOVE_VAULT_INPUT_SCHEMA`、`REMOVE_VAULT_OUTPUT_SCHEMA`、`READ_NOTE_INPUT_SCHEMA`、`GREP_NOTE_INPUT_SCHEMA`、`EDIT_NOTE_INPUT_SCHEMA`、`SAVE_NOTE_INPUT_SCHEMA`、`COMPLETE_NOTES_INPUT_SCHEMA`、`NOTE_SUMMARY_SCHEMA`、`NOTE_TREE_NODE_SCHEMA` 等），保留全部纯英文 `description` 与 `NOTES_*` 常量约束；
- 用 `export type AddVaultInput = Infer<typeof ADD_VAULT_INPUT_SCHEMA>` 等替换全部重复手工 `interface`；
- 同步将 `packages/plugins/src/notes/assets.ts` 中 7 处内联原始 JSON Schema 改写为 `s.*`。

- [ ] **Step 3: 迁移 `packages/plugins/src/workflow/{actions.ts,tools.ts,runs/script-source.ts}` 与 `packages/plugins/src/contracts.ts`**

- `packages/plugins/src/workflow/runs/script-source.ts`：用 `s.object` 重写 `WORKFLOW_SKILL_SOURCE_SCHEMA`；
- `packages/plugins/src/workflow/actions.ts`（38 处对象 Schema）：将 10 个 `ctx.action`（`list`, `get`, `save`, `delete`, `runs`, `inspect`, `abort`, `run`, `steer`, `resume_failed`）及 `switchModelPresentationMetaSchema` 的全部 `inputSchema` / `outputSchema` 改写为 `s.object(...)`，handler 直接读取 `Infer<typeof Schema>` 类型化入参，删除重复 `as Record<string, unknown>` + 手工 `typeof` 类型收窄（保留 `assertConversationIdConsistent` 等跨字段语义校验）；
- `packages/plugins/src/workflow/tools.ts`（11 处对象 Schema）：将 `subagent` 与 `SubagentWorkflow` 的 `parameters` 与 `presentationMetaSchema` 改写为 `s.object(...)`；
- `packages/plugins/src/contracts.ts`：将内联 `meta` 命名空间校验 Schema 改写为 `s.*` 并用 `compileValidator` / `parseOrThrow` 精简手工校验代码。

- [ ] **Step 4: 构建 `@helmx/plugins`（含 `tsconfig.client.json`）并运行三巨头全量测试与元数据守卫**

Run:
```bash
pnpm --filter @helmx/plugins run build && pnpm --filter @helmx/plugins run typecheck && node scripts/run-tests.mjs \
  packages/plugins/test/contracts.test.ts \
  packages/plugins/test/plugin-display-metadata.test.ts \
  packages/plugins/test/terminal-core.test.ts \
  packages/plugins/test/notes-plugin.test.ts \
  packages/plugins/test/notes-assets.test.ts \
  packages/plugins/test/workflow.test.ts \
  packages/plugins/test/workflow-service-core.test.ts \
  packages/plugins/test/workflow-steer.test.ts \
  packages/plugins/test/workflow-switch-model.test.ts
```
Expected: 全部 9 个测试文件 PASS，且 `packages/plugins/tsconfig.client.json` 零错误。

- [ ] **Step 5: 提交 Task 4**

```bash
git add packages/plugins/src/terminal/contracts.ts packages/plugins/src/notes/contracts.ts \
  packages/plugins/src/notes/assets.ts packages/plugins/src/workflow/actions.ts \
  packages/plugins/src/workflow/tools.ts packages/plugins/src/workflow/runs/script-source.ts \
  packages/plugins/src/contracts.ts
git commit -m "refactor(plugins): 迁移 terminal/notes/workflow 三巨头契约至 s.* 单真源与 Infer<T>"
```

---

### Task 5: 迁移高密度 7 个内置插件至 `s.*` + `Infer<T>`（Wave 2a）

**Files:**
- Modify: `packages/plugins/src/memory.ts` (22 处对象 Schema)
- Modify: `packages/plugins/src/tiers.ts` (18 处对象 Schema)
- Modify: `packages/plugins/src/worktree/actions.ts` (16 处对象 Schema)
- Modify: `packages/plugins/src/btw/contracts.ts` (10 处对象 Schema) & `packages/plugins/src/btw.ts`
- Modify: `packages/plugins/src/triggers/cron/inputs.ts` (9 处对象 Schema) & `packages/plugins/src/triggers/cron/actions.ts` & `packages/plugins/src/triggers/webhook.ts` (8 处对象 Schema)
- Modify: `packages/plugins/src/magpie.ts` (9 处对象 Schema)
- Modify: `packages/plugins/src/port-forward/contracts.ts` (6 处对象 Schema) & `packages/plugins/src/port-forward.ts` (8 处对象 Schema)

**Interfaces:**
- Consumes: `s`, `SCHEMA_PRIMITIVES`, `type Infer` from `@helmx/protocol` (Task 1)
- Produces: 7 个高密度内置插件 100% 消除原始手写 JSON Schema 与重复输入/输出 `interface`，所有公开导出类型与 Action/Tool Schema 键集保持 100% 兼容

- [ ] **Step 1: 迁移 `memory.ts`、`tiers.ts`、`worktree/actions.ts`**

- `packages/plugins/src/memory.ts`：用 `s.object` 重写 `PROFILE_SELECTOR_INPUT`、`TOPIC_SUMMARY_SCHEMA`、`DREAM_CONFIG_OUTPUT` 及所有 `ctx.action` / `update_memory` 工具 `inputSchema` / `outputSchema` / `parameters`，以 `Infer<typeof S>` 替代 handler 内手写类型断言。
- `packages/plugins/src/tiers.ts`：用 `s.object` + `s.record` + `s.array` 重写 `TIER_SPEC_SCHEMA`、`TIER_ENTRY_SCHEMA`、`TEMPLATE_SCHEMA`、`LIST_OUTPUT_SCHEMA` 及所有动作入参/出参 Schema。
- `packages/plugins/src/worktree/actions.ts`：用 `s.object` 重写 `cleanupPresentationMetaSchema` 与 `cleanup_worktree` / `list_worktrees` / `inspect_worktree` / `acquire_worktree` / `release_worktree_hold` 的全部入参/出参 Schema（保留全部纯英文 `description` 与内部 `requireCallerPluginId` 权限不变量）。

- [ ] **Step 2: 迁移 `btw/contracts.ts`、`triggers/{cron/inputs,cron/actions,webhook}.ts`、`magpie.ts`、`port-forward/{contracts.ts,../port-forward.ts}`**

- `packages/plugins/src/btw/contracts.ts` + `btw.ts`：将 10 处对象 Schema 迁至 `s.object`，将 `BtwAskInput`、`BtwStopInput`、`BtwStopOutput`、`BtwDismissInput`、`BtwDismissOutput`、`BtwKeepInput`、`BtwKeepOutput`、`BtwAskResult` 改为 `Infer<typeof ...>`（验证 `packages/plugins/src/btw/client/types.ts` 的 `import type { BtwSessionState } from '../contracts.js'` 零错误）。
- `packages/plugins/src/triggers/cron/inputs.ts` + `cron/actions.ts` + `triggers/webhook.ts`：用 `s.object` + `s.extend` 合并 `CRON_CREATE_INPUT_SCHEMA` / `CRON_UPDATE_INPUT_SCHEMA` 公共字段，用 `s.object` 替换 `webhook.ts` 8 处对象 Schema 与手工输入强转。
- `packages/plugins/src/magpie.ts`：用 `s.object` 替换 9 处对象 Schema。
- `packages/plugins/src/port-forward/contracts.ts` + `port-forward.ts`：用 `s.object` 替换 14 处对象 Schema，保留 `port-forward/validation.ts` 中安全语义校验（IPv6 括号/通配符/保留端口拦截）。

- [ ] **Step 3: 构建、客户端类型检查并运行该批 7 插件测试**

Run:
```bash
pnpm --filter @helmx/plugins run build && pnpm --filter @helmx/plugins run typecheck && node scripts/run-tests.mjs \
  packages/plugins/test/memory-plugin.test.ts \
  packages/plugins/test/tiers-plugin.test.ts \
  packages/plugins/test/native-worktree-allocation.test.ts \
  packages/plugins/test/native-worktree-cleanup.test.ts \
  packages/plugins/test/native-worktree-isolation.test.ts \
  packages/plugins/test/worktree-process-usage.test.ts \
  packages/plugins/test/btw-plugin.test.ts \
  packages/plugins/test/triggers.test.ts \
  packages/plugins/test/triggers-cron.test.ts \
  packages/plugins/test/triggers-webhook.test.ts \
  packages/plugins/test/magpie-plugin.test.ts \
  packages/plugins/test/port-forward.test.ts \
  packages/plugins/test/plugin-display-metadata.test.ts
```
Expected: 全部 13 个测试文件 PASS，且 `tsconfig.client.json` 零错误。

- [ ] **Step 4: 提交 Task 5**

```bash
git add packages/plugins/src/memory.ts packages/plugins/src/tiers.ts \
  packages/plugins/src/worktree/actions.ts packages/plugins/src/btw \
  packages/plugins/src/btw.ts packages/plugins/src/triggers \
  packages/plugins/src/magpie.ts packages/plugins/src/port-forward \
  packages/plugins/src/port-forward.ts
git commit -m "refactor(plugins): 迁移 memory/tiers/worktree/btw/triggers/magpie/port-forward 至 s.* 单真源"
```

---

### Task 6: 迁移其余 11 个内置插件至 `s.*` + `Infer<T>` 并清零全仓插件手写 JSON Schema（Wave 2b）

**Files:**
- Modify: `packages/plugins/src/mentions.ts` (7 处对象 Schema)
- Modify: `packages/plugins/src/context-receipt/contracts.ts` (7 处对象 Schema) & `packages/plugins/src/context-receipt.ts`
- Modify: `packages/plugins/src/git-diff/git-diff-schemas.ts` (6 处对象 Schema)
- Modify: `packages/plugins/src/plan/contracts.ts` (5 处) & `packages/plugins/src/plan/tools.ts` (2 处) & `packages/plugins/src/plan.ts` (4 处)
- Modify: `packages/plugins/src/steps/contracts.ts` (4 处) & `packages/plugins/src/steps.ts` (3 处)
- Modify: `packages/plugins/src/changes/actions.ts` (3 处)
- Modify: `packages/plugins/src/title.ts` (2 处)
- Modify: `packages/plugins/src/swarm/contracts.ts` & `packages/plugins/src/swarm/action-schemas.ts` (307L) & `packages/plugins/src/swarm/actions.ts`
- Modify: `packages/plugins/src/skill-kits.ts`

**Interfaces:**
- Consumes: `s`, `SCHEMA_PRIMITIVES`, `type Infer` from `@helmx/protocol` (Task 1)
- Produces: 全仓 21 个内置插件零手写 Action/Tool JSON Schema，统一删除 `swarm/contracts.ts` 内自造的无类型 `S` 辅助对象，切换至 `@helmx/protocol` 权威 `s.*` + `Infer<T>`

- [ ] **Step 1: 迁移 `mentions.ts`、`context-receipt`、`git-diff-schemas.ts`、`plan`、`steps`、`changes`、`title`、`skill-kits.ts`**

- 将各文件内所有手写 `{ type: 'object', properties: ..., required: ..., additionalProperties: false }` 全部替换为 `s.object(...)`；
- 将 `plan/contracts.ts`、`steps/contracts.ts`、`context-receipt/contracts.ts` 中的重复输入/输出 `interface` 改为 `Infer<typeof ...>`（验证 `plan/client/types.ts`、`steps/client/types.ts`、`context-receipt/client/{index.tsx,copy.ts,models.ts}` 的 `import type` 全部通过 `tsconfig.client.json`）；
- `git-diff/git-diff-schemas.ts` 改用 `s.object`，同步让 `git-diff/git-diff-types.ts` 复用 `Infer<typeof ...>` 或保持精确类型一致。

- [ ] **Step 2: 统一 `swarm/contracts.ts` & `swarm/action-schemas.ts`（删除局部 `S` 辅助对象）**

- 删除 `packages/plugins/src/swarm/contracts.ts` 中局部手写的 `export const S = { str, int, obj, enm, ... }`；
- 将 `swarm/contracts.ts` 与 `swarm/action-schemas.ts`（307L）中全部 Schema（`dispatchInputSchema`, `createGroupInputSchema`, `updateGroupInputSchema`, `boardPostInputSchema`, `workerIdInputSchema` 等）切换至 `@helmx/protocol` 的 `s.object` / `s.string` / `s.integer` / `s.enum` / `s.optional` / `s.array`，并用 `Infer<typeof ...>` 为 `swarm/actions.ts` 与 `swarm/actions-{group,worker}.ts` 提供静态入参类型。

- [ ] **Step 3: 扫描确认 `packages/plugins/src` 零残留手写 Action/Tool JSON Schema 并跑绿全部插件测试**

Run:
```bash
rg -n "type:\s*'object'" packages/plugins/src/
```
Expected: 除 `packages/plugins/src/json-render/client/primitive-schema-form.tsx`（运行时通用 JSON Schema 表单渲染器，用于判定动态 `schema.type === 'object'`）外，**0 条**手写 Action/Tool JSON Schema 对象残留。

运行构建、类型检查与插件测试集：
```bash
pnpm --filter @helmx/plugins run build && pnpm --filter @helmx/plugins run typecheck && node scripts/test-suites.mjs --package plugins
```
Expected: `@helmx/plugins` 全包测试 100% PASS。

- [ ] **Step 4: 提交 Task 6**

```bash
git add packages/plugins/src
git commit -m "refactor(plugins): 完成其余 11 插件与 swarm 契约迁移并清零手写 JSON Schema"
```

---

### Task 7: CLI 去镜像（共享跨字段规则、`from-operations.ts` 自动前置校验与声明式表格渲染）

**Files:**
- Create: `packages/protocol/src/core-input-rules.ts`
- Modify: `packages/protocol/src/browser.ts`
- Modify: `packages/protocol/src/index.ts`
- Modify: `packages/protocol/src/core-ops/types.ts`
- Modify: `packages/protocol/test/browser-boundary.test.ts`
- Modify: `packages/hub-http/src/core-operation-router.ts`
- Modify: `packages/kernel/src/shared/request-validation.ts`
- Modify: `packages/cli/src/output.ts`
- Modify: `packages/cli/src/commands/from-operations.ts`
- Modify: `packages/cli/src/commands/{conversations-crud,conversations,nodes,asks,profiles,models,templates,plugins,artifacts}.ts`
- Test: `packages/protocol/test/core-input-rules.test.ts`

**Interfaces:**
- Consumes: `checkSchema`, `compileValidator`, `formatValidationIssues` from `@helmx/protocol` (Task 1), `CORE_OPERATIONS` (Task 3)
- Produces:
  - Browser-safe `@helmx/protocol/browser` & `@helmx/protocol`:
    - `export const FORWARD_ID_PATTERN = '^fwd-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'`
    - `export const FORWARD_ID_REGEX: RegExp`
    - `export function isValidForwardId(value: unknown): value is string`
    - `export function validateConversationListFilterInput(input: Record<string, unknown>, fail: (message: string, code: string) => never): Record<string, unknown>`
    - `export function validateConversationPaginationInput(input: { limit?: unknown; turns?: unknown; view?: unknown }, fail: (message: string, code: string) => never): { limit?: number; turns?: number; view?: 'full' | 'compact' }`
    - `export function validateConversationRuntimeModelInput(input: Record<string, unknown>, fail: (message: string, code: string) => never): { clear: true } | { model: string; thinkingLevel?: string; resetOnRunEnd?: boolean }`
  - `@helmx/cli`:
    - `formatTableHuman<T>(columns, unwrap?)` in `packages/cli/src/output.ts`（返回与 `CoreCliFormatHuman` 兼容的强类型渲染器，零泛型协变/逆变冲突、零 `any`）
    - Automatic schema pre-validation in `buildStandardCommand` (translating schema errors into `CliError(..., 'invalid_flag_value')` before HTTP calls)

- [ ] **Step 1: 编写失败测试 `packages/protocol/test/core-input-rules.test.ts`**

Create `packages/protocol/test/core-input-rules.test.ts`:
```ts
import assert from 'node:assert/strict'
import { describe, test } from 'vitest'
import {
  isValidForwardId,
  validateConversationListFilterInput,
  validateConversationPaginationInput,
  validateConversationRuntimeModelInput,
} from '../src/browser.js'

const fail = (message: string, code: string): never => {
  throw Object.assign(new Error(message), { code })
}

describe('shared core-input-rules (@helmx/protocol/browser)', () => {
  test('validateConversationListFilterInput enforces mutual exclusion and strips all=false', () => {
    assert.deepEqual(validateConversationListFilterInput({ all: false, ownedBy: 'helmx' }, fail), { ownedBy: 'helmx' })
    assert.throws(() => validateConversationListFilterInput({ all: true, parentConversationId: 1 }, fail), /mutually exclusive/)
    assert.throws(() => validateConversationListFilterInput({ topLevelOnly: true, parentConversationId: 1 }, fail), /mutually exclusive/)
    assert.throws(() => validateConversationListFilterInput({ topLevelOnly: true, all: true }, fail), /mutually exclusive/)
    assert.throws(() => validateConversationListFilterInput({ parentConversationId: 0 }, fail), /positive integer/)
  })

  test('validateConversationPaginationInput enforces limit/turns exclusivity and bounds', () => {
    assert.deepEqual(validateConversationPaginationInput({ limit: 50, view: 'compact' }, fail), { limit: 50, view: 'compact' })
    assert.throws(() => validateConversationPaginationInput({ limit: 10, turns: 5 }, fail), /mutually exclusive/)
    assert.throws(() => validateConversationPaginationInput({ limit: 501 }, fail), /1 and 500/)
    assert.throws(() => validateConversationPaginationInput({ turns: 51 }, fail), /1 and 50/)
  })

  test('validateConversationRuntimeModelInput enforces clear vs model exclusivity', () => {
    assert.deepEqual(validateConversationRuntimeModelInput({ clear: true }, fail), { clear: true })
    assert.deepEqual(
      validateConversationRuntimeModelInput({ model: ' openai/gpt-4.1 ', thinkingLevel: 'high', resetOnRunEnd: true }, fail),
      { model: 'openai/gpt-4.1', thinkingLevel: 'high', resetOnRunEnd: true },
    )
    assert.throws(() => validateConversationRuntimeModelInput({ clear: true, model: 'openai/gpt-4.1' }, fail), /cannot be combined/)
    assert.throws(() => validateConversationRuntimeModelInput({ clear: false }, fail), /only accepts true/)
    assert.throws(() => validateConversationRuntimeModelInput({}, fail), /required/)
  })

  test('isValidForwardId matches strict fwd-<uuid> contract', () => {
    assert.equal(isValidForwardId('fwd-12345678-1234-1234-1234-1234567890ab'), true)
    assert.equal(isValidForwardId('fwd-bad'), false)
    assert.equal(isValidForwardId(42), false)
  })
})
```

- [ ] **Step 2: 运行测试确认失败**

Run:
```bash
node scripts/run-tests.mjs packages/protocol/test/core-input-rules.test.ts
```
Expected: FAIL（`core-input-rules.ts` 尚未创建）。

- [ ] **Step 3: 创建 `packages/protocol/src/core-input-rules.ts` 并消除 `protocol` / `hub-http` / `kernel` 重复校验**

1. Create `packages/protocol/src/core-input-rules.ts`（零 `typebox`、浏览器安全）：
   ```ts
   /**
    * Shared cross-field input validation rules consumed by CLI, Hub-HTTP, and Kernel
    * so client-side fast-fail validation never drifts from server-side boundaries.
    */
   import { MODEL_REF_PATTERN } from './assets.js'
   import { CONVERSATION_STATUSES, MODEL_THINKING_LEVELS } from './conversation.js'

   export const FORWARD_ID_PATTERN = '^fwd-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
   export const FORWARD_ID_REGEX = new RegExp(FORWARD_ID_PATTERN)

   export function isValidForwardId(value: unknown): value is string {
     return typeof value === 'string' && FORWARD_ID_REGEX.test(value)
   }

   export type InputRuleFail = (message: string, code: string) => never

   const CONVERSATION_OWNERSHIPS = ['human', 'helmx'] as const
   const RUNTIME_MODEL_THINKING_VALUES = ['', ...MODEL_THINKING_LEVELS] as const
   const DETAIL_VIEWS = ['full', 'compact'] as const

   function checkEnum<T extends string>(value: unknown, allowed: readonly T[], flagName: string, fail: InputRuleFail): T {
     if (typeof value !== 'string' || !(allowed as readonly string[]).includes(value)) {
       fail(`--${flagName} must be one of ${allowed.join('|')}, got "${String(value)}"`, 'invalid_flag_value')
     }
     return value as T
   }

   export function validateConversationListFilterInput(
     input: Record<string, unknown>,
     fail: InputRuleFail,
   ): Record<string, unknown> {
     const all = input['all'] === true
     const topLevelOnly = input['topLevelOnly']
     const parent = input['parentConversationId']
     if (all && parent !== undefined) {
       fail('--all and --parent are mutually exclusive: cannot list all conversations and filter direct children at the same time', 'invalid_flag_value')
     }
     if (topLevelOnly === true && parent !== undefined) {
       fail('--top-level and --parent are mutually exclusive: cannot filter top-level conversations and direct children at the same time', 'invalid_flag_value')
     }
     if (topLevelOnly === true && all) {
       fail('--top-level and --all are mutually exclusive', 'invalid_flag_value')
     }
     if (parent !== undefined && (typeof parent !== 'number' || !Number.isSafeInteger(parent) || parent < 1)) {
       fail(`--parent must be a positive integer conversation ID, got "${String(parent)}"`, 'invalid_flag_value')
     }
     const next: Record<string, unknown> = { ...input }
     if (next['status'] !== undefined) next['status'] = checkEnum(next['status'], CONVERSATION_STATUSES, 'status', fail)
     if (next['ownedBy'] !== undefined) next['ownedBy'] = checkEnum(next['ownedBy'], CONVERSATION_OWNERSHIPS, 'owned-by', fail)
     if (input['all'] === false) delete next['all']
     return next
   }

   export function validateConversationPaginationInput(
     input: { limit?: unknown; turns?: unknown; view?: unknown },
     fail: InputRuleFail,
   ): { limit?: number; turns?: number; view?: 'full' | 'compact' } {
     const { limit, turns, view } = input
     if (limit !== undefined && turns !== undefined) {
       fail('--limit and --turns are mutually exclusive', 'invalid_flag_value')
     }
     if (limit !== undefined && (typeof limit !== 'number' || !Number.isSafeInteger(limit) || limit < 1 || limit > 500)) {
       fail(`--limit must be an integer between 1 and 500, got "${String(limit)}"`, 'invalid_flag_value')
     }
     if (turns !== undefined && (typeof turns !== 'number' || !Number.isSafeInteger(turns) || turns < 1 || turns > 50)) {
       fail(`--turns must be an integer between 1 and 50, got "${String(turns)}"`, 'invalid_flag_value')
     }
     return {
       ...(limit !== undefined ? { limit } : {}),
       ...(turns !== undefined ? { turns } : {}),
       ...(view !== undefined ? { view: checkEnum(view, DETAIL_VIEWS, 'view', fail) } : {}),
     }
   }

   export function validateConversationRuntimeModelInput(
     input: Record<string, unknown>,
     fail: InputRuleFail,
   ): { clear: true } | { model: string; thinkingLevel?: string; resetOnRunEnd?: boolean } {
     const clear = input['clear']
     const model = input['model']
     const thinkingLevel = input['thinkingLevel']
     const resetOnRunEnd = input['resetOnRunEnd']
     if (clear === true) {
       if (model !== undefined || thinkingLevel !== undefined || resetOnRunEnd !== undefined) {
         fail('--clear cannot be combined with --model, --thinking, or --reset-on-run-end', 'conflicting_flags')
       }
       return { clear: true }
     }
     if (clear !== undefined) {
       fail('--clear only accepts true to clear the runtime model override; omit --clear when setting --model', 'invalid_flag_value')
     }
     if (typeof model !== 'string' || model.trim() === '') {
       fail('either --model <provider/model|tier/<id>> or --clear is required', 'missing_required_flag')
     }
     const trimmedModel = model.trim()
     if (!MODEL_REF_PATTERN.test(trimmedModel)) {
       fail(`--model expects provider/model or tier/<id>, got "${model}"`, 'invalid_flag_value')
     }
     return {
       model: trimmedModel,
       ...(thinkingLevel !== undefined
         ? { thinkingLevel: checkEnum(thinkingLevel, RUNTIME_MODEL_THINKING_VALUES, 'thinking', fail) }
         : {}),
       ...(resetOnRunEnd !== undefined ? { resetOnRunEnd: Boolean(resetOnRunEnd) } : {}),
     }
   }
   ```
2. 导出 `export * from './core-input-rules.js'` 于 `packages/protocol/src/browser.ts` 与 `packages/protocol/src/index.ts`，并同步追加至 `packages/protocol/test/browser-boundary.test.ts` 的 `requiredRuntimeExports`；
3. 让 `packages/protocol/src/core-ops/types.ts`（`CORE_FORWARD_ID_SCHEMA`）与 `packages/hub-http/src/core-operation-router.ts`（删去本地 `FORWARD_ID_REGEX`）直接复用 `FORWARD_ID_PATTERN` / `FORWARD_ID_REGEX`；
4. 让 `packages/kernel/src/shared/request-validation.ts` 的 `parseDetailPagination` 直接复用 `validateConversationPaginationInput`（保持完全一致的 `ValidationError` 错误码与消息）。

- [ ] **Step 4: 在 `packages/cli/src/output.ts` 新增 `formatTableHuman<T>`、在 `from-operations.ts` 增加前置 Schema 校验，并瘦身 9 个命令文件**

1. 在 `packages/cli/src/output.ts` 新增零 `any`、无泛型变型问题的 `formatTableHuman<T>` 辅助：
   ```ts
   export function formatTableHuman<T>(
     columns: readonly TableColumn<T>[] | ((rows: readonly T[]) => readonly TableColumn<T>[]),
     unwrap?: (result: unknown) => readonly T[] | undefined,
   ): (ctx: { io: Io; json: boolean }, result: unknown) => void {
     return (ctx, result) => {
       const rows = unwrap ? unwrap(result) : Array.isArray(result) ? (result as readonly T[]) : undefined
       if (!Array.isArray(rows)) {
         printValue(ctx.io, result, ctx.json)
         return
       }
       const cols = typeof columns === 'function' ? columns(rows) : columns
       printTableColumns(ctx.io, rows, cols)
     }
   }
   ```
2. 在 `packages/cli/src/commands/from-operations.ts` 的 `CommandsFromOperationsOptions` 中新增 `readonly skipSchemaValidation?: ReadonlySet<CoreOperationKey<TOps>>`；在 `buildStandardCommand` 的 `validateInput` 之后、`resolveHttpRequestTarget` 之前运行 `compileValidator(spec.inputSchema)`，失败时抛出 `new CliError(formatValidationIssues(issues), 'invalid_flag_value')`（使标准命令在违反协议 Schema 时立即本地失败，无需发无谓 HTTP 请求，同时不覆盖 `validateInput` 显式抛出的特定 `CliError.code`）。
3. 瘦身 `packages/cli/src/commands/` 中全部重复 `validateInput`、`validateResponse` 与 `formatHuman` 表格样板：
   - `conversations-crud.ts`：删去 90 行重复 `validateConversationListInput` / `conversations.get` 分页校验 / `conversations.runtime_model` 校验，改单行委托 `validateConversationListFilterInput` / `validateConversationPaginationInput` / `validateConversationRuntimeModelInput`（`fail = (msg, code) => { throw new CliError(msg, code) }`），并将 `conversations.list` 表格切至 `formatTableHuman<ConversationSummary>(...)`；
   - `nodes.ts`：删除本地 `FORWARD_ID_RE` 与 `requireValidForwardId`（改用 `isValidForwardId`），将 `nodes.list` / `nodes.forwards` 切至 `formatTableHuman<NodeInfo>(...)` / `formatTableHuman<NodeForwardSession>(...)`，用 `checkSchema` 简化手写 `isValidConnectGuide` / `requireUpgradeCheckFields` 守卫；
   - `profiles.ts`、`models.ts`、`templates.ts`、`plugins.ts`、`asks.ts`：将重复的 `if (!Array.isArray(result)) { printResult(ctx, result); return } printTableColumns(...)` 全部收敛为 `formatTableHuman<...>(...)` 单行声明；
   - **明确不动** `packages/cli/scripts/generate-sdk-types.mjs`（保留其完整离线 `.d.ts` 生成与 CAS 缓存器，仅运行 `cli-plugin-sdk-types.test.ts` 确认新导出零回归）。

- [ ] **Step 5: 构建相关包并运行 CLI + Protocol + Hub-HTTP 测试与离线 SDK `.d.ts` 验证**

Run:
```bash
pnpm --filter @helmx/protocol run build && pnpm --filter @helmx/kernel run build && \
pnpm --filter @helmx/hub-http run build && pnpm --filter @helmx/cli run build && \
node scripts/run-tests.mjs \
  packages/protocol/test/core-input-rules.test.ts \
  packages/protocol/test/browser-boundary.test.ts \
  packages/cli/test/cli-ask.test.ts \
  packages/cli/test/cli-nodes-env.test.ts \
  packages/cli/test/cli-node-forward.test.ts \
  packages/cli/test/cli-node-upgrade.test.ts \
  packages/cli/test/cli-profiles-skills.test.ts \
  packages/cli/test/cli-plugin-governance.test.ts \
  packages/cli/test/cli-schema-flag-overrides.test.ts \
  packages/cli/test/scripts/cli-plugin-sdk-types.test.ts
```
Expected: 全部 10 个测试文件 PASS（特别确认 `cli-plugin-sdk-types.test.ts` 纯离线 shim + 真实 `@types/react` 双模式 0 诊断错误）。

- [ ] **Step 6: 提交 Task 7**

```bash
git add packages/protocol/src/core-input-rules.ts packages/protocol/src/browser.ts \
  packages/protocol/src/index.ts packages/protocol/src/core-ops/types.ts \
  packages/protocol/test/core-input-rules.test.ts packages/protocol/test/browser-boundary.test.ts \
  packages/hub-http/src/core-operation-router.ts packages/kernel/src/shared/request-validation.ts \
  packages/cli/src/output.ts packages/cli/src/commands
git commit -m "refactor(cli): 下沉跨字段校验规则至 protocol 并统一声明式表格与前置 Schema 校验"
```

---

### Task 8: 白盒校验单测表驱动收薄、SP-1 能力基线快照锁回归与全量 `pnpm verify` 验收

**Files:**
- Modify: `packages/kernel/test/ui-spec-validators.test.ts`
- Modify: `packages/kernel/test/event-validation.test.ts`
- Modify: `packages/kernel/test/ui-registry-contracts.test.ts`
- Modify: `packages/plugins/test/contracts.test.ts`
- Verify: `packages/hub/test/capability-baseline.integration.test.ts` & whole workspace

**Interfaces:**
- Consumes: All deliverables from Tasks 1–7 + SP-1 `packages/hub/test/capability-baseline.integration.test.ts`
- Produces: 收薄且覆盖等价的校验边界测试集、通过 SP-1 基线锁与 `HELMX_CLEAN_DIST=1 pnpm verify` 的洁净可合入分支

- [ ] **Step 1: 将重复白盒字段单测收敛为等价表驱动边界测试（严禁删减任何行为或安全断言）**

1. `packages/kernel/test/ui-spec-validators.test.ts`（707L → ~320L）：将逐字段复制粘贴的非法输入用例合并为 `const INVALID_SPEC_CASES: ReadonlyArray<[surface, spec, expectedMessageRe]>` 表驱动循环，100% 保留每个 surface 的全量非法路径、保留字/快捷键冲突、原型污染键（`__proto__`/`constructor`/`prototype`）与 `duplicate_command_slash` / `duplicate_command_shortcut` 409 断言。
2. `packages/kernel/test/event-validation.test.ts`（556L → ~260L）：将逐字段 `ask.upsert` / `conversation.stream` / `conversation.turn_context` / `node.changed` 的重复样板折叠为表驱动用例，100% 保留 redaction、瞬态事件拒绝、UTF-16/有限数/字符数守恒与 `LocalizedText` 空白拦截断言。
3. `packages/kernel/test/ui-registry-contracts.test.ts` 与 `packages/plugins/test/contracts.test.ts`：清理对已删除局部 `S` 辅助或已内联私有函数的白盒耦合，保留完整对外行为与契约覆盖。

- [ ] **Step 2: 跑通 SP-1 多维能力基线锁与跨包架构红线测试**

Run:
```bash
node scripts/run-tests.mjs \
  packages/hub/test/capability-baseline.integration.test.ts \
  packages/kernel/test/package-boundaries.test.ts \
  packages/protocol/test/browser-boundary.test.ts \
  packages/protocol/test/core-ops-parity.test.ts \
  packages/cli/test/scripts/cli-plugin-sdk-types.test.ts \
  packages/plugins/test/plugin-display-metadata.test.ts
```
Expected:
- `capability-baseline.integration.test.ts` 100% PASS（78 条 `CORE_OPERATIONS`、全部 `CORE_CLI_COMMAND_PATHS`、21 个内置插件的全部 Action/Tool/Route/UI Surface 及 `inputSchema` 字段名零漂移、零缺失）；
- `package-boundaries.test.ts` 100% PASS（零 `typebox` 入浏览器、零 `any`、零 `@ts-*` 抑制、16 包单向依赖完好）；
- `cli-plugin-sdk-types.test.ts` 100% PASS（外部插件离线零 `node_modules` 类型检查全绿）。

- [ ] **Step 3: 提交测试收薄**

```bash
git add packages/kernel/test packages/plugins/test
git commit -m "test(validation): 将冗余白盒校验单测收敛为等价表驱动边界测试"
```

- [ ] **Step 4: 合入最新 `main` 并执行干净全量验收与行数核账**

Run:
```bash
git merge main --no-edit
HELMX_CLEAN_DIST=1 pnpm verify
pnpm check:changed -- --base main
git diff --shortstat main..HEAD
```
Expected:
- `HELMX_CLEAN_DIST=1 pnpm verify`（含全包 build + typecheck + lint + check:hygiene + 全量 unit & integration 测试）退出码 `0`；
- `pnpm check:changed -- --base main` 退出码 `0`；
- `git diff --shortstat main..HEAD` 呈现与预算一致的净行数缩减（生产代码约 -6k+ 行，测试约 -1.5k~-2.2k 行，且为 SP-5 解锁 `web/src/lib/api.ts` -932L 删除条件）。

- [ ] **Step 5: 按 `AGENTS.md` 第 6 节合回 `main` 并回收 Worktree**

若当前为手工创建的 `/root/code/helm-worktrees/feat-sp2-typebox`（且无其他并行分支冲突）：
```bash
cd /root/code/helm
git merge --ff-only feat/sp2-typebox
git worktree remove /root/code/helm-worktrees/feat-sp2-typebox
git branch -d feat/sp2-typebox
git status --short
```
（若在宿主受管 worktree 中执行，则仅按宿主受管结单流程交付，严禁手工 `git worktree remove` 或直改 `/root/code/helm`。）
Expected: `main` 分支包含 SP-2 全部提交，工作树干净，无残留临时目录。
