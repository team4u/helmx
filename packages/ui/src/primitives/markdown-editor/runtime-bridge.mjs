/**
 * Dynamic import boundary isolating `./runtime.js` (and its `@milkdown/*` imports)
 * behind `runtime-bridge.d.mts` so `tsconfig.check.json` (`NodeNext`) stays isolated
 * while Vite and `tsx` still resolve and code-split `./runtime.js` cleanly.
 */
export function loadMarkdownEditorRuntime() {
  return import('./runtime.js')
}
