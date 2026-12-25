/**
 * Vitest worker-level setup:
 * 1. Installs safe-test-assert guard so failing node:assert checks on DOM/React Fiber never OOM;
 * 2. Restores process.env keys, console.{log,warn,error}, globalThis.fetch, mocks, and fake timers after each test;
 * 3. Resets shared Happy-DOM state and builtin plugin client buses between files when running inside a DOM worker.
 */
import './lib/vitest-native.mjs';
import './lib/safe-test-assert.mjs';
import { afterAll, afterEach, vi } from 'vitest';

const BASELINE_SYMBOL = Symbol.for('helmx:vitest-setup:baseline');

/**
 * @returns {{
 *   env: Record<string, string | undefined>,
 *   fetch: typeof globalThis.fetch,
 *   console: { log: typeof console.log, warn: typeof console.warn, error: typeof console.error },
 * }}
 */
function getWorkerBaseline() {
  const g = /** @type {Record<symbol, unknown>} */ (/** @type {unknown} */ (globalThis));
  if (!g[BASELINE_SYMBOL]) {
    g[BASELINE_SYMBOL] = {
      env: { ...process.env },
      fetch: globalThis.fetch,
      console: {
        log: console.log,
        warn: console.warn,
        error: console.error,
      },
    };
  }
  return /** @type {ReturnType<typeof getWorkerBaseline>} */ (g[BASELINE_SYMBOL]);
}

const baseline = getWorkerBaseline();

/**
 * Radix overlay teardown (FocusScope close auto-focus, DismissableLayer outside-click bookkeeping,
 * Presence animation-fill reset) is scheduled through bare `setTimeout(…, 0)` calls that React `act()`
 * does not own, and each drained callback may schedule the next one. Draining this many macrotask
 * turns after every test covers the observed three-deep chain; the cost is ~1ms per turn in DOM workers.
 */
const RADIX_TEARDOWN_MACROTASK_TURNS = 3;

function restoreEnvAndGlobals() {
  for (const key of Object.keys(process.env)) {
    if (!(key in baseline.env)) {
      delete process.env[key];
    }
  }
  for (const [key, val] of Object.entries(baseline.env)) {
    if (val === undefined) {
      delete process.env[key];
    } else if (process.env[key] !== val) {
      process.env[key] = val;
    }
  }
  console.log = baseline.console.log;
  console.warn = baseline.console.warn;
  console.error = baseline.console.error;
  if (globalThis.window === undefined && globalThis.fetch !== baseline.fetch) {
    globalThis.fetch = baseline.fetch;
  }
}

function clearBuiltinClientBuses() {
  try {
    const g = /** @type {Record<symbol, unknown>} */ (/** @type {unknown} */ (globalThis));
    for (const sym of Object.getOwnPropertySymbols(globalThis)) {
      const key = Symbol.keyFor(sym);
      if (typeof key !== 'string' || !key.startsWith('helmx:builtin:')) continue;
      const slot = g[sym];
      if (slot && typeof slot === 'object' && 'timer' in slot && slot.timer !== undefined) {
        try {
          clearInterval(/** @type {ReturnType<typeof setInterval>} */ (slot.timer));
        } catch {
          // Ignore invalid timer handles
        }
      }
      delete g[sym];
    }
  } catch {
    // Ignore read-only global symbols
  }
}

afterEach(async () => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  restoreEnvAndGlobals();
  if (globalThis.window !== undefined && globalThis.document !== undefined) {
    // Drain Radix teardown timers while this test's DOM is still mounted so they cannot fire into the
    // next test (or, in a shared worker, into the next file) and steal focus or dismiss the next open.
    for (let i = 0; i < RADIX_TEARDOWN_MACROTASK_TURNS; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
  }
});

afterAll(async () => {
  restoreEnvAndGlobals();
  clearBuiltinClientBuses();
  if (globalThis.window !== undefined && globalThis.document !== undefined) {
    try {
      const domHelperPath = '../packages/test-kit/src/dom.ts';
      const { resetHappyDom } = await import(domHelperPath);
      resetHappyDom();
    } catch {
      // Ignore if dom helper was not loaded in this worker.
    }
  }
});
