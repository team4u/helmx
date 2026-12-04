/**
 * Static 4-pool classification, mtime/size+helper AST caching, and concurrent LPT shard
 * planning for test files (TypeScript Compiler API, zero external deps).
 *
 * Pools:
 * - `pure`: strictly pure in-memory tests (zero DOM, zero fs writes, zero network/sqlite/
 *   subprocess/global mutation). Runs in persistent `--test-isolation=none` workers.
 * - `dom-shared`: happy-dom / React DOM / client-compile tests without destructive
 *   DOM global redefinitions (`document`/`window`/`navigator`), `GlobalRegistrator.unregister`,
 *   `mock.timers`, or backend subprocess/SQLite/HTTP server usage. Runs in persistent workers
 *   with `dom-shard-preload.mjs` + inter-file DOM/console/Notification/env/mock reset.
 * - `node-shared`: Node tests using isolated temp dirs, SQLite, ephemeral HTTP/net, per-key
 *   `process.env` mutations, `mock.method`, `console.error/warn/log` overrides,
 *   `globalThis.fetch` overrides, or positive child-PID `process.kill(childPid, sig)` (without
 *   full `process.env = ...`, `process.chdir`, `process.argv`, `process.exit`, self/PGID
 *   `process.kill`, `process.stdin/stdout/stderr`, unpaired `process.on`, other `globalThis`
 *   writes, `mock.timers`, or `worker_threads`/`cluster`). Runs in persistent
 *   `--test-isolation=none` workers with inter-file `process.env`, `mock.restoreAll()`,
 *   `console`, and `fetch` reset.
 * - `isolated`: remaining files (or files containing `// @test-isolation: process`) that
 *   genuinely require dedicated OS process isolation.
 *
 * Signals come from three places, most preferred first:
 *   1. module imports — generic Node/DOM knowledge (`node:sqlite`, `node:http`, `node:fs` write
 *      functions, `node:child_process`, `worker_threads`, happy-dom, `@helmx/plugin-build`);
 *   2. structural patterns — global/DOM/process mutations, `process.kill` / `process.on`, the
 *      `node:test` mock API, and the few generic Node calls imports cannot see (`createServer`,
 *      `listen`, `createRequire`);
 *   3. explicit leading-comment directives by the test author where static analysis cannot see
 *      the effect: `// @test-isolation: process` (native child process) and
 *      `// @test-pool: dom-shared | node-shared | isolated` (the file needs that pool's
 *      environment because, e.g., a product API imported via `../src` opens SQLite or spawns
 *      worker threads internally).
 * Product API names (`createHelmx`, `runWorkflow`, ...) are deliberately NOT hardcoded here:
 * the classifier never follows imports into `src/`, so the test file declares the pool itself.
 *
 * When pass-through args explicitly set semantics-sensitive switches like
 * `--test-isolation` / `--test-reporter` / `--test-name-pattern` / `--test-concurrency`,
 * everything falls back to a single regular runner invocation.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';

export const TEST_POOL_CACHE_SCHEMA_VERSION = 6;
export const DEFAULT_PURITY_CACHE_REL = path.join('node_modules', '.cache', 'helmx-test-purity-cache.json');

/** @typedef {'pure' | 'dom-shared' | 'node-shared' | 'isolated'} TestPool */

/** The four execution pools in header order. @type {readonly TestPool[]} */
export const TEST_POOLS = Object.freeze(['pure', 'dom-shared', 'node-shared', 'isolated']);

/** `@test-pool:` accepts every pool but `pure`: an annotation adds a signal, it never relaxes one. @type {readonly TestPool[]} */
export const TEST_POOL_ANNOTATION_POOLS = Object.freeze(TEST_POOLS.filter((pool) => pool !== 'pure'));

/**
 * Launch priority when shard weights tie, and the scan order when spare permits expand a pool:
 * the costliest process environment (process spawn, DOM preload) starts first.
 */
const POOL_LAUNCH_PRIORITY = /** @type {readonly TestPool[]} */ (Object.freeze(['isolated', 'node-shared', 'dom-shared', 'pure']));
const POOL_TIEBREAK_ORDER = Object.freeze(Object.fromEntries(POOL_LAUNCH_PRIORITY.map((pool, idx) => [pool, idx])));

/**
 * Shard sizing per pool in `planFourPoolSchedule`: a pool is cut into
 * `ceil(weight / max(targetShardWeight, minShardWeight))` shards, at most
 * `ceil(files / maxFilesPerShard)` and never more than the worker budget. Pure files are tiny and
 * share one process, so they pack; every other pool keeps single-file shards so heavy files never
 * queue behind each other inside one worker.
 */
const POOL_SHARD_POLICY = /** @type {Readonly<Record<TestPool, { minShardWeight: number, maxFilesPerShard: number }>>} */ (Object.freeze({
  pure: { minShardWeight: 3_000, maxFilesPerShard: 8 },
  'dom-shared': { minShardWeight: 2_000, maxFilesPerShard: 1 },
  'node-shared': { minShardWeight: 2_000, maxFilesPerShard: 1 },
  isolated: { minShardWeight: 1_500, maxFilesPerShard: 1 },
}));

const REASON_PRAGMA_ISOLATION_PROCESS = 'pragma:test-isolation:process';
const REASON_PROCESS_KILL_SELF = 'process.kill:self';

/**
 * Isolated reasons that must keep Node's `--test-isolation=process` child process rather than
 * running directly under `--test-isolation=none` inside a dedicated single-file OS process.
 * Must match the reason strings `analyzeTestSourcePurity` emits for the pragma, self-signaling
 * `process.kill(process.pid, ...)`, and `process.exit` / `process.on` / `process.once`.
 */
const NATIVE_PROCESS_ISOLATION_REASONS = new Set([
  REASON_PRAGMA_ISOLATION_PROCESS,
  REASON_PROCESS_KILL_SELF,
  'process.exit',
  'process.on',
  'process.once',
]);

/**
 * Return true when an isolated file must keep Node's `--test-isolation=process` child process
 * (e.g. explicit `// @test-isolation: process` pragma or self-signaling `process.kill(process.pid, ...)`),
 * rather than running directly under `--test-isolation=none` inside a dedicated single-file OS process.
 * @param {string[]} reasons
 * @returns {boolean}
 */
export function requiresNativeProcessIsolation(reasons) {
  return Array.isArray(reasons) && reasons.some((r) => NATIVE_PROCESS_ISOLATION_REASONS.has(r));
}

const ISOLATION_PROCESS_PRAGMA_RE = /@test-isolation\s*:\s*process\b/;
/** Matches `@test-pool:<value>` inside one comment line; an empty value is a malformed directive, not a silent no-op. */
const TEST_POOL_ANNOTATION_RE = /@test-pool\b[ \t]*:[ \t]*([^\s]*)/g;

/** Reason bucket each `@test-pool:` value feeds (same mixing rules as every other signal). */
const TEST_POOL_ANNOTATION_SIGNAL = /** @type {const} */ ({
  'dom-shared': 'domReasons',
  'node-shared': 'nodeBackendReasons',
  isolated: 'strictIsolatedReasons',
});

/**
 * Read directives from the leading comments of a test file (before its first non-comment
 * statement), so fixture strings inside tests like `build-runner.test.ts` never self-classify.
 * @param {string} source
 * @returns {{ isolationProcess: boolean, testPools: string[] }}
 */
function readLeadingDirectives(source) {
  let idx = source.charCodeAt(0) === 0xfeff ? 1 : 0;
  if (source.startsWith('#!', idx)) {
    const nl = source.indexOf('\n', idx);
    if (nl === -1) return { isolationProcess: false, testPools: [] };
    idx = nl + 1;
  }
  let isolationProcess = false;
  /** @type {string[]} */
  const testPools = [];
  const onComment = (text) => {
    if (ISOLATION_PROCESS_PRAGMA_RE.test(text)) isolationProcess = true;
    for (const match of text.matchAll(TEST_POOL_ANNOTATION_RE)) testPools.push(match[1]);
  };
  while (idx < source.length) {
    while (idx < source.length && /\s/.test(source[idx])) idx += 1;
    if (source.startsWith('//', idx)) {
      const nl = source.indexOf('\n', idx + 2);
      onComment(nl === -1 ? source.slice(idx + 2) : source.slice(idx + 2, nl));
      if (nl === -1) break;
      idx = nl + 1;
      continue;
    }
    if (source.startsWith('/*', idx)) {
      const end = source.indexOf('*/', idx + 2);
      onComment(end === -1 ? source.slice(idx + 2) : source.slice(idx + 2, end));
      if (end === -1) break;
      idx = end + 2;
      continue;
    }
    break;
  }
  return { isolationProcess, testPools };
}

const WORKER_MODULE_PREFIXES = [
  'node:worker_threads',
  'worker_threads',
  'node:cluster',
  'cluster',
];

const DOM_MODULE_PREFIXES = [
  '@happy-dom',
  'happy-dom',
  'react-dom/client',
  '@helmx/test-kit/dom',
];

const NODE_BACKEND_MODULE_PREFIXES = [
  'node:child_process',
  'child_process',
  'node:sqlite',
  'sqlite',
  'node:http',
  'http',
  'node:https',
  'https',
  'node:http2',
  'http2',
  'node:net',
  'net',
  'node:dgram',
  'dgram',
  'node:tls',
  'tls',
];

const PLUGIN_BUILD_MODULE_PREFIX = '@helmx/plugin-build';

/**
 * `node:fs` write functions, matched by bare name (same-named import, bare call, or member call).
 * `open`/`openSync` collide with ordinary domain APIs (`modal.open()`), so a member call counts
 * only on an fs namespace receiver and a bare call only via its fs import.
 */
const FS_NAMESPACE_ONLY_WRITE_METHODS = new Set(['open', 'openSync']);

const FS_WRITE_METHODS = new Set([
  'writeFile',
  'writeFileSync',
  'appendFile',
  'appendFileSync',
  'mkdtemp',
  'mkdtempSync',
  'mkdir',
  'mkdirSync',
  'rm',
  'rmSync',
  'unlink',
  'unlinkSync',
  'rmdir',
  'rmdirSync',
  'rename',
  'renameSync',
  'copyFile',
  'copyFileSync',
  'cp',
  'cpSync',
  'chmod',
  'chmodSync',
  'chown',
  'chownSync',
  'truncate',
  'truncateSync',
  'createWriteStream',
  ...FS_NAMESPACE_ONLY_WRITE_METHODS,
]);

const SUBPROCESS_CALL_NAMES = new Set([
  'spawn',
  'spawnSync',
  'exec',
  'execSync',
  'execFile',
  'execFileSync',
  'fork',
]);

/** Generic Node calls imports cannot see (a server factory re-exported from `../src`): any receiver counts. */
const NODE_BACKEND_API_CALLS = new Set(['createServer', 'listen']);

/** Runtime module loading reads from disk, so such files need the `node-shared` worker resets. */
const RUNTIME_MODULE_LOAD_CALLS = new Set(['createRequire']);

const PROCESS_STRICT_PROPS = new Set([
  'stdin',
  'chdir',
  'exit',
  'stdout',
  'stderr',
]);

/** Global timer functions: an override leaks pending timers across files, so it is isolated like `process.stdin`. */
const TIMER_GLOBALS = Object.freeze(['setTimeout', 'setInterval', 'clearTimeout', 'clearInterval', 'setImmediate']);

/** Globals whose whole-object reassignment (`console = ...`, `setTimeout = ...`) is process-wide → isolated. */
const MUTATED_GLOBAL_IDENTIFIERS = new Set([...TIMER_GLOBALS, 'console']);

/**
 * Globals the shared workers restore between files; a test may override them and still share a
 * worker. Must stay a subset of what `shard-worker.mjs` / `dom-shard-preload.mjs` restore (both
 * reset console `error`/`warn`/`log`; the DOM preload additionally restores `setInterval` /
 * `clearInterval`, which is why only those two timer globals are tolerated on DOM files via
 * `globalThis.<name> = ...`).
 */
const RESTORED_CONSOLE_METHODS = new Set(['error', 'warn', 'log']);
const DOM_RESTORED_TIMER_GLOBALS = new Set(['setInterval', 'clearInterval']);

const DESTRUCTIVE_DOM_GLOBAL_PROPS = new Set(['window', 'document', 'navigator']);

const DOM_SAFE_GLOBAL_PROPS = new Set([
  'React',
  'IS_REACT_ACT_ENVIRONMENT',
  'ResizeObserver',
]);

/**
 * `node:test` mock API reached as `<ctx>.mock.<member>` or `mock.<member>` (named import).
 * `mock.timers` swaps the global timer functions for the whole process → isolated;
 * `mock.method` is undone by the workers' `mock.restoreAll()` → `node-shared`.
 */
const MOCK_MEMBER_EFFECT = /** @type {const} */ ({ timers: 'strictIsolatedReasons', method: 'nodeFsReasons' });

function isDomSafeGlobalProp(name) {
  return typeof name === 'string' && (DOM_SAFE_GLOBAL_PROPS.has(name) || name.startsWith('__helmx_shared_'));
}

/** Unwrap parentheses, type assertions, satisfies, and non-null assertions. */
function unwrapExpr(ts, node) {
  let cur = node;
  while (
    cur &&
    (ts.isParenthesizedExpression(cur) ||
      ts.isAsExpression(cur) ||
      ts.isTypeAssertionExpression(cur) ||
      ts.isSatisfiesExpression(cur) ||
      ts.isNonNullExpression(cur))
  ) {
    cur = cur.expression;
  }
  return cur;
}

function matchesModulePrefix(specifier, prefixes) {
  return prefixes.some((prefix) => specifier === prefix || specifier.startsWith(`${prefix}/`));
}

function isFsModule(specifier) {
  return (
    specifier === 'node:fs' ||
    specifier === 'fs' ||
    specifier === 'node:fs/promises' ||
    specifier === 'fs/promises'
  );
}

function isChildProcessModule(specifier) {
  return specifier === 'node:child_process' || specifier === 'child_process';
}

function isPluginBuildModule(specifier) {
  return specifier === PLUGIN_BUILD_MODULE_PREFIX || specifier.startsWith(`${PLUGIN_BUILD_MODULE_PREFIX}/`);
}

function isAssignmentExpr(ts, node) {
  return (
    ts.isBinaryExpression(node) &&
    node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
    node.operatorToken.kind <= ts.SyntaxKind.LastAssignment
  );
}

function isProcessPropExpr(ts, node, propName) {
  const cur = unwrapExpr(ts, node);
  if (!cur || !ts.isPropertyAccessExpression(cur) || cur.name.text !== propName) return false;
  const host = unwrapExpr(ts, cur.expression);
  return Boolean(host && ts.isIdentifier(host) && host.text === 'process');
}

function isProcessEnvMemberExpr(ts, node) {
  const cur = unwrapExpr(ts, node);
  if (!cur) return false;
  if (ts.isPropertyAccessExpression(cur) || ts.isElementAccessExpression(cur)) {
    return isProcessPropExpr(ts, cur.expression, 'env');
  }
  return false;
}

function isFsNamespaceReceiver(ts, host, fsNamespaces) {
  return Boolean(host && ts.isIdentifier(host) && fsNamespaces.has(host.text));
}

/** Whether a call named `method` on `host` (`null` for a bare call) writes to disk. */
function isFsWriteCall(ts, method, host, fsNamespaces) {
  if (!FS_WRITE_METHODS.has(method)) return false;
  return !FS_NAMESPACE_ONLY_WRITE_METHODS.has(method) || isFsNamespaceReceiver(ts, host, fsNamespaces);
}

/** The `node:test` mock member (`timers` / `method`) accessed on `obj`, or null when `obj` is not a mock API. */
function mockApiMember(ts, obj, prop) {
  if (typeof prop !== 'string' || !Object.hasOwn(MOCK_MEMBER_EFFECT, prop)) return null;
  const isMockObject =
    (ts.isPropertyAccessExpression(obj) && obj.name.text === 'mock') ||
    Boolean(obj && ts.isIdentifier(obj) && obj.text === 'mock');
  return isMockObject ? prop : null;
}

function isDomSafeGlobalObjectLiteral(ts, node) {
  const expr = unwrapExpr(ts, node);
  if (!expr || !ts.isObjectLiteralExpression(expr) || expr.properties.length === 0) return false;
  return expr.properties.every((prop) => {
    if (ts.isShorthandPropertyAssignment(prop)) {
      return isDomSafeGlobalProp(prop.name.text);
    }
    if (ts.isPropertyAssignment(prop)) {
      if (ts.isIdentifier(prop.name) || ts.isStringLiteralLike(prop.name)) {
        return isDomSafeGlobalProp(prop.name.text);
      }
      if (ts.isComputedPropertyName(prop.name)) {
        // e.g. [CLIENT_SHARED_GLOBALS['react']!]: React in plugin-namespace.ts
        const inner = unwrapExpr(ts, prop.name.expression);
        if (inner && ts.isElementAccessExpression(inner)) {
          const base = unwrapExpr(ts, inner.expression);
          if (base && ts.isIdentifier(base) && base.text === 'CLIENT_SHARED_GLOBALS') return true;
        }
      }
    }
    return false;
  });
}

function isClientSharedGlobalIndexExpr(ts, node) {
  const idx = unwrapExpr(ts, node);
  if (!idx || !ts.isElementAccessExpression(idx)) return false;
  const base = unwrapExpr(ts, idx.expression);
  return Boolean(base && ts.isIdentifier(base) && base.text === 'CLIENT_SHARED_GLOBALS');
}

/** Collect runtime imports, module namespaces, and local RegExp variable declarations. */
function collectFileBindings(ts, sourceFile) {
  const importedBindings = new Set();
  const fsNamespaces = new Set();
  const cpNamespaces = new Set();
  const cpExecBindings = new Set();
  let importsChildProcess = false;

  for (const st of sourceFile.statements) {
    if (!ts.isImportDeclaration(st) || !st.importClause || st.importClause.isTypeOnly) continue;
    const mod = ts.isStringLiteral(st.moduleSpecifier) ? st.moduleSpecifier.text : '';
    const isCp = isChildProcessModule(mod);
    const isFs = isFsModule(mod);
    if (isCp) importsChildProcess = true;

    const { name, namedBindings } = st.importClause;
    if (name) {
      importedBindings.add(name.text);
      if (isCp) cpNamespaces.add(name.text);
      if (isFs) fsNamespaces.add(name.text);
    }
    if (namedBindings && ts.isNamespaceImport(namedBindings)) {
      importedBindings.add(namedBindings.name.text);
      if (isCp) cpNamespaces.add(namedBindings.name.text);
      if (isFs) fsNamespaces.add(namedBindings.name.text);
    } else if (namedBindings && ts.isNamedImports(namedBindings)) {
      for (const el of namedBindings.elements) {
        if (el.isTypeOnly) continue;
        importedBindings.add(el.name.text);
        const orig = (el.propertyName ?? el.name).text;
        if (isCp && SUBPROCESS_CALL_NAMES.has(orig)) {
          cpExecBindings.add(el.name.text);
        }
      }
    }
  }

  const regexBindings = new Set();
  const selfPidBindings = new Set();
  const unsafePidBindings = new Set();
  let hasUnhandledRejectionOff = false;

  const scan = (node) => {
    if (ts.isTypeNode(node)) return;
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      const init = unwrapExpr(ts, node.initializer);
      if (
        init &&
        (ts.isRegularExpressionLiteral(init) ||
          (ts.isNewExpression(init) &&
            ts.isIdentifier(unwrapExpr(ts, init.expression)) &&
            unwrapExpr(ts, init.expression).text === 'RegExp'))
      ) {
        regexBindings.add(node.name.text);
      } else if (init && (isProcessPropExpr(ts, init, 'pid') || isProcessPropExpr(ts, init, 'ppid'))) {
        selfPidBindings.add(node.name.text);
        unsafePidBindings.add(node.name.text);
      } else if (
        init &&
        ((ts.isPrefixUnaryExpression(init) && init.operator === ts.SyntaxKind.MinusToken) ||
          (ts.isNumericLiteral(init) && Number(init.text) <= 0))
      ) {
        unsafePidBindings.add(node.name.text);
      }
    }
    if (ts.isCallExpression(node)) {
      const callee = unwrapExpr(ts, node.expression);
      if (
        callee &&
        ts.isPropertyAccessExpression(callee) &&
        (callee.name.text === 'off' || callee.name.text === 'removeListener') &&
        node.arguments.length >= 1
      ) {
        const host = unwrapExpr(ts, callee.expression);
        const arg0 = unwrapExpr(ts, node.arguments[0]);
        if (
          host &&
          ts.isIdentifier(host) &&
          host.text === 'process' &&
          arg0 &&
          ts.isStringLiteralLike(arg0) &&
          arg0.text === 'unhandledRejection'
        ) {
          hasUnhandledRejectionOff = true;
        }
      }
    }
    ts.forEachChild(node, scan);
  };
  scan(sourceFile);

  return {
    importedBindings,
    fsNamespaces,
    cpNamespaces,
    cpExecBindings,
    importsChildProcess,
    regexBindings,
    selfPidBindings,
    unsafePidBindings,
    hasUnhandledRejectionOff,
  };
}

function isSelfPidTarget(ts, target, selfPidBindings) {
  if (!target) return false;
  if (isProcessPropExpr(ts, target, 'pid') || isProcessPropExpr(ts, target, 'ppid')) return true;
  return ts.isIdentifier(target) && selfPidBindings.has(target.text);
}

/**
 * Determine whether the first argument of `process.kill(target, sig)` could target the current
 * shared worker process, its parent, or a process group (negative PGID / 0).
 */
function isUnsafeProcessKillTarget(ts, target, unsafePidBindings) {
  if (!target) return true;
  if (ts.isPrefixUnaryExpression(target) && target.operator === ts.SyntaxKind.MinusToken) return true;
  if (ts.isNumericLiteral(target)) {
    const n = Number(target.text);
    return !Number.isFinite(n) || n <= 0;
  }
  if (isProcessPropExpr(ts, target, 'pid') || isProcessPropExpr(ts, target, 'ppid')) return true;
  if (ts.isIdentifier(target)) {
    return unsafePidBindings.has(target.text);
  }
  if (ts.isPropertyAccessExpression(target) || ts.isElementAccessExpression(target)) {
    return false;
  }
  return true;
}

/** Resolve a same-repo test-directory relative helper module path from a test file path. */
export function resolveRelativeTestHelper(fromFile, specifier) {
  if (!specifier.startsWith('.')) return null;
  const raw = path.resolve(path.dirname(fromFile), specifier);
  const candidates = [raw];
  if (raw.endsWith('.js') || raw.endsWith('.jsx')) {
    const stem = raw.slice(0, raw.endsWith('.jsx') ? -4 : -3);
    candidates.push(`${stem}.ts`, `${stem}.tsx`);
  } else if (raw.endsWith('.mjs')) {
    candidates.push(`${raw.slice(0, -4)}.mts`);
  } else if (raw.endsWith('.cjs')) {
    candidates.push(`${raw.slice(0, -4)}.cts`);
  } else {
    candidates.push(
      `${raw}.ts`,
      `${raw}.tsx`,
      `${raw}.mts`,
      `${raw}.js`,
      `${raw}.mjs`,
      path.join(raw, 'index.ts'),
      path.join(raw, 'index.tsx'),
    );
  }
  for (const candidate of candidates) {
    try {
      if (existsSync(candidate) && statSync(candidate).isFile()) {
        // Only recurse into helper modules/fixtures inside the test directory; never cross into the src under test.
        const parts = candidate.split(path.sep);
        if (parts.includes('test')) return candidate;
      }
    } catch {
      // Ignore invalid paths
    }
  }
  return null;
}

/**
 * Derive the target worker pool from categorized static signals.
 * @param {{ strictIsolatedReasons: string[], domReasons: string[], nodeBackendReasons: string[], nodeFsReasons: string[], nodeGlobalReasons: string[] }} signals
 * @returns {'pure' | 'dom-shared' | 'node-shared' | 'isolated'}
 */
function resolvePoolFromSignals(signals) {
  if (signals.strictIsolatedReasons.length > 0) return 'isolated';
  if (signals.domReasons.length > 0) {
    // Files mixing DOM with backend subprocesses / SQLite / HTTP servers stay isolated.
    if (signals.nodeBackendReasons.length > 0) return 'isolated';
    return 'dom-shared';
  }
  if (signals.nodeGlobalReasons.length > 0) return 'isolated';
  if (signals.nodeBackendReasons.length > 0 || signals.nodeFsReasons.length > 0) return 'node-shared';
  return 'pure';
}

/** @returns {Record<'strictIsolatedReasons' | 'domReasons' | 'nodeBackendReasons' | 'nodeFsReasons' | 'nodeGlobalReasons', Set<string>>} */
function emptySignalSets() {
  return {
    strictIsolatedReasons: new Set(),
    domReasons: new Set(),
    nodeBackendReasons: new Set(),
    nodeFsReasons: new Set(),
    nodeGlobalReasons: new Set(),
  };
}

/**
 * Statically analyze one test source (plus optional relative helper resolution) into the
 * 4-pool taxonomy (`pure`, `dom-shared`, `node-shared`, `isolated`).
 *
 * @param {typeof import('typescript')} ts
 * @param {string} filePath
 * @param {string} source
 * @param {(fromFile: string, specifier: string) => { path: string, source: string } | null} [resolveHelper]
 * @param {Set<string>} [visited]
 * @returns {{ pure: boolean, pool: 'pure' | 'dom-shared' | 'node-shared' | 'isolated', reasons: string[], strictIsolatedReasons: string[], domReasons: string[], nodeBackendReasons: string[], nodeFsReasons: string[], nodeGlobalReasons: string[] }}
 */
export function analyzeTestSourcePurity(
  ts,
  filePath,
  source,
  resolveHelper = undefined,
  visited = new Set(),
) {
  const sets = emptySignalSets();
  if (visited.has(filePath)) return emitAnalysis(sets);
  visited.add(filePath);

  const { strictIsolatedReasons: strictIsolated, domReasons: dom, nodeBackendReasons: nodeBackend, nodeFsReasons: nodeFs, nodeGlobalReasons: nodeGlobal } = sets;

  const directives = readLeadingDirectives(source);
  if (directives.isolationProcess) strictIsolated.add(REASON_PRAGMA_ISOLATION_PROCESS);
  for (const pool of directives.testPools) {
    if (!TEST_POOL_ANNOTATION_POOLS.includes(/** @type {TestPool} */ (pool))) {
      throw new Error(
        `[test-sharding] ${filePath}: @test-pool only adds a signal; expected ${TEST_POOL_ANNOTATION_POOLS.join(' | ')}, got "${pool}"`,
      );
    }
    sets[TEST_POOL_ANNOTATION_SIGNAL[pool]].add(`annotation:test-pool:${pool}`);
  }

  const scriptKind = filePath.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const sourceFile = ts.createSourceFile(filePath, source, ts.ScriptTarget.Latest, true, scriptKind);
  const bindings = collectFileBindings(ts, sourceFile);

  const visitHelper = (specifier) => {
    if (!resolveHelper || !specifier.startsWith('.')) return;
    const helper = resolveHelper(filePath, specifier);
    if (!helper) return;
    const sub = analyzeTestSourcePurity(ts, helper.path, helper.source, resolveHelper, visited);
    for (const name of Object.keys(sets)) {
      for (const reason of sub[name]) sets[name].add(reason);
    }
  };

  const checkMutatedTarget = (targetExpr, contextLabel, callNode) => {
    const target = unwrapExpr(ts, targetExpr);
    if (!target) return;
    if (ts.isIdentifier(target)) {
      if (target.text === 'document' || target.text === 'window' || target.text === 'GlobalRegistrator') {
        dom.add(`${contextLabel}:${target.text}`);
      } else if (MUTATED_GLOBAL_IDENTIFIERS.has(target.text)) {
        strictIsolated.add(`${contextLabel}:${target.text}`);
      } else if (target.text === 'globalThis') {
        if (contextLabel === 'Object.assign' && callNode.arguments.length >= 2 && isDomSafeGlobalObjectLiteral(ts, callNode.arguments[1])) {
          dom.add('Object.assign:globalThis:dom');
        } else if (contextLabel === 'Object.defineProperty' && callNode.arguments.length >= 2) {
          const keyArg = unwrapExpr(ts, callNode.arguments[1]);
          if (keyArg && ts.isStringLiteralLike(keyArg) && DESTRUCTIVE_DOM_GLOBAL_PROPS.has(keyArg.text)) {
            strictIsolated.add(`Object.defineProperty:globalThis.${keyArg.text}`);
          } else {
            nodeGlobal.add(`${contextLabel}:globalThis`);
          }
        } else {
          nodeGlobal.add(`${contextLabel}:globalThis`);
        }
      } else if (bindings.importedBindings.has(target.text)) {
        strictIsolated.add(`${contextLabel}:imported:${target.text}`);
      }
      return;
    }
    if (isProcessPropExpr(ts, target, 'env')) {
      strictIsolated.add(`${contextLabel}:process.env`);
    }
  };

  const visit = (node) => {
    if (ts.isTypeNode(node)) return;

    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      const clause = node.importClause;
      if (clause?.isTypeOnly) return;
      const nb = clause?.namedBindings;
      const allNamedTypeOnly =
        !clause?.name &&
        nb &&
        ts.isNamedImports(nb) &&
        nb.elements.length > 0 &&
        nb.elements.every((el) => el.isTypeOnly);
      if (allNamedTypeOnly) return;

      const mod = node.moduleSpecifier.text;
      if (matchesModulePrefix(mod, WORKER_MODULE_PREFIXES)) {
        strictIsolated.add(`import:${mod}`);
      } else if (matchesModulePrefix(mod, DOM_MODULE_PREFIXES)) {
        dom.add(`import:${mod}`);
      } else if (matchesModulePrefix(mod, NODE_BACKEND_MODULE_PREFIXES)) {
        nodeBackend.add(`import:${mod}`);
      } else if (isPluginBuildModule(mod)) {
        nodeFs.add(`import:${mod}`);
      } else if (isFsModule(mod) && nb && ts.isNamedImports(nb)) {
        for (const el of nb.elements) {
          if (el.isTypeOnly) continue;
          const importedName = (el.propertyName ?? el.name).text;
          if (FS_WRITE_METHODS.has(importedName)) {
            nodeFs.add(`import-fs:${importedName}`);
          }
        }
      }
      visitHelper(mod);
    }

    if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
      const obj = unwrapExpr(ts, node.expression);
      const prop = ts.isPropertyAccessExpression(node) ? node.name.text : undefined;
      if (obj && ts.isIdentifier(obj)) {
        if (obj.text === 'document' || obj.text === 'window') {
          dom.add(`global:${obj.text}${prop ? `.${prop}` : '[]'}`);
        } else if (obj.text === 'GlobalRegistrator') {
          if (prop === 'unregister') {
            strictIsolated.add('GlobalRegistrator.unregister');
          } else {
            dom.add(`global:GlobalRegistrator${prop ? `.${prop}` : '[]'}`);
          }
        } else if (obj.text === 'process' && prop && PROCESS_STRICT_PROPS.has(prop)) {
          strictIsolated.add(`process.${prop}`);
        }
      }
      const mockMember = mockApiMember(ts, obj, prop);
      if (mockMember) sets[MOCK_MEMBER_EFFECT[mockMember]].add(`mock.${mockMember}`);
    }

    if (ts.isDeleteExpression(node)) {
      const expr = unwrapExpr(ts, node.expression);
      if (isProcessEnvMemberExpr(ts, expr)) {
        nodeFs.add('delete:process.env');
      } else if (expr && (ts.isPropertyAccessExpression(expr) || ts.isElementAccessExpression(expr))) {
        const host = unwrapExpr(ts, expr.expression);
        const prop = ts.isPropertyAccessExpression(expr) ? expr.name.text : undefined;
        if (host && ts.isIdentifier(host) && host.text === 'globalThis') {
          if (prop && DESTRUCTIVE_DOM_GLOBAL_PROPS.has(prop)) {
            strictIsolated.add(`delete:globalThis.${prop}`);
          } else {
            nodeGlobal.add(`delete:globalThis${prop ? `.${prop}` : '[]'}`);
          }
        }
      }
    }

    if (isAssignmentExpr(ts, node)) {
      const left = unwrapExpr(ts, node.left);
      if (isProcessPropExpr(ts, left, 'env')) {
        strictIsolated.add('assign:process.env');
      } else if (isProcessEnvMemberExpr(ts, left)) {
        nodeFs.add('assign:process.env');
      } else if (isProcessPropExpr(ts, left, 'argv')) {
        strictIsolated.add('assign:process.argv');
      } else if (left && ts.isIdentifier(left) && MUTATED_GLOBAL_IDENTIFIERS.has(left.text)) {
        strictIsolated.add(`override:${left.text}`);
      } else if (left && ts.isIdentifier(left) && left.text === 'fetch') {
        nodeFs.add('override:fetch');
      } else if (
        left &&
        ts.isPropertyAccessExpression(left) &&
        ts.isIdentifier(unwrapExpr(ts, left.expression)) &&
        MUTATED_GLOBAL_IDENTIFIERS.has(unwrapExpr(ts, left.expression).text)
      ) {
        const baseName = unwrapExpr(ts, left.expression).text;
        const propName = left.name.text;
        if (baseName === 'console' && RESTORED_CONSOLE_METHODS.has(propName)) {
          nodeFs.add(`override:console.${propName}`);
        } else {
          strictIsolated.add(`override:${baseName}.${propName}`);
        }
      } else if (left && (ts.isPropertyAccessExpression(left) || ts.isElementAccessExpression(left))) {
        const host = unwrapExpr(ts, left.expression);
        const prop = ts.isPropertyAccessExpression(left) ? left.name.text : undefined;
        if (host && ts.isIdentifier(host) && host.text === 'globalThis') {
          if (prop && isDomSafeGlobalProp(prop)) {
            dom.add(`global:globalThis.${prop}`);
          } else if (ts.isElementAccessExpression(left) && isClientSharedGlobalIndexExpr(ts, left.argumentExpression)) {
            dom.add('global:globalThis[CLIENT_SHARED_GLOBALS]');
          } else if (prop === 'fetch') {
            nodeFs.add('assign:globalThis.fetch');
          } else if (prop && DOM_RESTORED_TIMER_GLOBALS.has(prop)) {
            // Reset between `dom-shared` files by dom-shard-preload; non-DOM files still isolate via `nodeGlobal`.
            nodeGlobal.add(`assign:globalThis.${prop}`);
          } else if (prop && (DESTRUCTIVE_DOM_GLOBAL_PROPS.has(prop) || MUTATED_GLOBAL_IDENTIFIERS.has(prop))) {
            strictIsolated.add(`assign:globalThis.${prop}`);
          } else {
            nodeGlobal.add(`assign:globalThis${prop ? `.${prop}` : '[]'}`);
          }
        }
      }
    }

    if (ts.isCallExpression(node)) {
      if (node.expression.kind === ts.SyntaxKind.ImportKeyword && node.arguments.length >= 1) {
        const arg0 = unwrapExpr(ts, node.arguments[0]);
        if (arg0 && ts.isStringLiteralLike(arg0)) {
          if (matchesModulePrefix(arg0.text, WORKER_MODULE_PREFIXES)) {
            strictIsolated.add(`dyn-import:${arg0.text}`);
          } else if (matchesModulePrefix(arg0.text, DOM_MODULE_PREFIXES)) {
            dom.add(`dyn-import:${arg0.text}`);
          } else if (matchesModulePrefix(arg0.text, NODE_BACKEND_MODULE_PREFIXES)) {
            nodeBackend.add(`dyn-import:${arg0.text}`);
          } else if (isPluginBuildModule(arg0.text)) {
            nodeFs.add(`dyn-import:${arg0.text}`);
          }
          visitHelper(arg0.text);
        } else {
          nodeFs.add('dyn-import:dynamic');
        }
      }

      const callee = unwrapExpr(ts, node.expression);
      if (callee && ts.isIdentifier(callee)) {
        if (callee.text === 'require' && node.arguments.length >= 1) {
          const arg0 = unwrapExpr(ts, node.arguments[0]);
          if (arg0 && ts.isStringLiteralLike(arg0)) {
            if (matchesModulePrefix(arg0.text, WORKER_MODULE_PREFIXES)) {
              strictIsolated.add(`require:${arg0.text}`);
            } else if (matchesModulePrefix(arg0.text, DOM_MODULE_PREFIXES)) {
              dom.add(`require:${arg0.text}`);
            } else if (matchesModulePrefix(arg0.text, NODE_BACKEND_MODULE_PREFIXES)) {
              nodeBackend.add(`require:${arg0.text}`);
            } else if (isPluginBuildModule(arg0.text)) {
              nodeFs.add(`require:${arg0.text}`);
            }
          } else {
            nodeFs.add('require:dynamic');
          }
        }
        if (bindings.cpExecBindings.has(callee.text) || (bindings.importsChildProcess && SUBPROCESS_CALL_NAMES.has(callee.text))) {
          nodeBackend.add(`call:${callee.text}`);
        } else if (NODE_BACKEND_API_CALLS.has(callee.text)) {
          nodeBackend.add(`call:${callee.text}`);
        } else if (isFsWriteCall(ts, callee.text, null, bindings.fsNamespaces) || RUNTIME_MODULE_LOAD_CALLS.has(callee.text)) {
          nodeFs.add(`call:${callee.text}`);
        }
      } else if (callee && ts.isPropertyAccessExpression(callee)) {
        const host = unwrapExpr(ts, callee.expression);
        const method = callee.name.text;
        if (host && ts.isIdentifier(host) && host.text === 'GlobalRegistrator') {
          if (method === 'register') dom.add('call:GlobalRegistrator.register');
          else if (method === 'unregister') strictIsolated.add('call:GlobalRegistrator.unregister');
        } else if (host && ts.isIdentifier(host) && host.text === 'process') {
          if (method === 'kill') {
            // `process.kill(pid, 0)` is a read-only liveness probe; killing a test-spawned child PID
            // (not `process.pid`/`process.ppid`, not negative PGID `-pid`, not `0`) stays in `node-shared`.
            const targetArg = node.arguments[0] ? unwrapExpr(ts, node.arguments[0]) : null;
            const sigArg = node.arguments[1] ? unwrapExpr(ts, node.arguments[1]) : null;
            if (sigArg && ts.isNumericLiteral(sigArg) && sigArg.text === '0') {
              nodeFs.add('process.kill:probe');
            } else if (isSelfPidTarget(ts, targetArg, bindings.selfPidBindings)) {
              strictIsolated.add(REASON_PROCESS_KILL_SELF);
            } else if (!isUnsafeProcessKillTarget(ts, targetArg, bindings.unsafePidBindings)) {
              nodeBackend.add('process.kill:child');
            } else {
              strictIsolated.add('process.kill');
            }
          } else if (method === 'on' || method === 'once') {
            const evArg = node.arguments[0] ? unwrapExpr(ts, node.arguments[0]) : null;
            if (
              method === 'on' &&
              evArg &&
              ts.isStringLiteralLike(evArg) &&
              evArg.text === 'unhandledRejection' &&
              bindings.hasUnhandledRejectionOff
            ) {
              nodeFs.add('process.on:unhandledRejection-scoped');
            } else {
              strictIsolated.add(`process.${method}`);
            }
          }
        } else if (host && ts.isIdentifier(host) && bindings.cpNamespaces.has(host.text) && SUBPROCESS_CALL_NAMES.has(method)) {
          nodeBackend.add(`call:${method}`);
        } else if (method === 'exec') {
          const isRegexHost =
            Boolean(host && ts.isRegularExpressionLiteral(host)) ||
            Boolean(host && ts.isIdentifier(host) && bindings.regexBindings.has(host.text));
          if (!isRegexHost) {
            nodeBackend.add('call:exec');
          }
        } else if (SUBPROCESS_CALL_NAMES.has(method) && method !== 'fork') {
          nodeBackend.add(`call:${method}`);
        } else if (NODE_BACKEND_API_CALLS.has(method)) {
          nodeBackend.add(`call:${method}`);
        } else if (isFsWriteCall(ts, method, host, bindings.fsNamespaces) || RUNTIME_MODULE_LOAD_CALLS.has(method)) {
          nodeFs.add(`call:${method}`);
        }

        if (
          host &&
          ts.isIdentifier(host) &&
          ((host.text === 'Object' && (method === 'assign' || method === 'defineProperty' || method === 'defineProperties')) ||
            (host.text === 'Reflect' && (method === 'set' || method === 'defineProperty' || method === 'deleteProperty'))) &&
          node.arguments.length >= 1
        ) {
          checkMutatedTarget(node.arguments[0], `${host.text}.${method}`, node);
        }
        if (isProcessPropExpr(ts, host, 'argv')) {
          strictIsolated.add(`mutate:process.argv.${method}`);
        }
      }
    }

    if (ts.isNewExpression(node)) {
      const cls = unwrapExpr(ts, node.expression);
      if (cls && ts.isIdentifier(cls) && cls.text === 'Worker') strictIsolated.add('new:Worker');
    }

    ts.forEachChild(node, visit);
  };

  visit(sourceFile);

  return emitAnalysis(sets);
}

/** Freeze the signal sets into the sorted reason lists the pool resolver and the cache consume. */
function emitAnalysis(sets) {
  /** @type {{ strictIsolatedReasons: string[], domReasons: string[], nodeBackendReasons: string[], nodeFsReasons: string[], nodeGlobalReasons: string[] }} */
  const signals = {
    strictIsolatedReasons: [...sets.strictIsolatedReasons].sort(),
    domReasons: [...sets.domReasons].sort(),
    nodeBackendReasons: [...sets.nodeBackendReasons].sort(),
    nodeFsReasons: [...sets.nodeFsReasons].sort(),
    nodeGlobalReasons: [...sets.nodeGlobalReasons].sort(),
  };
  const pool = resolvePoolFromSignals(signals);
  const reasons = [
    ...new Set([
      ...signals.strictIsolatedReasons,
      ...signals.domReasons,
      ...signals.nodeBackendReasons,
      ...signals.nodeFsReasons,
      ...signals.nodeGlobalReasons,
    ]),
  ].sort();

  return {
    pure: pool === 'pure',
    pool,
    reasons,
    ...signals,
  };
}

function normalizeCacheKey(repoRoot, absFilePath) {
  const rel = path.relative(repoRoot, absFilePath);
  return rel.split(path.sep).join('/');
}

function statFingerprint(absPath) {
  try {
    const st = statSync(absPath);
    if (!st.isFile()) return null;
    return { mtimeMs: st.mtimeMs, size: st.size };
  } catch {
    return null;
  }
}

export function emptyPurityCache() {
  return { schemaVersion: TEST_POOL_CACHE_SCHEMA_VERSION, entries: {} };
}

/**
 * Load persisted AST purity/pool classification cache. Returns empty cache on miss/corruption.
 * @param {string} cachePath
 */
export function loadPurityCache(cachePath) {
  if (!cachePath || !existsSync(cachePath)) return emptyPurityCache();
  try {
    const parsed = JSON.parse(readFileSync(cachePath, 'utf8'));
    if (
      !parsed ||
      typeof parsed !== 'object' ||
      parsed.schemaVersion !== TEST_POOL_CACHE_SCHEMA_VERSION ||
      !parsed.entries ||
      typeof parsed.entries !== 'object' ||
      Array.isArray(parsed.entries)
    ) {
      return emptyPurityCache();
    }
    return { schemaVersion: TEST_POOL_CACHE_SCHEMA_VERSION, entries: parsed.entries };
  } catch {
    return emptyPurityCache();
  }
}

/**
 * Drop purity cache entries whose test file no longer exists on disk (e.g. deleted or renamed tests).
 * Keeps valid entries from other suites intact (e.g. running `unit` never drops `integration` cache).
 * @param {{ schemaVersion: number, entries: Record<string, any> }} cache
 * @param {string} repoRoot
 * @returns {{ cache: { schemaVersion: number, entries: Record<string, any> }, pruned: number }}
 */
export function pruneStalePurityCache(cache, repoRoot) {
  /** @type {Record<string, any>} */
  const nextEntries = {};
  let pruned = 0;
  for (const [key, entry] of Object.entries(cache.entries ?? {})) {
    const abs = path.isAbsolute(key) ? key : path.join(repoRoot, key);
    if (existsSync(abs)) {
      nextEntries[key] = entry;
    } else {
      pruned += 1;
    }
  }
  return {
    cache: {
      schemaVersion: cache.schemaVersion,
      entries: nextEntries,
    },
    pruned,
  };
}

/**
 * Atomically persist the AST purity/pool classification cache. Never throws on IO failures.
 * @param {string} cachePath
 * @param {{ schemaVersion: number, entries: Record<string, unknown> }} cache
 */
export function savePurityCache(cachePath, cache) {
  try {
    mkdirSync(path.dirname(cachePath), { recursive: true });
    const tmp = `${cachePath}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
    writeFileSync(tmp, JSON.stringify(cache), 'utf8');
    renameSync(tmp, cachePath);
    return true;
  } catch {
    return false;
  }
}

function isCacheEntryValid(repoRoot, absFilePath, entry) {
  if (!entry || typeof entry !== 'object' || !entry.result || typeof entry.result.pool !== 'string') {
    return false;
  }
  const mainStat = statFingerprint(absFilePath);
  if (!mainStat || mainStat.mtimeMs !== entry.mtimeMs || mainStat.size !== entry.size) {
    return false;
  }
  if (!Array.isArray(entry.helpers)) return false;
  for (const helper of entry.helpers) {
    if (!helper || typeof helper.path !== 'string') return false;
    const helperAbs = path.isAbsolute(helper.path) ? helper.path : path.join(repoRoot, helper.path);
    const hStat = statFingerprint(helperAbs);
    if (!hStat || hStat.mtimeMs !== helper.mtimeMs || hStat.size !== helper.size) {
      return false;
    }
  }
  return true;
}

/**
 * Analyze and classify a single test file on disk into one of the 4 pools, using an optional
 * mtime/size + helper-fingerprint cache to avoid redundant TS AST parses.
 *
 * @param {typeof import('typescript') | null} tsOrNull
 * @param {string} absFilePath
 * @param {{ repoRoot?: string, cache?: { schemaVersion: number, entries: Record<string, any> }, getTs?: () => typeof import('typescript') }} [options]
 * @returns {{ pure: boolean, pool: 'pure' | 'dom-shared' | 'node-shared' | 'isolated', reasons: string[], cacheHit: boolean }}
 */
export function classifyTestFilePool(tsOrNull, absFilePath, options = {}) {
  const repoRoot = options.repoRoot ?? process.cwd();
  const cache = options.cache;
  const key = normalizeCacheKey(repoRoot, absFilePath);

  if (cache && isCacheEntryValid(repoRoot, absFilePath, cache.entries[key])) {
    const cached = cache.entries[key].result;
    return {
      pure: cached.pool === 'pure',
      pool: cached.pool,
      reasons: Array.isArray(cached.reasons) ? cached.reasons : [],
      cacheHit: true,
    };
  }

  let source;
  try {
    source = readFileSync(absFilePath, 'utf8');
  } catch (err) {
    return { pure: false, pool: 'isolated', reasons: [`read-error:${err.message}`], cacheHit: false };
  }

  const ts = tsOrNull ?? options.getTs?.();
  if (!ts) {
    throw new Error('[test-sharding] TypeScript compiler instance is required on AST cache miss');
  }

  const visitedHelpers = new Set();
  const resolveHelper = (fromFile, specifier) => {
    const resolved = resolveRelativeTestHelper(fromFile, specifier);
    if (!resolved) return null;
    visitedHelpers.add(resolved);
    try {
      return { path: resolved, source: readFileSync(resolved, 'utf8') };
    } catch {
      return { path: resolved, source: '' };
    }
  };

  const analysis = analyzeTestSourcePurity(ts, absFilePath, source, resolveHelper, new Set());
  if (cache) {
    const mainStat = statFingerprint(absFilePath);
    if (mainStat) {
      const helpers = [];
      for (const helperAbs of [...visitedHelpers].sort()) {
        const hStat = statFingerprint(helperAbs);
        if (hStat) {
          helpers.push({
            path: normalizeCacheKey(repoRoot, helperAbs),
            mtimeMs: hStat.mtimeMs,
            size: hStat.size,
          });
        }
      }
      cache.entries[key] = {
        mtimeMs: mainStat.mtimeMs,
        size: mainStat.size,
        helpers,
        result: {
          pool: analysis.pool,
          pure: analysis.pure,
          reasons: analysis.reasons,
        },
      };
    }
  }

  return {
    pure: analysis.pure,
    pool: analysis.pool,
    reasons: analysis.reasons,
    cacheHit: false,
  };
}

/**
 * Analyze a single test file on disk (backwards-compatible wrapper around `classifyTestFilePool`).
 * @param {typeof import('typescript')} ts
 * @param {string} absFilePath
 * @returns {{ pure: boolean, pool: 'pure' | 'dom-shared' | 'node-shared' | 'isolated', reasons: string[] }}
 */
export function analyzeTestFilePurity(ts, absFilePath) {
  const { pure, pool, reasons } = classifyTestFilePool(ts, absFilePath);
  return { pure, pool, reasons };
}

/** Decide whether pass-through args alter runner isolation, concurrency, or the output report format. */
export function shouldDisableSharding(extraArgs) {
  return extraArgs.some((arg) => {
    if (
      arg === '-t' ||
      arg === '--watch' ||
      arg === '--test-only' ||
      arg === '--test-force-exit' ||
      arg === '--experimental-test-coverage'
    ) {
      return true;
    }
    return [
      '--test-isolation',
      '--test-name-pattern',
      '--test-skip-pattern',
      '--test-timeout',
      '--test-reporter',
      '--test-reporter-destination',
      '--test-shard',
      '--test-concurrency',
      '--test-coverage',
    ].some((prefix) => arg === prefix || arg.startsWith(`${prefix}=`));
  });
}

/**
 * Distribute files across `shardCount` buckets using Longest Processing Time first (LPT) bin packing.
 * @param {string[]} files
 * @param {number} shardCount
 * @param {(relPath: string) => number} weightFn
 * @returns {Array<{ files: string[], weight: number }>}
 */
export function balanceShardsLpt(files, shardCount, weightFn) {
  if (files.length === 0) return [];
  const count = Math.max(1, Math.min(files.length, Math.floor(shardCount)));
  const sorted = [...files].sort((a, b) => weightFn(b) - weightFn(a) || a.localeCompare(b));
  const buckets = Array.from({ length: count }, () => ({
    weight: 0,
    files: /** @type {string[]} */ ([]),
  }));

  for (const rel of sorted) {
    let lightest = buckets[0];
    for (let i = 1; i < buckets.length; i += 1) {
      if (buckets[i].weight < lightest.weight) lightest = buckets[i];
    }
    lightest.files.push(rel);
    lightest.weight += Math.max(1, weightFn(rel));
  }

  return buckets
    .filter((b) => b.files.length > 0)
    .sort((a, b) => b.weight - a.weight || a.files[0].localeCompare(b.files[0]));
}

/**
 * Legacy helper: split files into pure shards and non-pure files (retained for unit tests/callers).
 */
export function partitionFilesForSharding({
  ts,
  repoRoot,
  files,
  cpus,
  filesPerShard = 8,
  weightFn,
}) {
  const pureFiles = [];
  const isolatedFiles = [];
  for (const rel of files) {
    const abs = path.isAbsolute(rel) ? rel : path.join(repoRoot, rel);
    if (classifyTestFilePool(ts, abs, { repoRoot }).pure) pureFiles.push(rel);
    else isolatedFiles.push(rel);
  }

  const byWeightDesc = (a, b) => weightFn(b) - weightFn(a) || a.localeCompare(b);
  pureFiles.sort(byWeightDesc);
  isolatedFiles.sort(byWeightDesc);

  if (pureFiles.length === 0) {
    return { pureFiles, isolatedFiles, shards: [] };
  }

  const shardCount = Math.min(
    Math.max(1, cpus),
    Math.max(1, Math.ceil(pureFiles.length / filesPerShard)),
  );
  const shards = balanceShardsLpt(pureFiles, shardCount, weightFn).map((b) => b.files);
  return { pureFiles, isolatedFiles, shards };
}

const sumWeight = (files, weightFn) => files.reduce((s, f) => s + Math.max(1, weightFn(f)), 0);

/**
 * Partition test files across the 4 pools and generate concurrent `permits: 1` LPT execution
 * plans (sorted heaviest-first across all pools so every core starts busy at t=0 with zero
 * serial pure barrier).
 *
 * @param {{
 *   ts?: typeof import('typescript') | null,
 *   getTs?: () => typeof import('typescript'),
 *   repoRoot: string,
 *   files: string[],
 *   workerBudget: number,
 *   weightFn: (relPath: string) => number,
 *   cachePath?: string,
 *   useCache?: boolean,
 * }} input
 */
export function planFourPoolSchedule({
  ts = null,
  getTs = undefined,
  repoRoot,
  files,
  workerBudget,
  weightFn,
  cachePath = path.join(repoRoot, DEFAULT_PURITY_CACHE_REL),
  useCache = true,
}) {
  const cache = useCache ? loadPurityCache(cachePath) : null;
  let tsInstance = ts;
  const resolveTs = () => {
    if (!tsInstance) tsInstance = getTs?.() ?? null;
    return tsInstance;
  };

  const pools = /** @type {Record<TestPool, string[]>} */ (Object.fromEntries(TEST_POOLS.map((pool) => [pool, []])));

  /** @type {string[]} */
  const processIsolatedFiles = [];
  let cacheHits = 0;
  let cacheMisses = 0;
  for (const rel of files) {
    const abs = path.isAbsolute(rel) ? rel : path.join(repoRoot, rel);
    const res = classifyTestFilePool(tsInstance, abs, {
      repoRoot,
      cache: cache ?? undefined,
      getTs: resolveTs,
    });
    if (res.cacheHit) cacheHits += 1;
    else cacheMisses += 1;
    pools[res.pool].push(rel);
    if (res.pool === 'isolated' && requiresNativeProcessIsolation(res.reasons)) {
      processIsolatedFiles.push(rel);
    }
  }

  if (cache) {
    const { cache: prunedCache, pruned } = pruneStalePurityCache(cache, repoRoot);
    if (cacheMisses > 0 || pruned > 0) {
      savePurityCache(cachePath, prunedCache);
    }
  }

  const byWeightDesc = (a, b) => weightFn(b) - weightFn(a) || a.localeCompare(b);
  for (const list of Object.values(pools)) {
    list.sort(byWeightDesc);
  }

  const budget = Math.max(1, Math.floor(workerBudget));
  const poolWeights = /** @type {Record<TestPool, number>} */ (
    Object.fromEntries(TEST_POOLS.map((pool) => [pool, sumWeight(pools[pool], weightFn)]))
  );
  const totalWeight = Object.values(poolWeights).reduce((s, w) => s + w, 0);
  const targetShardWeight = Math.max(1_500, totalWeight / Math.max(1, budget));

  const maxShardsByPool = /** @type {Record<TestPool, number>} */ (
    Object.fromEntries(
      TEST_POOLS.map((pool) => [
        pool,
        pools[pool].length === 0
          ? 0
          : Math.min(budget, Math.max(1, Math.ceil(pools[pool].length / POOL_SHARD_POLICY[pool].maxFilesPerShard))),
      ]),
    )
  );

  const shardCounts = /** @type {Record<TestPool, number>} */ (Object.fromEntries(TEST_POOLS.map((pool) => [pool, 0])));
  for (const pool of TEST_POOLS) {
    if (pools[pool].length === 0) continue;
    const desired = Math.ceil(poolWeights[pool] / Math.max(targetShardWeight, POOL_SHARD_POLICY[pool].minShardWeight));
    shardCounts[pool] = Math.max(1, Math.min(maxShardsByPool[pool], desired));
  }

  // If total shards < workerBudget, expand the heaviest expandable pool until cores are utilized.
  let totalShards = Object.values(shardCounts).reduce((s, n) => s + n, 0);
  while (totalShards < budget) {
    let bestPool = null;
    let bestAvgWeight = 0;
    for (const pool of POOL_LAUNCH_PRIORITY) {
      if (shardCounts[pool] > 0 && shardCounts[pool] < maxShardsByPool[pool]) {
        const avgWeight = poolWeights[pool] / shardCounts[pool];
        if (avgWeight > bestAvgWeight && avgWeight >= 300) {
          bestAvgWeight = avgWeight;
          bestPool = pool;
        }
      }
    }
    if (!bestPool) break;
    shardCounts[bestPool] += 1;
    totalShards += 1;
  }

  /** @type {Array<{ label: string, pool: TestPool, mode: 'shard-worker' | 'isolated', files: string[], permits: number, estimatedWeight: number }>} */
  const plans = [];

  for (const pool of TEST_POOLS) {
    const count = shardCounts[pool];
    if (count === 0) continue;
    const buckets = balanceShardsLpt(pools[pool], count, weightFn);
    const mode = pool === 'isolated' ? 'isolated' : 'shard-worker';
    buckets.forEach((bucket, idx) => {
      plans.push({
        label: `${pool}-${idx + 1}/${buckets.length}`,
        pool,
        mode,
        files: bucket.files,
        permits: 1,
        estimatedWeight: bucket.weight,
      });
    });
  }

  // Launch heaviest shards across ALL 4 pools first at t=0 — zero serial pure barrier!
  plans.sort(
    (a, b) =>
      b.estimatedWeight - a.estimatedWeight ||
      POOL_TIEBREAK_ORDER[a.pool] - POOL_TIEBREAK_ORDER[b.pool] ||
      a.label.localeCompare(b.label),
  );

  return {
    pools,
    processIsolatedFiles,
    shardCounts,
    plans,
    cacheStats: { hits: cacheHits, misses: cacheMisses },
  };
}
