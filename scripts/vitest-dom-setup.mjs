/**
 * Vitest DOM-pool setup:
 * 1. Eagerly registers the shared happy-dom host before any test module imports React/Radix
 *    primitives, preventing SSR-fallback hooks from being frozen inside a shared DOM worker;
 * 2. In non-isolated shared DOM workers, pre-warms React.lazy / dynamic-import chunks once per
 *    worker so mid-test lazy imports resolve synchronously from vite-node's module cache instead
 *    of starting in-flight birpc fetches that can get orphaned across file channel swaps (which
 *    otherwise stall worker recycling for birpc's 60s RPC timeout).
 */
const domHelperPath = '../packages/test-kit/src/dom.ts';
const { ensureHappyDom } = await import(domHelperPath);
ensureHappyDom();

const UI_LAZY_PRELOAD_SYM = Symbol.for('helmx:vitest-dom-setup:ui-preloaded');
const WEB_LAZY_PRELOAD_SYM = Symbol.for('helmx:vitest-dom-setup:web-preloaded');
const g = /** @type {Record<symbol | string, unknown>} */ (/** @type {unknown} */ (globalThis));
const forceIsolate = process.env.VITEST_FORCE_ISOLATE === '1';

if (!forceIsolate) {
  if (!g[UI_LAZY_PRELOAD_SYM]) {
    g[UI_LAZY_PRELOAD_SYM] = true;
    const mdRuntimePath = '../packages/ui/src/primitives/markdown-editor/runtime.ts';
    await import(mdRuntimePath).catch(() => {});
  }

  const workerFile = /** @type {{ filepath?: string } | undefined} */ (g.__vitest_worker__)?.filepath ?? '';
  const isWebTest = workerFile.replace(/\\/g, '/').includes('/packages/web/test/');
  if (isWebTest && !g[WEB_LAZY_PRELOAD_SYM]) {
    g[WEB_LAZY_PRELOAD_SYM] = true;
    const webLazyModules = [
      '../packages/web/src/overview/ConversationOverview.tsx',
      '../packages/web/src/models/ModelCenter.tsx',
      '../packages/web/src/nodes/NodeCenter.tsx',
      '../packages/web/src/plugins/PluginCenter.tsx',
      '../packages/web/src/profiles/ProfileCenter.tsx',
      '../packages/web/src/skills/SkillCenter.tsx',
      '../packages/web/src/omnibox/OmniboxModal.tsx',
      '../packages/web/src/modals/ShortcutsModal.tsx',
      '../packages/web/src/modals/HubChangelogModal.tsx',
      '../packages/web/src/conversation/ArtifactPreviewModal.tsx',
      '../packages/web/src/conversation/WorkspaceFilePreviewModal.tsx',
      '../packages/web/src/skills/SkillPreviewModal.tsx',
    ];
    await Promise.allSettled(webLazyModules.map((mod) => import(mod)));
  }
}
