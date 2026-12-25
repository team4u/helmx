/**
 * Vitest DOM-pool setup:
 * 1. Eagerly registers the shared happy-dom host before any test module imports React/Radix
 *    primitives, preventing SSR-fallback hooks from being frozen inside a shared DOM worker;
 * 2. Re-runs per test file even in a shared worker: resets module-level Web timing state (the
 *    server-clock offset) before every test, so state observed by an earlier file's SSE frames
 *    cannot leak into a later file's elapsed-time assertions. Side-effect modules such as
 *    `register-happy-dom.ts` are cached per worker and cannot register hooks for later files.
 */
import { beforeEach } from 'vitest';

const domHelperPath = '../packages/test-kit/src/dom.ts';
const { ensureHappyDom } = await import(domHelperPath);
ensureHappyDom();

const { resetServerClock } = await import('../packages/web/src/lib/server-clock.ts');
beforeEach(() => {
  resetServerClock();
});
