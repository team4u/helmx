/**
 * On-demand lazy loader for `@helmx/ui`'s Headless Milkdown WYSIWYG runtime.
 * Deduplicates concurrent dynamic imports via `runtime-bridge.mjs` and clears cached
 * attempts on failure so retries recover cleanly. Never traverses `@milkdown/*` in typechecks.
 */
import { loadMarkdownEditorRuntime } from './runtime-bridge.mjs'
import type { MarkdownEditorImporter, MarkdownEditorLoader, MarkdownEditorRuntime } from './types.js'

export type {
  CodeBlockLabels,
  CodeBlockPreviewSlot,
  CodeHighlightSpan,
  CodeLanguagePickerRequest,
  GitHubAlertKind,
  GitHubAlertLabels,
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
    reset: () => { currentAttempt = null },
  }
}

export const defaultMarkdownEditorLoader: MarkdownEditorLoader = createMarkdownEditorLoader()

/** Preloads the async Milkdown WYSIWYG chunk on demand (concurrent-deduped). */
export function preloadMarkdownEditorRuntime(): Promise<MarkdownEditorRuntime> {
  return defaultMarkdownEditorLoader.load()
}
