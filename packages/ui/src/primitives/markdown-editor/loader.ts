/**
 * On-demand lazy loader for `@helmx/ui`'s Headless Milkdown WYSIWYG runtime (`./runtime.js`).
 *
 * - Deduplicates concurrent dynamic `import('./runtime.js')` requests;
 * - Clears cached promise on load failure so subsequent retries recover cleanly;
 * - Exposes `preloadMarkdownEditorRuntime()` for eager hover/idle preloading and
 *   `createMarkdownEditorLoader()` for isolated unit test overrides.
 */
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
  MarkdownEditorResolvedImage,
  MarkdownHardBreakStyle,
  MarkdownSerializationOptions,
  MarkdownWysiwygEditorInstance,
  MarkdownWysiwygEditorOptions,
} from './runtime.js'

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
  MarkdownEditorResolvedImage,
  MarkdownHardBreakStyle,
  MarkdownSerializationOptions,
  MarkdownWysiwygEditorInstance,
  MarkdownWysiwygEditorOptions,
}

export interface MarkdownEditorRuntime {
  createMarkdownWysiwygEditor: (
    options: MarkdownWysiwygEditorOptions,
  ) => Promise<MarkdownWysiwygEditorInstance>
}

export type MarkdownEditorImporter = () => Promise<MarkdownEditorRuntime>

export interface MarkdownEditorLoader {
  load: () => Promise<MarkdownEditorRuntime>
  reset: () => void
}

const importDefaultRuntime: MarkdownEditorImporter = () => import('./runtime.js')

export function createMarkdownEditorLoader(
  importer: MarkdownEditorImporter = importDefaultRuntime,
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

export const defaultMarkdownEditorLoader: MarkdownEditorLoader = createMarkdownWysiwygLoaderAlias()

function createMarkdownWysiwygLoaderAlias(): MarkdownEditorLoader {
  return createMarkdownEditorLoader()
}

/** Preloads the async Milkdown WYSIWYG chunk on demand (concurrent-deduped). */
export function preloadMarkdownEditorRuntime(): Promise<MarkdownEditorRuntime> {
  return defaultMarkdownEditorLoader.load()
}
