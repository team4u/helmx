/**
 * Vitest DOM-pool setup:
 * 1. Eagerly registers the shared happy-dom host before any test module imports React/Radix
 *    primitives, preventing SSR-fallback hooks from being frozen inside a shared DOM worker;
 * 2. Reset the server clock and standby drafts before every test. In shared workers, an earlier
 *    file's unscoped draft could otherwise match a later store's default project. Side-effect modules such as
 *    `register-happy-dom.ts` are cached per worker and cannot register hooks for later files.
 */
import { beforeEach } from 'vitest';

const domHelperPath = '../packages/test-kit/src/dom.ts';
const { ensureHappyDom } = await import(domHelperPath);
ensureHappyDom();

const { resetServerClock } = await import('../packages/web/src/lib/server-clock.ts');
const standbyDraftsPath = '../packages/web/src/conversation/agent-standby/standby-drafts.ts';
const { resetStandbyDrafts } = await import(standbyDraftsPath);
beforeEach(() => {
  resetServerClock();
  resetStandbyDrafts();
});
