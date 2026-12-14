/**
 * On-demand lazy loader for `@helmx/ui`'s Headless Milkdown WYSIWYG runtime.
 *
 * - Deduplicates concurrent dynamic imports via `runtime-bridge.mjs`;
 * - Clears cached promise on load failure so subsequent retries recover cleanly;
 * - Exposes `preloadMarkdownEditorRuntime()` for eager hover/idle preloading and
 *   `createMarkdownEditorLoader()` for isolated unit test overrides.
 *
 * Imports pure contracts from `./types.js` and the typed bridge `./runtime-bridge.mjs`
 * so `NodeNext` typecheck roots (e.g. `tsconfig.check.json`) never traverse `@milkdown/*`.
 */
import { loadMarkdownEditorRuntime } from './runtime-bridge.mjs'
import type {
  CodeBlockLabels,
  CodeBlockPreviewSlot,
  CodeHighlightSpan,
  CodeLanguagePickerRequest,
  GitHubAlertKind,
  HljsTokenKind,
  MarkdownControlAttributes,
  MarkdownEditorActiveState,
  MarkdownEditorCursorContext,
  MarkdownEditorFocusPoint,
  MarkdownEditorFocusPointOptions,
  MarkdownEditorImporter,
  MarkdownEditorLinkContext,
  MarkdownEditorLoader,
  MarkdownEditorResolvedImage,
  MarkdownEditorRuntime,
  MarkdownEditorTableState,
  MarkdownFindMatchState,
  MarkdownFindQuery,
  MarkdownHardBreakStyle,
  MarkdownSerializationOptions,
  MarkdownSetLinkOptions,
  MarkdownTableAlignment,
  MarkdownWysiwygEditorInstance,
  MarkdownWysiwygEditorOptions,
} from './types.js'

export type {
  CodeBlockLabels,
  CodeBlockPreviewSlot,
  CodeHighlightSpan,
  CodeLanguagePickerRequest,
  GitHubAlertKind,
  HljsTokenKind,
  MarkdownControlAttributes,
  MarkdownEditorActiveState,
  MarkdownEditorCursorContext,
  MarkdownEditorFocusPoint,
  MarkdownEditorFocusPointOptions,
  MarkdownEditorImporter,
  MarkdownEditorLinkContext,
  MarkdownEditorLoader,
  MarkdownEditorResolvedImage,
  MarkdownEditorRuntime,
  MarkdownEditorTableState,
  MarkdownFindMatchState,
  MarkdownFindQuery,
  MarkdownHardBreakStyle,
  MarkdownSerializationOptions,
  MarkdownSetLinkOptions,
  MarkdownTableAlignment,
  MarkdownWysiwygEditorInstance,
  MarkdownWysiwygEditorOptions,
}

export function createMarkdownEditorLoader(
  importer: MarkdownEditorImporter = loadMarkdownEditorRuntime,
): MarkdownEditorLoader {
  let currentAttempt: Promise<MarkdownEditorRuntime> | null = null

  const load = (): Promise<MarkdownEditorRuntime> => {
    if (currentAttempt !== null) return currentAttempt
    const attempt = (async () => {
      const mod = await importer()
      if (!mod || typeof mod.createMarkdownWysiwygEditor !== 'function') {
        throw new Error('Loaded MarkdownEditor runtime is missing createMarkdownWysiwygEditor')
      }
      return mod
    })().catch((err: unknown) => {
      if (currentAttempt === attempt) currentAttempt = null
      throw err
    })
    currentAttempt = attempt
    return attempt
  }

  return {
    load,
    reset: () => {
      currentAttempt = null
    },
  }
}

export const defaultMarkdownEditorLoader: MarkdownEditorLoader = createMarkdownEditorLoader()

/** Preloads the async Milkdown WYSIWYG chunk on demand (concurrent-deduped). */
export function preloadMarkdownEditorRuntime(): Promise<MarkdownEditorRuntime> {
  return defaultMarkdownEditorLoader.load()
}
