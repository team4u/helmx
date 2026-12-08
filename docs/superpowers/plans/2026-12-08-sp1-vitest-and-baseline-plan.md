# SP-1: Vitest 测试基座迁移与多维防回退基线锁实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 将全仓 635 个 `node:test` 测试文件与自研 ~6k 行四池测试调度框架无损迁移至 Vitest Workspace Projects（100% 测试全绿、净砍 ~10k 行脚本与超时样板），并建立覆盖 HTTP/CLI/21 插件表面及 URL Hash/Storage/SSE 协议的多维防回退基线锁。

**Architecture:** 在根目录建立单一 `vitest.config.ts`，用 `isolated`、`dom`、`node` 三个 forks 项目池 1:1 承接既有进程隔离、Happy-DOM 与 Node 共享执行环境，全局统一 `testTimeout: 60_000` / `hookTimeout: 60_000`；将 `scripts/run-tests.mjs` 与 `scripts/test-suites.mjs` 收薄为百行级 Vitest 进程包装器（保留 `NODE_PATH` 回退、零 `HELMX_*` 注入、`unit/integration/all` 分档与进程组清理语义，100% 兼容既有 CI/工作流入口），一次性用 AST 转换全仓测试并删除旧分片/纯度缓存/超时卫生规则，最后落地双层能力与协议基线测试。

**Tech Stack:** Node.js `>=24.12.0`、`pnpm@12.16.1`、`vitest`（`pool: 'forks'`）、`node:assert/strict`、`@happy-dom/global-registrator`、TypeScript Compiler API（用于静态卫生检查与一次性 AST 转换）。

## Global Constraints

- **Worktree 隔离铁律**：严禁在主仓 `/root/code/helm` 直接改代码，严禁使用 `/tmp`；若宿主未分配受管 worktree，必须在 `/root/code/helm-worktrees/feat-sp1-vitest`（分支 `feat/sp1-vitest`）中实施，临时脚本仅限放工作树 `node_modules/.cache/` 并在提交前删除。
- **不兼容、不留迁移残余**：严禁在生产或测试基座保留 `node:test` 向后兼容垫片（如 `ctx.after = ctx.onTestFinished`）或提交一次性迁移脚本；测试与 `@helmx/test-kit` 直接采用原生 Vitest 契约。
- **环境纯净红线**：测试运行器严禁向子进程注入任何 `HELMX_*` 环境变量（`packages/kernel/test/env-registry-races.test.ts` 强依赖宿主 `HELMX_*` 为空）；必须保留 `<repoRoot>/node_modules/.pnpm/node_modules` 的 `NODE_PATH` 回退以支持临时目录外部插件解析 `@helmx/protocol`。
- **单模块身份红线**：`vitest.config.ts` 必须对齐 `tsconfig.dev.json` 的源码路径别名（`@helmx/kernel`、`@helmx/platform`、`@helmx/plugins` 指向各自 `src/`），防止 `dist/` 与 `src/` 双模块实例导致 `instanceof` 失效。
- **零行为删减**：SP-1 只做测试框架迁移、剔除已删旧分片器的专属元测试及剥离冗余 `{ timeout: 60_000 }`，**严禁删减任何产品功能测试断言**。
- **提交规范**：使用中文 Conventional Commits，严禁附加 `Co-Authored-By`。

---

## File Structure

### 新建文件
- `vitest.config.ts`：根级 Vitest 三池配置（`isolated` / `dom` / `node`、并发上限、`tsconfig.dev.json` 别名、60s 全局超时）。
- `scripts/vitest-setup.mjs`：Vitest worker 级预加载（引入 `safe-test-assert.mjs` 防 DOM/Fiber OOM；每文件/用例后恢复 `process.env`、`console`、`fetch`、`vi.restoreAllMocks()`、`vi.useRealTimers()`，并在已注册 Happy-DOM 的 worker 中执行 `resetHappyDom()`）。
- `packages/hub/test/capability-baseline.integration.test.ts`：锁定全量 `CORE_OPERATIONS`（HTTP + CLI 映射）与 21 个默认内置插件（Action / Tool / UI Surface）签名的集成基线测试。
- `packages/hub/test/fixtures/capability-baseline.json`：由基线测试校验的确定性 JSON 快照。
- `packages/web/test/protocol-persistence-baseline.test.ts`：锁定 URL Hash 深链双向编解码与 `@helmx/ui` `UiStateStore`（`helmx:state:v1:` 存储键格式、`local/session/hybrid` 三层读写与 `conv:<id>` 作用域驱逐）的协议基线测试。

### 修改文件
- `package.json`：根 `devDependencies` 新增 `vitest`；`test:force-exit` 对齐 Vitest 参数，其余 `test*` / `verify` / `check:*` 命令名保持 100% 兼容。
- `tsconfig.scripts.json`：确保新增 `scripts/vitest-setup.mjs` 通过 `checkJs` 类型检查。
- `packages/test-kit/src/node.ts`：`CleanupRegistrar` 接口由 `after(...)` 切换为 Vitest 原生 `onTestFinished(fn: () => void | Promise<void>): void`（同步调整 `registerClosableTempDir` 等内部调用）。
- `packages/test-kit/src/http.ts`：`autoRegisterCleanup.after(...)` 改为 `autoRegisterCleanup.onTestFinished(...)`。
- `packages/plugins/test/helpers/swarm-integration-env.ts`：移除 `import type { TestContext } from 'node:test'`，改用 `@helmx/test-kit/node` 的 `CleanupRegistrar`（`onTestFinished`）。
- `scripts/lib/test-runtime.mjs`：移除 `resolveTsxDirectRunnerArgs` 与 `dom-shard-preload.mjs` 注入，保留 `buildTestWorkerEnv`（`NODE_PATH` 回退、`--max-old-space-size=1536`、`NODE_COMPILE_CACHE`、零 `HELMX_*` 注入）与 `suiteTimeoutMs`。
- `scripts/lib/workspace-meta.mjs`：在 `FULL_TIER_TRIGGERS` 中加入 `'vitest.config.ts'`，确保修改根 Vitest 配置触发全量分档回归。
- `scripts/run-tests.mjs`：重写为 ~90 行跨平台 Vitest 单次执行包装器（挂载 `process-supervisor.mjs` 总超时与进程树回收）。
- `scripts/test-suites.mjs`：重写为 ~120 行分档枚举器（严格保留 `SUITES` `unit ∪ integration == all` 无遗漏无重叠不变量、`--package`、`--files`、`--force-process-isolation`，底层委托 `run-tests.mjs` / Vitest）。
- `scripts/lib/test-hygiene.mjs` & `scripts/lib/test-hygiene.d.mts` & `scripts/check-test-hygiene.mjs`：删除 `node:test` 专属的 `timeout-missing` / `subtest-timeout-missing` / `hook-timeout-missing`，新增 `no-node-test-import`，并将 `skip-without-reason` 适配 Vitest（允许 `t.skip('reason')`，拦截无理由 `test.skip` / `it.skip` / `describe.skip` / `t.skip()` / `{ skip: true }`）。
- `packages/cli/test/scripts/{build-runner.test.ts,build-runner-test-suites.test.ts,build-runner-runtime.test.ts,build-runner-build-verify.test.ts,check-changed.test.ts,cli-plugin-sdk-types.test.ts,release-script.test.ts}`：移除已删旧分片器测试段，保留有效构建/分档/检查测试并迁至 Vitest。
- `packages/*/test/**/*.test.{ts,tsx}`（全部测试文件）：由一次性 AST 转换迁至 `vitest` API 并剥离默认 `{ timeout: 60_000 }`。
- `AGENTS.md` & `.github/workflows/ci.yml`：同步第 5 节测试规范说明与注释。

### 删除文件（共 10 个文件，约 3,450+ 行）
- `scripts/lib/test-sharding.mjs` & `scripts/lib/test-sharding.d.mts`
- `scripts/lib/shard-worker.mjs`
- `scripts/lib/dom-shard-preload.mjs`
- `scripts/lib/test-timings.mjs` & `scripts/lib/test-timings.d.mts`
- `scripts/lib/timing-reporter.mjs`
- `scripts/lib/tsx-cache-hygiene.mjs` & `scripts/lib/tsx-cache-hygiene.d.mts`
- `packages/cli/test/scripts/build-runner-shard-worker.test.ts`

---

### Task 1: 初始化隔离 Worktree、安装 Vitest 并打通 `@helmx/test-kit` 原生契约

**Files:**
- Modify: `package.json`
- Create: `vitest.config.ts`
- Create: `scripts/vitest-setup.mjs`
- Modify: `packages/test-kit/src/node.ts`
- Modify: `packages/test-kit/src/http.ts`
- Modify: `packages/test-kit/test/test-kit.test.ts`

**Interfaces:**
- Consumes: `scripts/lib/safe-test-assert.mjs`, `scripts/lib/test-concurrency.mjs` (`resolveTestConcurrency`)
- Produces:
  - `CleanupRegistrar` in `@helmx/test-kit/node`: `{ onTestFinished: (fn: () => void | Promise<void>) => void }`
  - Root `vitest.config.ts` workspace projects (`isolated`, `dom`, `node`)

- [ ] **Step 1: 核验或创建独立 Git Worktree 并完成首轮构建**

Run:
```bash
pwd && git worktree list --porcelain
```
若当前位于主仓 `/root/code/helm`（非受管独立 worktree），立即创建并进入独立 worktree（后续所有步骤均在该 worktree 内执行）：
```bash
git worktree add -b feat/sp1-vitest /root/code/helm-worktrees/feat-sp1-vitest main
cd /root/code/helm-worktrees/feat-sp1-vitest
pnpm install --prefer-offline && pnpm build
```
Expected: `pnpm build` 退出码 `0`。

- [ ] **Step 2: 安装 `vitest` 到根 `devDependencies`**

Run（在 worktree 根目录）：
```bash
pnpm add -Dw vitest@^3.2.4
```
同时检查根 `package.json` 中 `"test:force-exit"`，将其从：
```json
"test:force-exit": "node scripts/test-suites.mjs all -- --test-force-exit",
```
更新为：
```json
"test:force-exit": "node scripts/test-suites.mjs all -- --forceExit",
```
Expected: `node_modules/vitest` 安装成功。

- [ ] **Step 3: 创建 `scripts/vitest-setup.mjs` 与 `vitest.config.ts`**

Create `scripts/vitest-setup.mjs`:
```js
/**
 * Vitest worker-level setup:
 * 1. Installs safe-test-assert guard so failing node:assert checks on DOM/React Fiber never OOM;
 * 2. Restores process.env keys, console.{log,warn,error}, globalThis.fetch, mocks, and fake timers after each test;
 * 3. Resets shared Happy-DOM state between files when running inside a DOM worker.
 */
import './lib/safe-test-assert.mjs';
import { afterAll, afterEach, vi } from 'vitest';

const baselineEnv = { ...process.env };
const baselineFetch = globalThis.fetch;
const baselineConsole = {
  log: console.log,
  warn: console.warn,
  error: console.error,
};

function restoreEnvAndGlobals() {
  for (const key of Object.keys(process.env)) {
    if (!(key in baselineEnv)) {
      delete process.env[key];
    }
  }
  for (const [key, val] of Object.entries(baselineEnv)) {
    if (process.env[key] !== val) {
      process.env[key] = val;
    }
  }
  console.log = baselineConsole.log;
  console.warn = baselineConsole.warn;
  console.error = baselineConsole.error;
  if (globalThis.window === undefined && globalThis.fetch !== baselineFetch) {
    globalThis.fetch = baselineFetch;
  }
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  restoreEnvAndGlobals();
});

afterAll(async () => {
  restoreEnvAndGlobals();
  if (globalThis.window !== undefined && globalThis.document !== undefined) {
    try {
      const { resetHappyDom } = await import('../packages/test-kit/src/dom.ts');
      resetHappyDom();
    } catch {
      // Ignore if dom helper was not loaded in this worker.
    }
  }
});
```

Create `vitest.config.ts`:
```ts
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vitest/config'
import { resolveTestConcurrency } from './scripts/lib/test-concurrency.mjs'

const rootDir = path.dirname(fileURLToPath(import.meta.url))
const maxWorkers = resolveTestConcurrency(process.env)
const forceIsolate = process.env.VITEST_FORCE_ISOLATE === '1'

const ISOLATED_FILES = [
  'packages/node/test/node-cli-sigint.test.ts',
]

const DOM_GLOBS = [
  'packages/ui/test/**/*.test.{ts,tsx}',
  'packages/web/test/**/*.test.{ts,tsx}',
  'packages/plugin-client/test/**/*.test.{ts,tsx}',
  'packages/plugins/test/**/*.test.tsx',
]

const sharedResolve = {
  alias: [
    { find: /^@helmx\/kernel$/, replacement: path.join(rootDir, 'packages/kernel/src/index.ts') },
    { find: /^@helmx\/kernel\/testing$/, replacement: path.join(rootDir, 'packages/kernel/src/testing.ts') },
    { find: /^@helmx\/platform$/, replacement: path.join(rootDir, 'packages/platform/src/index.ts') },
    { find: /^@helmx\/platform\/testing$/, replacement: path.join(rootDir, 'packages/platform/src/testing.ts') },
    { find: /^@helmx\/plugins$/, replacement: path.join(rootDir, 'packages/plugins/src/index.ts') },
    { find: /^@helmx\/plugins\/(.*)$/, replacement: path.join(rootDir, 'packages/plugins/src/$1') },
  ],
}

const sharedTestConfig = {
  testTimeout: 60_000,
  hookTimeout: 60_000,
  teardownTimeout: 60_000,
  setupFiles: [path.join(rootDir, 'scripts/vitest-setup.mjs')],
  pool: 'forks' as const,
  execArgv: ['--max-old-space-size=1536'],
  passWithNoTests: false,
}

export default defineConfig({
  resolve: sharedResolve,
  test: {
    ...sharedTestConfig,
    maxWorkers,
    projects: [
      {
        resolve: sharedResolve,
        test: {
          ...sharedTestConfig,
          name: 'isolated',
          environment: 'node',
          include: ISOLATED_FILES,
          isolate: true,
        },
      },
      {
        resolve: sharedResolve,
        test: {
          ...sharedTestConfig,
          name: 'dom',
          environment: 'node',
          include: DOM_GLOBS,
          exclude: ['**/node_modules/**', '**/dist/**', ...ISOLATED_FILES],
          isolate: forceIsolate,
        },
      },
      {
        resolve: sharedResolve,
        test: {
          ...sharedTestConfig,
          name: 'node',
          environment: 'node',
          include: ['packages/*/test/**/*.test.ts'],
          exclude: ['**/node_modules/**', '**/dist/**', ...ISOLATED_FILES, ...DOM_GLOBS],
          isolate: forceIsolate,
        },
      },
    ],
  },
})
```

- [ ] **Step 4: 更新 `@helmx/test-kit` 的 `CleanupRegistrar` 为 `onTestFinished` 并迁移 `test-kit.test.ts`**

Modify `packages/test-kit/src/node.ts`:
- 将 `CleanupRegistrar` 定义改为：
```ts
/** Test context that supports registering `onTestFinished` cleanup callbacks (Vitest `TestContext`). */
export interface CleanupRegistrar {
  onTestFinished: (fn: () => void | Promise<void>) => void
}
```
- 将 `packages/test-kit/src/node.ts` 内所有 `t.after(`（包括 `useTempDir` 与 `registerClosableTempDir`）改为 `t.onTestFinished(`。
- 将 `packages/test-kit/src/http.ts` 中 `options?.autoRegisterCleanup?.after(...)` 改为 `options?.autoRegisterCleanup?.onTestFinished(...)`。
- 更新 `packages/test-kit/test/test-kit.test.ts`：
  1. `import { test, type TestContext } from 'node:test'` → `import { describe, test, type TestContext } from 'vitest'`；
  2. 移除所有 `{ timeout: 60_000 }`；
  3. 将 `t.after(` 改为 `t.onTestFinished(`，测试桩对象 `{ after: (fn) => ... }` 改为 `{ onTestFinished: (fn) => ... }`；
  4. 将文件内的嵌套 `await t.test('...', async () => { ... })` 展平为独立 `test(...)` 或顺序断言块。

- [ ] **Step 5: 重新构建 `@helmx/test-kit` 并用 Vitest 跑通 `test-kit.test.ts`**

Run:
```bash
pnpm --filter @helmx/test-kit run build && pnpm exec vitest run packages/test-kit/test/test-kit.test.ts
```
Expected: `packages/test-kit/test/test-kit.test.ts` 全部用例 PASS。

- [ ] **Step 6: 提交 Task 1**

```bash
git add package.json pnpm-lock.yaml vitest.config.ts scripts/vitest-setup.mjs packages/test-kit
git commit -m "refactor(test-kit): 引入 Vitest 三池配置并切换 CleanupRegistrar 至原生契约"
```

---

### Task 2: 重写轻量 `run-tests.mjs` / `test-suites.mjs`、清理旧分片调度脚本并更新构建脚本元测试

**Files:**
- Modify: `scripts/lib/test-runtime.mjs`
- Modify: `scripts/lib/test-runtime.d.mts`
- Modify: `scripts/lib/workspace-meta.mjs`
- Modify: `scripts/run-tests.mjs`
- Modify: `scripts/test-suites.mjs`
- Delete: `scripts/lib/test-sharding.mjs`, `scripts/lib/test-sharding.d.mts`, `scripts/lib/shard-worker.mjs`, `scripts/lib/dom-shard-preload.mjs`, `scripts/lib/test-timings.mjs`, `scripts/lib/test-timings.d.mts`, `scripts/lib/timing-reporter.mjs`, `scripts/lib/tsx-cache-hygiene.mjs`, `scripts/lib/tsx-cache-hygiene.d.mts`
- Delete: `packages/cli/test/scripts/build-runner-shard-worker.test.ts`
- Modify: `packages/cli/test/scripts/build-runner.test.ts`, `packages/cli/test/scripts/build-runner-test-suites.test.ts`, `packages/cli/test/scripts/build-runner-runtime.test.ts`, `packages/cli/test/scripts/build-runner-build-verify.test.ts`

**Interfaces:**
- Consumes: `scripts/lib/process-supervisor.mjs`, `scripts/lib/test-tiers.mjs`, `scripts/lib/test-concurrency.mjs`, `scripts/lib/workspace-meta.mjs`
- Produces:
  - `node scripts/run-tests.mjs [--force-process-isolation] <vitest-args-or-files...>`
  - `node scripts/test-suites.mjs <unit|integration|all|--package <pkgDir>|--files <path...>> [--force-process-isolation] [-- <extra-vitest-args...>]`

- [ ] **Step 1: 收薄 `scripts/lib/test-runtime.mjs`（移除 `tsx` / `dom-shard-preload` 耦合，保留纯净环境构造）**

将 `scripts/lib/test-runtime.mjs` 更新为（并同步更新 `scripts/lib/test-runtime.d.mts` 的导出签名，删除 `resolveTsxDirectRunnerArgs` 与 `enableDomPreload`）：
```js
/**
 * Shared test-runner runtime helpers for `scripts/run-tests.mjs` and `scripts/test-suites.mjs`.
 *
 * Guarantees:
 * - Never injects any `HELMX_*` environment variables (`env-registry-races.test.ts` invariant);
 * - Exits 2 on invalid `HELMX_TEST_SUITE_TIMEOUT_MS`;
 * - Preserves `NODE_PATH` `.pnpm/node_modules` fallback (for temp-dir external plugins) and V8 compile cache.
 */
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { SIGNAL_EXIT_CODES, signalToExitCode } from './process-supervisor.mjs';

export { SIGNAL_EXIT_CODES, signalToExitCode };

export const DEFAULT_SUITE_TIMEOUT_MS = 10 * 60 * 1000;
export const DEFAULT_TEST_HEAP_MB = 1536;

export function formatDiag(prefix, message) {
  return `[${prefix}] ${message}`;
}

export function createDiagLogger(prefix, write = (line) => console.error(line)) {
  return (message) => write(formatDiag(prefix, message));
}

export function parseSuiteTimeoutMs(raw, defaultMs = DEFAULT_SUITE_TIMEOUT_MS) {
  if (raw === undefined || raw === '') return defaultMs;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0 || Math.floor(n) !== n) {
    throw new RangeError(`invalid HELMX_TEST_SUITE_TIMEOUT_MS (positive integer ms required): ${raw}`);
  }
  return n;
}

export function suiteTimeoutMs(opts = {}) {
  const { env = process.env, prefix = 'test-runtime', defaultMs = DEFAULT_SUITE_TIMEOUT_MS, onInvalid } = opts;
  try {
    return parseSuiteTimeoutMs(env.HELMX_TEST_SUITE_TIMEOUT_MS, defaultMs);
  } catch (err) {
    const formatted = formatDiag(prefix, err instanceof Error ? err.message : String(err));
    if (onInvalid) return onInvalid(formatted);
    console.error(formatted);
    process.exit(2);
  }
}

export function pnpmFallbackNodePath(repoRoot) {
  const fallback = path.join(repoRoot, 'node_modules', '.pnpm', 'node_modules');
  return existsSync(fallback) ? fallback : '';
}

export function resolveVitestCli(repoRoot) {
  const req = createRequire(path.join(repoRoot, 'package.json'));
  const pkgPath = req.resolve('vitest/package.json');
  const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
  const bin = typeof pkg.bin === 'string' ? pkg.bin : pkg.bin?.vitest;
  return path.resolve(path.dirname(pkgPath), bin ?? 'vitest.mjs');
}

export function buildTestWorkerEnv(opts) {
  const { repoRoot, baseEnv = process.env, forceIsolate = false } = opts;
  const env = { ...baseEnv };
  const fallback = pnpmFallbackNodePath(repoRoot);
  if (fallback) {
    env.NODE_PATH = baseEnv.NODE_PATH ? `${fallback}${path.delimiter}${baseEnv.NODE_PATH}` : fallback;
  }
  if (env.NODE_COMPILE_CACHE === undefined) {
    env.NODE_COMPILE_CACHE = path.join(repoRoot, 'node_modules', '.cache', 'v8-compile-cache');
  }
  if (forceIsolate) {
    env.VITEST_FORCE_ISOLATE = '1';
  }
  const existing = env.NODE_OPTIONS?.trim() ?? '';
  if (!/(?:^|\s)--max-old-space-size(?:=|\s|$)/.test(existing)) {
    env.NODE_OPTIONS = existing
      ? `${existing} --max-old-space-size=${DEFAULT_TEST_HEAP_MB}`
      : `--max-old-space-size=${DEFAULT_TEST_HEAP_MB}`;
  }
  return env;
}
```
同步将 `scripts/lib/test-runtime.d.mts` 中的导出声明对齐上述函数（新增 `resolveVitestCli(repoRoot: string): string`，`buildTestWorkerEnv` 参数更新为 `{ repoRoot: string; baseEnv?: NodeJS.ProcessEnv; forceIsolate?: boolean }`，移除 `resolveTsxDirectRunnerArgs`）。并在 `scripts/lib/workspace-meta.mjs` 的 `FULL_TIER_TRIGGERS` 集合中追加 `'vitest.config.ts'`。

- [ ] **Step 2: 重写 `scripts/run-tests.mjs` 与 `scripts/test-suites.mjs`**

Rewrite `scripts/run-tests.mjs`:
```js
#!/usr/bin/env node
/**
 * Cross-platform single-invocation Vitest runner with total suite timeout & process-tree cleanup.
 * Usage: node scripts/run-tests.mjs [--force-process-isolation] [--kill-grace-ms=<ms>] <files-or-vitest-flags...>
 */
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createParentDeathWatchdog,
  DEFAULT_GROUP_POLL_MS,
  DEFAULT_KILL_GRACE_MS,
  groupAlive,
  signalToExitCode,
  terminateProcessTree,
  watchDrain,
} from './lib/process-supervisor.mjs';
import {
  buildTestWorkerEnv,
  createDiagLogger,
  resolveVitestCli,
  suiteTimeoutMs,
} from './lib/test-runtime.mjs';

const LAST_RESORT_MS = 15_000;
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const log = createDiagLogger('run-tests');

export async function runVitestSupervised({ argv, forceIsolate = false, killGraceMs = DEFAULT_KILL_GRACE_MS, prefix = 'run-tests' }) {
  const stepLog = createDiagLogger(prefix);
  const timeoutMs = suiteTimeoutMs({ prefix });
  const vitestCli = resolveVitestCli(repoRoot);
  const env = buildTestWorkerEnv({ repoRoot, forceIsolate });
  const isWin = process.platform === 'win32';

  const child = spawn(
    process.execPath,
    [vitestCli, 'run', '--config', path.join(repoRoot, 'vitest.config.ts'), ...argv],
    {
      cwd: repoRoot,
      env,
      stdio: 'inherit',
      detached: !isWin,
      windowsHide: true,
    },
  );

  const watchdog = createParentDeathWatchdog(() => (child.pid ? [child.pid] : []));
  let timedOut = false;
  let forwardedExitCode = null;

  const armTermination = (reasonCode) => {
    if (forwardedExitCode === null) forwardedExitCode = reasonCode;
    if (child.pid) {
      terminateProcessTree(child.pid, { graceMs: killGraceMs });
    }
  };

  const timer = setTimeout(() => {
    timedOut = true;
    stepLog(`suite timed out after ${timeoutMs}ms; terminating process tree`);
    armTermination(124);
  }, timeoutMs);
  timer.unref();

  const onSig = (sig) => {
    armTermination(signalToExitCode(sig));
  };
  process.on('SIGINT', onSig);
  process.on('SIGTERM', onSig);

  return new Promise((resolve) => {
    child.on('exit', (code, signal) => {
      clearTimeout(timer);
      process.off('SIGINT', onSig);
      process.off('SIGTERM', onSig);
      watchdog.stop();

      const finalCode = timedOut
        ? 124
        : forwardedExitCode !== null
          ? forwardedExitCode
          : signal
            ? signalToExitCode(signal)
            : (code ?? 1);

      if (!isWin && child.pid && groupAlive(child.pid)) {
        watchDrain({
          isAlive: () => groupAlive(child.pid),
          pollMs: DEFAULT_GROUP_POLL_MS,
          lastResortMs: LAST_RESORT_MS,
          onSettled: () => resolve(finalCode),
        });
        return;
      }
      resolve(finalCode);
    });
  });
}

if (path.resolve(process.argv[1] ?? '') === fileURLToPath(import.meta.url)) {
  const raw = process.argv.slice(2);
  let forceIsolate = false;
  let killGraceMs = DEFAULT_KILL_GRACE_MS;
  const passthrough = [];
  for (let i = 0; i < raw.length; i += 1) {
    const arg = raw[i];
    if (arg === '--' && i === 0) continue;
    if (arg === '--force-process-isolation') {
      forceIsolate = true;
    } else if (arg.startsWith('--kill-grace-ms=')) {
      const n = Number(arg.slice('--kill-grace-ms='.length));
      if (!Number.isInteger(n) || n <= 0) {
        log(`invalid --kill-grace-ms (positive integer ms required): ${arg}`);
        process.exit(2);
      }
      killGraceMs = n;
    } else {
      passthrough.push(arg);
    }
  }
  if (passthrough.length === 0) {
    log('usage: node scripts/run-tests.mjs <test-file-or-vitest-arg...>');
    process.exit(2);
  }
  const code = await runVitestSupervised({ argv: passthrough, forceIsolate, killGraceMs, prefix: 'run-tests' });
  process.exit(code);
}
```

Rewrite `scripts/test-suites.mjs`:
```js
#!/usr/bin/env node
/**
 * Tiered test entry point (`unit` | `integration` | `all` | `--package <dir>` | `--files <path...>`)
 * backed by Vitest Workspace Projects (`vitest.config.ts`).
 *
 * Preserves the strict disjointness & complete-coverage invariant across `SUITES.unit` and
 * `SUITES.integration` so no new package or nested test directory can ever be silently skipped.
 */
import { existsSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createDiagLogger } from './lib/test-runtime.mjs';
import { SUITES, TEST_SUFFIXES } from './lib/test-tiers.mjs';
import { testFilesOfPackage } from './lib/workspace-meta.mjs';
import { runVitestSupervised } from './run-tests.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const packagesDir = path.join(repoRoot, 'packages');
const log = createDiagLogger('test-suites');

export function enumerateEntryFiles(root, entry) {
  const relDir = entry.includes('/') ? entry : path.join(entry, 'test');
  const dir = path.join(root, 'packages', relDir);
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch (err) {
    throw new Error(`cannot read ${dir}: ${err instanceof Error ? err.message : String(err)}`);
  }
  return entries
    .filter((e) => e.isFile() && TEST_SUFFIXES.some((s) => e.name.endsWith(s)))
    .map((e) => `packages/${relDir.split(path.sep).join('/')}/${e.name}`)
    .sort();
}

export function assertSuitePartitionInvariant(root = repoRoot) {
  const unitFiles = SUITES.unit.flatMap((e) => enumerateEntryFiles(root, e));
  const integrationFiles = SUITES.integration.flatMap((e) => enumerateEntryFiles(root, e));
  const combined = new Set([...unitFiles, ...integrationFiles]);
  if (combined.size !== unitFiles.length + integrationFiles.length) {
    throw new Error('SUITES.unit and SUITES.integration have overlapping test files');
  }

  const pkgDirs = readdirSync(path.join(root, 'packages'), { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .map((e) => e.name)
    .sort();
  const actualAll = pkgDirs.flatMap((pkg) => testFilesOfPackage(root, pkg)).sort();

  const missing = actualAll.filter((f) => !combined.has(f));
  const extra = [...combined].filter((f) => !actualAll.includes(f));
  if (missing.length > 0 || extra.length > 0) {
    throw new Error(
      `SUITES partition mismatch vs packages/*/test (missing: ${missing.join(', ') || 'none'}; extra: ${extra.join(', ') || 'none'})`,
    );
  }
  return { unitFiles, integrationFiles, allFiles: actualAll };
}

export function resolveSuiteSelection(rawArgs, root = repoRoot) {
  const args = rawArgs[0] === '--' ? rawArgs.slice(1) : [...rawArgs];
  let forceIsolate = false;
  const positional = [];
  const passthrough = [];
  let inPassthrough = false;

  for (let i = 0; i < args.length; i += 1) {
    const a = args[i];
    if (!inPassthrough && a === '--') {
      inPassthrough = true;
      continue;
    }
    if (inPassthrough) {
      passthrough.push(a);
      continue;
    }
    if (a === '--force-process-isolation') {
      forceIsolate = true;
    } else {
      positional.push(a);
    }
  }

  const { unitFiles, integrationFiles, allFiles } = assertSuitePartitionInvariant(root);
  const mode = positional[0];

  if (mode === 'unit') {
    return { files: unitFiles, passthrough, forceIsolate };
  }
  if (mode === 'integration') {
    return { files: integrationFiles, passthrough, forceIsolate };
  }
  if (mode === 'all') {
    return { files: allFiles, passthrough, forceIsolate };
  }
  if (mode === '--package') {
    const pkg = positional[1];
    if (!pkg || positional.length > 2) {
      throw new Error('usage: test-suites.mjs --package <pkgDir>');
    }
    const files = testFilesOfPackage(root, pkg);
    if (files.length === 0) {
      throw new Error(`unknown or test-empty package directory: ${pkg}`);
    }
    return { files, passthrough, forceIsolate };
  }
  if (mode === '--files') {
    const rawFiles = positional.slice(1);
    if (rawFiles.length === 0) {
      throw new Error('usage: test-suites.mjs --files <path...>');
    }
    const normalized = rawFiles.map((f) => {
      const abs = path.resolve(root, f);
      const rel = path.relative(root, abs).split(path.sep).join('/');
      if (rel.startsWith('..') || path.isAbsolute(rel) || !existsSync(abs)) {
        throw new Error(`test file missing or outside repo: ${f}`);
      }
      return rel;
    });
    return { files: [...new Set(normalized)].sort(), passthrough, forceIsolate };
  }

  throw new Error(
    'usage: node scripts/test-suites.mjs <unit|integration|all|--package <pkgDir>|--files <path...>> [--force-process-isolation] [-- <vitest-args...>]',
  );
}

if (path.resolve(process.argv[1] ?? '') === fileURLToPath(import.meta.url)) {
  let selection;
  try {
    selection = resolveSuiteSelection(process.argv.slice(2), repoRoot);
  } catch (err) {
    log(err instanceof Error ? err.message : String(err));
    process.exit(2);
  }
  const code = await runVitestSupervised({
    argv: [...selection.passthrough, ...selection.files],
    forceIsolate: selection.forceIsolate,
    prefix: 'test-suites',
  });
  process.exit(code);
}
```

- [ ] **Step 3: 删除已废弃的旧分片/缓存脚本及 `build-runner-shard-worker.test.ts`**

Run:
```bash
git rm \
  scripts/lib/test-sharding.mjs \
  scripts/lib/test-sharding.d.mts \
  scripts/lib/shard-worker.mjs \
  scripts/lib/dom-shard-preload.mjs \
  scripts/lib/test-timings.mjs \
  scripts/lib/test-timings.d.mts \
  scripts/lib/timing-reporter.mjs \
  scripts/lib/tsx-cache-hygiene.mjs \
  scripts/lib/tsx-cache-hygiene.d.mts \
  packages/cli/test/scripts/build-runner-shard-worker.test.ts
```

- [ ] **Step 4: 更新 `packages/cli/test/scripts/build-runner*.test.ts` 至 Vitest 并验证新运行器**

1. `packages/cli/test/scripts/build-runner.test.ts`：迁至 `import { test } from 'vitest'`（移除 `{ timeout: 60_000 }`），保留 `pruneDist` 与 `test-concurrency.mjs` 测试，删除针对已删 `test-sharding.mjs` / `test-timings.mjs` / `tsx-cache-hygiene.mjs` 的用例。
2. `packages/cli/test/scripts/build-runner-test-suites.test.ts`：重写为测试 `assertSuitePartitionInvariant` 与 `resolveSuiteSelection`（校验 `unit`/`integration`/`all` 覆盖不变量、`--package`、`--files` 越界拒绝码 `2`、`--force-process-isolation`）以及通过 `node scripts/run-tests.mjs packages/test-kit/test/test-kit.test.ts` 的真实端到端退出码测试。
3. `packages/cli/test/scripts/build-runner-runtime.test.ts` & `build-runner-build-verify.test.ts`：将 `node:test` 导入改为 `vitest`，移除已删 `resolveTsxDirectRunnerArgs` / `enableDomPreload` 测试段，补充 `resolveVitestCli` 与 `VITEST_FORCE_ISOLATE` 断言。

- [ ] **Step 5: 用新 `scripts/run-tests.mjs` 与 `scripts/test-suites.mjs` 验证上述元测试**

Run:
```bash
node scripts/test-suites.mjs --files \
  packages/test-kit/test/test-kit.test.ts \
  packages/cli/test/scripts/build-runner.test.ts \
  packages/cli/test/scripts/build-runner-test-suites.test.ts \
  packages/cli/test/scripts/build-runner-runtime.test.ts \
  packages/cli/test/scripts/build-runner-build-verify.test.ts
```
Expected: 5 个测试文件全部 PASS，退出码 `0`。

- [ ] **Step 6: 提交 Task 2**

```bash
git add scripts packages/cli/test/scripts
git commit -m "refactor(scripts): 用轻量 Vitest 包装器替换 4.6k 行自研四池分片调度框架"
```

---

### Task 3: 全仓 630+ 个测试文件 AST 迁移至 Vitest 并跑绿 `unit` + `integration`

**Files:**
- Modify: `packages/plugins/test/helpers/swarm-integration-env.ts`
- Modify: `packages/*/test/**/*.test.{ts,tsx}`（全仓所有剩余 `node:test` 测试文件）

**Interfaces:**
- Consumes: `vitest` (`test`, `it`, `describe`, `beforeAll`, `afterAll`, `beforeEach`, `afterEach`, `vi`, `type TestContext`), `CleanupRegistrar` from `@helmx/test-kit/node`
- Produces: 全仓零 `node:test` 依赖、零冗余 `{ timeout: 60_000 }` 的纯净 Vitest 测试集

- [ ] **Step 1: 更新共享辅助 `packages/plugins/test/helpers/swarm-integration-env.ts`**

在 `packages/plugins/test/helpers/swarm-integration-env.ts` 中：
- 将 `import type { TestContext } from 'node:test'` 替换为 `import type { CleanupRegistrar } from '@helmx/test-kit/node'`；
- 将文件内所有参数类型 `t: TestContext` 更新为 `t: CleanupRegistrar`，所有 `t.after(...)` 更新为 `t.onTestFinished(...)`（去除第二参数 `{ timeout: 60_000 }`）。

- [ ] **Step 2: 在 `node_modules/.cache/vitest-codemod.mjs` 运行一次性 TypeScript AST 批量迁移并立即删除脚本**

创建临时脚本 `node_modules/.cache/vitest-codemod.mjs`（严格位于 gitignore 的缓存目录，不碰 `/tmp`），使用 `typescript` AST 遍历 `packages/*/test/**/*.test.{ts,tsx}` 完成以下确定性转换：
```js
import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';

const root = process.cwd();

function collectTestFiles(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name === 'node_modules' || e.name === 'dist') continue;
    const full = path.join(dir, e.name);
    if (e.isDirectory()) collectTestFiles(full, out);
    else if (/\.test\.tsx?$/.test(e.name)) out.push(full);
  }
  return out;
}

function transformFile(filePath) {
  let src = fs.readFileSync(filePath, 'utf8');
  if (!src.includes('node:test')) return false;

  // 1. Strip pragma comments superseded by vitest.config.ts project globs (keep @test-isolation: process on node-cli-sigint)
  src = src.replace(/^\/\/\s*@test-pool:[^\n]*\n/gm, '');

  const sf = ts.createSourceFile(filePath, src, ts.ScriptTarget.Latest, true, filePath.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const edits = [];
  const neededVitestImports = new Set();
  const neededVitestTypes = new Set();
  let defaultTestIdent = null;

  const hookRename = { before: 'beforeAll', after: 'afterAll', beforeEach: 'beforeEach', afterEach: 'afterEach' };

  // Inspect node:test imports
  for (const stmt of sf.statements) {
    if (!ts.isImportDeclaration(stmt) || !ts.isStringLiteral(stmt.moduleSpecifier) || stmt.moduleSpecifier.text !== 'node:test') continue;
    const clause = stmt.importClause;
    const specs = [];
    if (clause?.name) {
      defaultTestIdent = clause.name.text;
      if (defaultTestIdent === 'test') neededVitestImports.add('test');
      else specs.push(`test as ${defaultTestIdent}`);
    }
    if (clause?.namedBindings && ts.isNamedImports(clause.namedBindings)) {
      for (const el of clause.namedBindings.elements) {
        const rawOrig = (el.propertyName ?? el.name).text;
        const local = el.name.text;
        if (el.isTypeOnly || clause.isTypeOnly) {
          neededVitestTypes.add(rawOrig === local ? `type ${local}` : `type ${rawOrig} as ${local}`);
          continue;
        }
        if (rawOrig === 'mock') {
          neededVitestImports.add('vi');
          continue;
        }
        const mapped = hookRename[rawOrig] ?? rawOrig;
        if (mapped === local) neededVitestImports.add(mapped);
        else specs.push(`${mapped} as ${local}`);
      }
    }
    edits.push({
      start: stmt.getStart(sf),
      end: stmt.getEnd(),
      buildImport: () => {
        const all = [...neededVitestImports, ...specs, ...neededVitestTypes];
        return `import { ${[...new Set(all)].join(', ')} } from 'vitest'`;
      },
    });
  }

  function visit(node) {
    if (ts.isCallExpression(node)) {
      const expr = node.expression;

      // Replace `<defaultTest>.before/after/beforeEach/afterEach(...)`
      if (defaultTestIdent && ts.isPropertyAccessExpression(expr) && ts.isIdentifier(expr.expression) && expr.expression.text === defaultTestIdent) {
        const mappedHook = hookRename[expr.name.text];
        if (mappedHook) {
          neededVitestImports.add(mappedHook);
          edits.push({ start: expr.getStart(sf), end: expr.getEnd(), text: mappedHook });
        }
      }

      // Replace `<param>.after(fn, { timeout: ... })` -> `<param>.onTestFinished(fn)`
      if (ts.isPropertyAccessExpression(expr) && expr.name.text === 'after' && ts.isIdentifier(expr.expression) && expr.expression.text !== defaultTestIdent) {
        edits.push({ start: expr.name.getStart(sf), end: expr.name.getEnd(), text: 'onTestFinished' });
        if (node.arguments.length === 2) {
          edits.push({ start: node.arguments[0].getEnd(), end: node.arguments[1].getEnd(), text: '' });
        }
      }

      // Strip `{ timeout: 60_000 }` on hooks `before/after/beforeEach/afterEach(fn, { timeout: ... })` or convert `{ timeout: X }` -> `X`
      const calleeText = expr.getText(sf);
      if (/^(before|after|beforeAll|afterAll|beforeEach|afterEach)$/.test(calleeText) || (defaultTestIdent && new RegExp(`^${defaultTestIdent}\\.(before|after|beforeEach|afterEach)$`).test(calleeText))) {
        if (node.arguments.length === 2 && ts.isObjectLiteralExpression(node.arguments[1])) {
          const obj = node.arguments[1];
          const prop = obj.properties[0];
          if (obj.properties.length === 1 && prop && ts.isPropertyAssignment(prop) && prop.name.getText(sf) === 'timeout') {
            const valText = prop.initializer.getText(sf).replace(/_/g, '');
            const replacement = valText === '60000' ? '' : `, ${prop.initializer.getText(sf)}`;
            edits.push({ start: node.arguments[0].getEnd(), end: obj.getEnd(), text: replacement });
          }
        }
      }

      // Normalize `test(name, { ... }, fn)` / `it(name, { ... }, fn)` / `describe(name, { ... }, fn)`
      if (/^(test|it|describe)$/.test(calleeText) && node.arguments.length === 3) {
        let optArg = node.arguments[1];
        if (ts.isObjectLiteralExpression(optArg)) {
          const keptProps = [];
          let skipExpr = null;
          for (const p of optArg.properties) {
            if (!ts.isPropertyAssignment(p)) {
              keptProps.push(p.getText(sf));
              continue;
            }
            const k = p.name.getText(sf);
            const vText = p.initializer.getText(sf);
            if (k === 'timeout' && vText.replace(/_/g, '') === '60000') {
              continue;
            }
            if (k === 'concurrency') {
              if (vText !== 'false' && vText !== '1') keptProps.push('concurrent: true');
              continue;
            }
            if (k === 'skip') {
              skipExpr = p.initializer;
              continue;
            }
            keptProps.push(`${k}: ${vText}`);
          }

          if (skipExpr === null) {
            if (keptProps.length === 0) {
              edits.push({ start: node.arguments[0].getEnd(), end: optArg.getEnd(), text: '' });
            } else {
              edits.push({ start: optArg.getStart(sf), end: optArg.getEnd(), text: `{ ${keptProps.join(', ')} }` });
            }
          }
        }
      }
    }
    ts.forEachChild(node, visit);
  }

  visit(sf);

  // Materialize edits back-to-front (skip overlapping inner edits)
  const resolved = edits.map((e) => ({ start: e.start, end: e.end, text: e.buildImport ? e.buildImport() : e.text }));
  resolved.sort((a, b) => b.start - a.start || (b.end - b.start) - (a.end - a.start));
  let out = src;
  let lastStart = Infinity;
  for (const e of resolved) {
    if (e.end > lastStart) continue;
    out = out.slice(0, e.start) + e.text + out.slice(e.end);
    lastStart = e.start;
  }

  if (out !== src) {
    fs.writeFileSync(filePath, out, 'utf8');
    return true;
  }
  return false;
}

const files = collectTestFiles(path.join(root, 'packages'));
let changed = 0;
for (const f of files) {
  if (transformFile(f)) changed += 1;
}
console.log(`Transformed ${changed} / ${files.length} test files.`);
```

Run and then delete the scratch codemod immediately:
```bash
node node_modules/.cache/vitest-codemod.mjs
rm -f node_modules/.cache/vitest-codemod.mjs
```

- [ ] **Step 3: 专项处理剩余的 `{ skip: ... }`（28 处）、`t.test`（3 个文件）与 `mock.*`（14 个产品测试文件）**

1. **检查并改写所有带 `{ skip: ... }` 的 `test(...)`（约 28 处）**：
   运行 `rg -n "skip:" packages/*/test` 定位全部残余选项对象：
   - 形如 `test('...', { timeout: 60_000, skip: cond ? 'reason' : false }, async (t) => { ... })` 统一改为：
     ```ts
     test('...', async (t) => {
       if (cond) t.skip('reason')
       ...
     })
     ```
   - 形如常量跳过 `test('...', { skip: 'reason' }, (t) => { ... })` 改为：
     ```ts
     test('...', (t) => {
       t.skip('reason')
       ...
     })
     ```
   同时搜索并清理未使用的 `const TEST_TIMEOUT = { timeout: 60_000 }` 顶层常量（`rg -n "timeout:\s*60_000" packages/*/test`）。

2. **改写剩余 3 个含 `t.test(...)` 的文件**（`packages/test-kit/test/test-kit.test.ts` 已在 Task 1 完成）：
   - `packages/cli/test/scripts/check-changed.test.ts`
   - `packages/kernel/test/host-core-ports.test.ts`
   - `packages/plugins/test/memory-plugin.test.ts`
   将文件内的 `await t.test('sub-case', ...)` 改写为：
   - 若子用例互不共享可变局部变量：提升为外层 `describe(...)` 下的独立 `test('sub-case', ...)`（共享 fixture 放到 `beforeAll`/`afterAll`）；
   - 若在单一集成流程中顺序演进状态：提取为 `async function step(label: string, fn: () => Promise<void>) { await fn() }` 顺序调用，100% 保留原有断言顺序与副作用。

3. **改写 14 个使用 `node:test` `mock.*` 的产品测试文件**：
   - `packages/cli/test/cli-auth-credentials.test.ts`
   - `packages/cli/test/cli-credentials-rename-retry.test.ts`
   - `packages/env-io/test/atomic-write.test.ts`
   - `packages/env-io/test/json-config-file.test.ts`
   - `packages/kernel/test/config-auth-windows-rename.test.ts`
   - `packages/kernel/test/runtime-asset-reloader.test.ts`
   - `packages/kernel/test/runtime-dispatch-and-ownership.test.ts`
   - `packages/platform/test/account-service.test.ts`
   - `packages/platform/test/node-token-service.test.ts`
   - `packages/platform/test/skill-service.test.ts`
   - `packages/plugins/test/magpie-plugin.test.ts`
   - `packages/plugins/test/triggers-webhook.test.ts`
   - `packages/plugins/test/workflow-events.test.ts`
   - `packages/web/test/edit-diff-model.test.ts`
   转换映射：
   - `mock.method(target, 'method', impl)` → `vi.spyOn(target, 'method').mockImplementation(impl)`（若原测试提前调 `m.mock.restore()`，对应 `spy.mockRestore()`；`m.mock.callCount()` → `spy.mock.calls.length`；`m.mock.calls[i].arguments` → `spy.mock.calls[i]`）；
   - `mock.fn(impl)` → `vi.fn(impl)`；
   - `mock.timers.enable({ apis: [...] })` → `vi.useFakeTimers({ toFake: [...] })`；`mock.timers.tick(ms)` → `vi.advanceTimersByTime(ms)`；`mock.timers.reset()` → `vi.useRealTimers()`。

- [ ] **Step 4: 确认全仓零 `node:test` 残留并分层跑通 `unit` 与 `integration` 全量测试**

Run:
```bash
rg "node:test" packages scripts
```
Expected: 无任何匹配输出。

接着按层运行全量测试（前台设充足超时，定位并修复任何单文件隔离或 mock 细节差异）：
```bash
pnpm test:unit:run
pnpm test:integration:run
```
Expected: `unit` 与 `integration` 全部 676 个测试文件（原 677 减去已删除的 `build-runner-shard-worker.test.ts`）100% PASS。

- [ ] **Step 5: 提交 Task 3**

```bash
git add packages
git commit -m "refactor(test): 全仓 676 个测试文件迁移至 Vitest 并剥离默认超时样板"
```

---

### Task 4: 精简 `test-hygiene.mjs`（适配 Vitest 规则）并同步 `AGENTS.md` / CI 注释

**Files:**
- Modify: `scripts/lib/test-hygiene.mjs`
- Modify: `scripts/lib/test-hygiene.d.mts`
- Modify: `scripts/check-test-hygiene.mjs`
- Modify: `AGENTS.md`
- Modify: `.github/workflows/ci.yml`

**Interfaces:**
- Consumes: TypeScript AST (`typescript`)
- Produces:
  - `HygieneRule`: `'no-node-test-import' | 'skip-without-reason' | 'suite-timeout-env' | 'unsafe-dom-assert' | 'cross-package-test-helper'`
  - `analyzeTestSource(sourceFile, relPath, ts)`

- [ ] **Step 1: 精简 `scripts/lib/test-hygiene.mjs` 与 `scripts/lib/test-hygiene.d.mts`**

修改 `scripts/lib/test-hygiene.mjs`（并递增 `scripts/check-test-hygiene.mjs` 中的 `HYGIENE_CACHE_SCHEMA_VERSION = 5`）：
1. 删除不再需要的 `node:test` 超时规则：`timeout-missing`、`subtest-timeout-missing`、`hook-timeout-missing`（Vitest 由 `vitest.config.ts` 全局硬强制 `testTimeout: 60_000`、`hookTimeout: 60_000`、`teardownTimeout: 60_000`）。
2. 新增 `no-node-test-import`：任何测试文件出现 `'node:test'` 导入（`import ... from 'node:test'` 或 `require('node:test')` 或 `import('node:test')`）立即报错：`node:test is retired; import from 'vitest' instead`。
3. 将 `skip-without-reason` 识别范围切换为 `vitest` 导入：
   - 禁止 `test.skip(...)` / `it.skip(...)` / `describe.skip(...)` / `test.skipIf(...)` / `it.skipIf(...)` / `describe.skipIf(...)`（因为静态修饰符无法携带运行时可见的跳过原因字符串）以及选项 `{ skip: true }`；
   - 允许在测试函数体内调用 `t.skip('non-empty reason')`；若调用 `t.skip()` 无参数或首参为空白字符串字面量，则报 `skip-without-reason` 违例。
4. 完整保留 `suite-timeout-env`（禁写 `process.env.HELMX_TEST_SUITE_TIMEOUT_MS`）、`unsafe-dom-assert`（禁对 DOM/Window 调 `assert.equal`/`deepEqual`）与 `cross-package-test-helper`（禁跨包相对路径导入 `test/helpers`）。
5. 同步更新 `scripts/lib/test-hygiene.d.mts` 中的 `HygieneRule` 联合类型（若仓库中有针对 `analyzeTestSource` 的单测，同步更新对应断言以覆盖 `no-node-test-import` 与 Vitest `t.skip('reason')`）。

- [ ] **Step 2: 同步更新 `AGENTS.md` 第 5 节与 `.github/workflows/ci.yml` 注释**

1. 在 `AGENTS.md` 第 5 节中：
   - 将“禁裸跑 `node/tsx --test`”更新为“禁裸跑 `node --test` / 未经包装的裸 `vitest`（统一用 `node scripts/run-tests.mjs <file...>` 或 `pnpm test:unit` / `test:integration` / `test:all`）”；
   - 移除已废止的 `// @test-pool: node-shared` 与 `scripts/lib/test-sharding.mjs` 说明，保留 `// @test-isolation: process`（登记于 `vitest.config.ts` `isolated` 项目池）；
   - 将“`pnpm check:hygiene` 六红线”更新为 Vitest 时代红线：① 禁引 `node:test`（全局超时统一由 `vitest.config.ts` `60_000ms` 托管，无需每处手写 `{ timeout: 60_000 }`）；② `skip` 必经 `t.skip('理由')` 附非空理由；③ 禁设 `HELMX_TEST_SUITE_TIMEOUT_MS`；④ 禁对 DOM/`Window` 调 `assert.equal`/`deepEqual`；⑤ 禁跨包相对导入他包 `test/helpers`；⑥ CSS `:hover` 必位于 `@media (hover: hover)` 内。
2. 更新 `.github/workflows/ci.yml` 第 73–77 行注释，说明 `TEST_CONCURRENCY: '3'` 控制 `vitest.config.ts` 的 `maxWorkers`。

- [ ] **Step 3: 运行静态门禁全套校验**

Run:
```bash
pnpm check:hygiene && pnpm typecheck && pnpm lint
```
Expected: 三项检查全部 0 错误退出。

- [ ] **Step 4: 提交 Task 4**

```bash
git add scripts/lib/test-hygiene.mjs scripts/lib/test-hygiene.d.mts scripts/check-test-hygiene.mjs AGENTS.md .github/workflows/ci.yml packages
git commit -m "refactor(hygiene): 精简测试卫生规则适配 Vitest 全局超时并同步规范文档"
```

---

### Task 5: 建立多维对外能力与核心状态协议防回退基线锁

**Files:**
- Create: `packages/hub/test/capability-baseline.integration.test.ts`
- Create: `packages/hub/test/fixtures/capability-baseline.json`
- Create: `packages/web/test/protocol-persistence-baseline.test.ts`

**Interfaces:**
- Consumes:
  - `CORE_OPERATIONS`, `CORE_CLI_COMMAND_PATHS` from `@helmx/protocol`
  - `openHubTestEnv` from `packages/hub/test/helpers/hub-test-env.js`
  - `parseLocationHash`, `formatLocationHash`, `isSameLocationState` from `packages/web/src/lib/url-hash-model.js`
  - `UiStateStore`, `UI_STATE_STORAGE_PREFIX` from `@helmx/ui`
- Produces: 锁定后续 SP-2 ~ SP-6d 重构不得丢失任何对外接口、插件表面、URL 深链或持久化存储契约的回归门禁

- [ ] **Step 1: 编写 `packages/hub/test/capability-baseline.integration.test.ts` 并生成确定性基线快照**

Create `packages/hub/test/capability-baseline.integration.test.ts`:
```ts
/**
 * Multi-dimensional external capability baseline lock for codebase refactoring (SP-1 -> SP-6).
 *
 * Locks:
 * 1. Every CoreOperationSpec (`key`, HTTP `method + path + queryParams`, CLI `command + positional + flagAliases`, sorted `inputSchema` properties) and `CORE_CLI_COMMAND_PATHS`;
 * 2. All 21 default built-in plugins (`id`), every registered public/UI action (`pluginId`, `id`, `visibility`, sorted `inputSchema` properties), every active prompt tool name, and every UI contribution (`pluginId`, `surface`, `id`).
 *
 * Any accidental removal or rename in SP-2..SP-6 fails this test immediately.
 */
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, test } from 'vitest'
import { fauxAssistantMessage } from '@earendil-works/pi-ai/providers/faux'
import { getCurrentTools } from '@earendil-works/pi-ai/utils/transcript'
import { CORE_CLI_COMMAND_PATHS, CORE_OPERATIONS } from '@helmx/protocol'
import { openHubTestEnv, type HubTestEnv } from './helpers/hub-test-env.js'

const SNAPSHOT_PATH = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  'fixtures',
  'capability-baseline.json',
)

function schemaKeysOf(schema: unknown): string[] {
  if (!schema || typeof schema !== 'object') return []
  const props = (schema as { properties?: Record<string, unknown> }).properties
  return props && typeof props === 'object' ? Object.keys(props).sort() : []
}

let env: HubTestEnv
let activeToolNames: string[] = []

beforeAll(async () => {
  env = await openHubTestEnv({ prefix: 'helmx-cap-baseline-' })
  env.faux.setResponses([
    (ctx) => {
      activeToolNames = getCurrentTools(ctx.messages as never).map((t) => t.name).sort()
      return fauxAssistantMessage('baseline ok')
    },
  ])
  const conv = await env.kernel.conversations.createConversation({ title: 'baseline-probe' })
  await env.kernel.conversations.submitInput(conv.id, 'probe active tools')
  await env.kernel.conversations.waitForIdle(conv.id)
})

afterAll(async () => {
  await env?.close()
})

function collectCapabilitySnapshot() {
  const coreOperations = CORE_OPERATIONS.map((op) => ({
    key: op.key,
    http: `${op.http.method} ${op.http.path}`,
    queryParams: Array.isArray(op.http.queryParams)
      ? [...op.http.queryParams].sort()
      : op.http.queryParams
        ? Object.keys(op.http.queryParams).sort()
        : [],
    cliCommand: op.cli.command.join(' '),
    cliPositionals: (op.cli.positional ?? []).map((p) => `${p.field}:${p.required ? 'req' : 'opt'}`),
    inputFields: schemaKeysOf(op.inputSchema),
  })).sort((a, b) => a.key.localeCompare(b.key))

  const enabledPluginIds = env.kernel.plugins
    .list()
    .filter((p) => p.enabled)
    .map((p) => p.id)
    .sort()

  const actions = env.kernel.plugins
    .listActions()
    .map((a) => ({
      qualifiedId: `${a.pluginId}:${a.id}`,
      visibility: a.visibility ?? 'public',
      inputFields: schemaKeysOf(a.inputSchema),
    }))
    .sort((a, b) => a.qualifiedId.localeCompare(b.qualifiedId))

  const pluginRoutes = env.kernel.plugins
    .listRoutes()
    .map((r) => `${r.pluginId}:${r.method} ${r.path}${r.public ? ' [public]' : ''}`)
    .sort()

  const uiContributions = env.kernel.plugins
    .listUi()
    .map((u) => `${u.pluginId}:${u.surface}:${u.id}`)
    .sort()

  return {
    coreCliCommandPaths: [...CORE_CLI_COMMAND_PATHS].map((p) => p.join(' ')).sort(),
    coreOperations,
    enabledPluginIds,
    actions,
    pluginRoutes,
    activeToolNames,
    uiContributions,
  }
}

test('external capability surface matches locked baseline snapshot (zero silent removals)', () => {
  const current = collectCapabilitySnapshot()
  if (process.env.UPDATE_CAPABILITY_BASELINE === '1' && !existsSync(SNAPSHOT_PATH)) {
    mkdirSync(path.dirname(SNAPSHOT_PATH), { recursive: true })
    writeFileSync(SNAPSHOT_PATH, `${JSON.stringify(current, null, 2)}\n`, 'utf8')
  }
  assert.ok(existsSync(SNAPSHOT_PATH), `baseline snapshot missing: ${SNAPSHOT_PATH}`)
  const expected = JSON.parse(readFileSync(SNAPSHOT_PATH, 'utf8'))
  assert.deepEqual(current, expected)
})
```

生成首次快照文件并立即不带环境变量重跑验证确定性（注意：`UPDATE_CAPABILITY_BASELINE` 不以 `HELMX_` 开头，且仅在文件不存在时生效一次）：
```bash
UPDATE_CAPABILITY_BASELINE=1 node scripts/run-tests.mjs packages/hub/test/capability-baseline.integration.test.ts
node scripts/run-tests.mjs packages/hub/test/capability-baseline.integration.test.ts
```
Expected: `packages/hub/test/fixtures/capability-baseline.json` 生成且第二次无环境变量运行 100% PASS。

- [ ] **Step 2: 编写前端 URL Hash 深链与 `UiStateStore` 持久化键契约基线测试**

Create `packages/web/test/protocol-persistence-baseline.test.ts`:
```ts
/**
 * Locks URL-hash deep-link wire syntax and `UiStateStore` storage key / `conv:<id>` eviction
 * contracts before SP-5 migrates `@helmx/web` state management to Zustand.
 */
import assert from 'node:assert/strict'
import { describe, test } from 'vitest'
import { UI_STATE_STORAGE_PREFIX, UiStateStore, type UiStateStorageLike } from '@helmx/ui'
import {
  formatLocationHash,
  isSameLocationState,
  parseLocationHash,
} from '../src/lib/url-hash-model.js'

function createMemoryStorage(): UiStateStorageLike & { dumpKeys: () => string[] } {
  const map = new Map<string, string>()
  return {
    get length() {
      return map.size
    },
    key: (i) => [...map.keys()][i] ?? null,
    getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => {
      map.set(k, v)
    },
    removeItem: (k) => {
      map.delete(k)
    },
    dumpKeys: () => [...map.keys()].sort(),
  }
}

describe('URL Hash deep-link wire contract baseline', () => {
  const CANONICAL_HASHES = [
    '#/c/42',
    '#/a/assistant',
    '#/overview',
    '#/views/builtin%3Anotes/notes?sp.path=inbox%2Ftodo.md&sp.vault=default',
    '#/settings/profiles',
    '#/settings/profiles/assistant',
    '#/settings/profiles/templates',
    '#/settings/models',
    '#/settings/models/defaults',
    '#/settings/skills',
    '#/settings/nodes',
    '#/settings/plugins',
    '#/c/7?right=c%3A8',
  ]

  for (const rawHash of CANONICAL_HASHES) {
    test(`round-trips canonical hash ${rawHash}`, () => {
      const parsed = parseLocationHash(rawHash)
      const formatted = formatLocationHash(parsed)
      const reparsed = parseLocationHash(formatted)
      assert.ok(isSameLocationState(parsed, reparsed), `round-trip drift: ${rawHash} -> ${formatted}`)
      assert.equal(formatted, rawHash)
    })
  }
})

describe('UiStateStore storage key & conv:<id> GC baseline', () => {
  test('preserves helmx:state:v1:<owner>:<key>[@<scope>] format, hybrid read order, and evictScope("conv:<id>")', () => {
    assert.equal(UI_STATE_STORAGE_PREFIX, 'helmx:state:v1:')
    const session = createMemoryStorage()
    const local = createMemoryStorage()
    const store = new UiStateStore({ sessionStorage: session, localStorage: local, autoBindUnload: false })

    store.set({ owner: 'host', key: 'tabs' }, ['c:1'], { tier: 'hybrid' })
    store.set({ owner: 'composer', key: 'draft', scopeKey: 'conv:42' }, 'hello', { tier: 'local' })
    store.set({ owner: 'builtin:plan', key: 'open', scopeKey: 'conv:42' }, true, { tier: 'session' })
    store.set({ owner: 'composer', key: 'draft', scopeKey: 'conv:99' }, 'keep', { tier: 'local' })

    assert.deepEqual(local.dumpKeys(), [
      'helmx:state:v1:composer:draft@conv%3A42',
      'helmx:state:v1:composer:draft@conv%3A99',
      'helmx:state:v1:host:tabs',
    ])
    assert.deepEqual(session.dumpKeys(), [
      'helmx:state:v1:builtin%3Aplan:open@conv%3A42',
      'helmx:state:v1:host:tabs',
    ])

    // Deleting conversation 42 evicts conv:42 across both storages while keeping conv:99 and unscoped state
    store.evictScope('conv:42')
    assert.deepEqual(local.dumpKeys(), [
      'helmx:state:v1:composer:draft@conv%3A99',
      'helmx:state:v1:host:tabs',
    ])
    assert.deepEqual(session.dumpKeys(), ['helmx:state:v1:host:tabs'])
  })
})
```

- [ ] **Step 3: 运行新增的两项基线锁测试与卫生检查**

Run:
```bash
node scripts/run-tests.mjs \
  packages/hub/test/capability-baseline.integration.test.ts \
  packages/web/test/protocol-persistence-baseline.test.ts
pnpm check:hygiene
```
Expected: 两个基线测试文件与 `check:hygiene`、`pnpm typecheck` 全部 PASS。

- [ ] **Step 4: 提交 Task 5**

```bash
git add packages/hub/test/capability-baseline.integration.test.ts \
  packages/hub/test/fixtures/capability-baseline.json \
  packages/web/test/protocol-persistence-baseline.test.ts
git commit -m "test(baseline): 新增全量对外能力快照与 URL Hash/Storage 协议防回退基线锁"
```

---

### Task 6: 全量 `pnpm verify` 验收、行数核账与合入 `main`

**Files:**
- Verify whole workspace & git worktree state

**Interfaces:**
- Consumes: All deliverables from Tasks 1–5
- Produces: Cleanly verified `main` branch with Vitest foundation & baseline locks active

- [ ] **Step 1: 合入最新 `main` 并执行一键干净全量验收（含全包构建、类型检查、lint、hygiene、全量测试与隔离模式抽检）**

Run:
```bash
git merge main --no-edit
HELMX_CLEAN_DIST=1 pnpm verify
node scripts/test-suites.mjs --files packages/node/test/node-cli-sigint.test.ts --force-process-isolation
pnpm check:changed -- --base main
```
Expected: `HELMX_CLEAN_DIST=1 pnpm verify`、`--force-process-isolation` 与 `pnpm check:changed` 全部退出码 `0`。

- [ ] **Step 2: 统计并输出 SP-1 实际源码/脚本与测试净减行数**

Run:
```bash
git diff --shortstat main..HEAD
```
Expected: `scripts/` 自研分片框架与全仓冗余超时样板合计净减少 ~8k~11k 行，且 678 个测试文件（原 676 + 新增 2 个基线锁测试）100% 通过。

- [ ] **Step 3: 合回 `main` 并按 `AGENTS.md` 第 6 节分类回收 Worktree**

若当前为手工创建的 `/root/code/helm-worktrees/feat-sp1-vitest`：
```bash
cd /root/code/helm
git merge --ff-only feat/sp1-vitest
git worktree remove /root/code/helm-worktrees/feat-sp1-vitest
git branch -d feat/sp1-vitest
git status --short
```
（若在宿主原生受管 worktree 中执行，则仅按宿主结单流程回收，严禁手工 `git worktree remove`。）
Expected: `main` 分支包含 SP-1 全部提交且工作区干净（无未跟踪残余文件）。
