/**
 * Pure Node tests for `builtin:notes` title/copy helpers & compiled editor bundle:
 * - Client filename title validation & copyable Markdown H1 promotion (`note-title.ts`);
 * - Real `@helmx/plugin-build` esbuild compilation of `NoteWysiwygEditor.tsx` verifying
 *   containment, CSS policy, `scopePluginCss`, shared `@helmx/ui` `<MarkdownEditor />`
 *   consumption without private `@milkdown/*` chunks, and SSR `renderToString` safety.
 */
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { test } from 'vitest'
import { fileURLToPath, pathToFileURL } from 'node:url'
import {
  CLIENT_SHARED_GLOBALS,
  buildPluginClientBundleDir,
} from '@helmx/plugin-build'
import { PLUGIN_CLIENT_CSS_EXPORT } from '@helmx/protocol'
import { cleanupDir, makeTempDir } from '@helmx/test-kit/node'
import {
  buildCopyableNoteMarkdown,
  validateClientNoteTitle,
} from '../src/notes/client/note-title.ts'
import { extractMarkdownHeadings } from '../src/notes/client/toc.ts'
import { parseNoteMarkdown } from '../src/notes/note-markdown.ts'

const here = dirname(fileURLToPath(import.meta.url))
const notesClientRoot = resolve(here, '../src/notes/client')

test('note-title: validateClientNoteTitle enforces safe filename rules and buildCopyableNoteMarkdown promotes H1 when absent', () => {
  assert.equal(validateClientNoteTitle('架构评审 (v2)'), null)
  assert.equal(validateClientNoteTitle('   '), 'empty')
  assert.equal(validateClientNoteTitle('bad/name'), 'illegal_chars')
  assert.equal(validateClientNoteTitle('bad:name'), 'illegal_chars')
  assert.equal(validateClientNoteTitle('.hidden'), 'reserved_dot')
  assert.equal(validateClientNoteTitle('..'), 'reserved_dot')
  assert.equal(validateClientNoteTitle('a'.repeat(181)), 'too_long')

  assert.equal(
    buildCopyableNoteMarkdown('Plain body without heading.', 'My Note'),
    '# My Note\n\nPlain body without heading.',
  )
  assert.equal(
    buildCopyableNoteMarkdown('# Existing Heading\n\nBody line.', 'My Note'),
    '# Existing Heading\n\nBody line.',
  )
  assert.equal(
    buildCopyableNoteMarkdown('\uFEFFBody line.\r\n\r\n---\r\n\r\n### 原始记录\r\n\r\nRaw note.', 'Design Spec'),
    '# Design Spec\n\nBody line.\n\n---\n\n### 原始记录\n\nRaw note.',
  )

  // External Markdown files with leading YAML frontmatter keep raw body & filename title while
  // skipping YAML keys/comments in list excerpt/preview and TOC outline extraction.
  const externalNote = [
    '---',
    '# YAML comment should not become heading',
    'title: Ignored YAML Title',
    'tags: [obsidian, external]',
    '---',
    '',
    '## Real Section',
    '',
    'Actual prose summary line.',
  ].join('\n')
  const parsed = parseNoteMarkdown(externalNote, 'topics/External Doc.md')
  assert.equal(parsed.title, 'External Doc')
  assert.ok(parsed.body.startsWith('---\n# YAML comment'))
  assert.equal(parsed.excerpt.includes('Ignored YAML Title'), false)
  assert.ok(parsed.excerpt.includes('Actual prose summary line.'))
  assert.equal(parsed.preview.includes('tags:'), false)
  assert.ok(parsed.preview.includes('Actual prose summary line.'))
  const headings = extractMarkdownHeadings(externalNote)
  assert.deepEqual(
    headings.map((h) => ({ level: h.level, text: h.text, line: h.line })),
    [{ level: 2, text: 'Real Section', line: 7 }],
  )

  const noteWithBrPlaceholders = [
    '* first item',
    '* <br />',
    '- [ ] <br />',
    '',
    '<br />',
    '',
    'Final summary line.',
  ].join('\n')
  const parsedBr = parseNoteMarkdown(noteWithBrPlaceholders, 'topics/Br Note.md')
  assert.equal(parsedBr.excerpt.includes('<br'), false, 'excerpt must omit placeholder <br />')
  assert.equal(parsedBr.preview.includes('<br'), false, 'preview must omit placeholder <br />')
  assert.ok(parsedBr.preview.includes('Final summary line.'))
})

test('plugin-build & SSR: NoteWysiwygEditor.tsx consumes shared @helmx/ui MarkdownEditor with zero private chunks and renders cleanly via renderToString', async () => {
  const tempRoot = await makeTempDir('helmx-notes-editor-build-')
  const outDir = join(tempRoot, 'dist-client')

  const g = globalThis as Record<string, unknown>
  const savedGlobals = new Map<string, unknown>()
  const setSharedGlobal = (key: string, value: unknown): void => {
    savedGlobals.set(key, g[key])
    g[key] = value
  }

  try {
    const built = await buildPluginClientBundleDir({
      pluginId: 'builtin:notes',
      clientRoot: notesClientRoot,
      outDir,
      modules: ['NoteWysiwygEditor.tsx'],
    })

    const entry = built.manifest.modules['NoteWysiwygEditor.tsx']
    assert.ok(entry !== undefined, 'manifest must contain NoteWysiwygEditor.tsx')
    assert.ok(entry.exports.includes('NoteWysiwygEditor'), 'bundle must export NoteWysiwygEditor')
    assert.ok(entry.exports.includes(PLUGIN_CLIENT_CSS_EXPORT), 'bundle must export scoped CSS')
    assert.equal(
      entry.chunks?.length ?? 0,
      0,
      'NoteWysiwygEditor must use shared @helmx/ui MarkdownEditor with zero private Milkdown chunks',
    )

    const entryPath = join(outDir, entry.entryFile)
    const entrySource = await readFile(entryPath, 'utf8')
    assert.ok(entrySource.includes('__helmx_shared_ui'), 'bundle must resolve MarkdownEditor from @helmx/ui global')
    assert.ok(entrySource.includes('MarkdownEditor'), 'bundle must reference MarkdownEditor')
    assert.equal(entrySource.includes('@milkdown/'), false, 'bundle must not contain @milkdown imports')
    assert.ok(entrySource.includes('@layer plugin-ui'), 'compiled CSS must be wrapped in @layer plugin-ui')
    assert.ok(
      entrySource.includes('[data-plugin-id=\\"builtin:notes\\"]'),
      'compiled CSS must be scoped to builtin:notes',
    )
    assert.equal(
      entrySource.includes('__helmx_shared_lucide_react'),
      false,
      'NoteWysiwygEditor entry should not pull full lucide-react namespace',
    )

    // Load the actual compiled entry bundle in pure Node and verify SSR renderToString safety.
    const req = createRequire(new URL('../../plugin-client/package.json', import.meta.url))
    const React = req('react') as typeof import('react')
    const ReactJsxRuntime = req('react/jsx-runtime') as unknown
    const ReactDOM = req('react-dom') as unknown
    const ReactDOMServer = req('react-dom/server') as {
      renderToString: (node: import('react').ReactNode) => string
    }
    const HelmxUi = await import('@helmx/ui')
    const HelmxPluginClient = await import('@helmx/plugin-client')

    setSharedGlobal(CLIENT_SHARED_GLOBALS['react']!, React)
    setSharedGlobal(CLIENT_SHARED_GLOBALS['react-dom']!, ReactDOM)
    setSharedGlobal(CLIENT_SHARED_GLOBALS['react/jsx-runtime']!, ReactJsxRuntime)
    setSharedGlobal(CLIENT_SHARED_GLOBALS['@helmx/ui']!, HelmxUi)
    setSharedGlobal(CLIENT_SHARED_GLOBALS['@helmx/plugin-client']!, HelmxPluginClient)

    const mod = (await import(pathToFileURL(entryPath).href)) as {
      NoteWysiwygEditor: React.ComponentType<Record<string, unknown>>
    }

    const noteSample = 'Hello **world**.\n\n---\n\n### 原始记录\n\nOriginal\n'
    const htmlEn = ReactDOMServer.renderToString(
      React.createElement(mod.NoteWysiwygEditor, {
        notePath: 'topics/SSR Test.md',
        noteTitle: 'SSR Test',
        originalContent: noteSample,
        draftContent: noteSample,
        saving: false,
        isDirty: false,
        onDraftChange: () => {},
        onSave: () => {},
      }),
    )
    assert.equal(htmlEn.includes('helmx-md-toolbar-mode'), false, 'Notes editor must omit WYSIWYG/Source switcher')
    assert.ok(htmlEn.includes('SSR Test'))
    assert.ok(htmlEn.includes('Heading'))
    assert.ok(htmlEn.includes('Insert'))
    assert.equal(htmlEn.includes('notes-wysiwyg-footer'), false)
    assert.equal(htmlEn.includes('<select'), false)
    assert.equal(htmlEn.includes('type="search"'), false)

    const zhHost = {
      getLocale: () => 'zh-CN' as const,
      subscribePrefs: () => () => {},
    } as unknown as import('@helmx/plugin-client').PluginClientHostPort
    const htmlZh = ReactDOMServer.renderToString(
      React.createElement(
        HelmxPluginClient.PluginClientHostContext.Provider,
        { value: zhHost },
        React.createElement(mod.NoteWysiwygEditor, {
          notePath: 'topics/SSR Test.md',
          noteTitle: 'SSR Test',
          originalContent: noteSample,
          draftContent: noteSample,
          saving: false,
          isDirty: true,
          onDraftChange: () => {},
          onSave: () => {},
        }),
      ),
    )

    assert.equal(htmlZh.includes('helmx-md-toolbar-mode'), false)
    assert.equal(htmlZh.includes('源码'), false)
    assert.ok(htmlZh.includes('一级标题'))
    assert.ok(htmlZh.includes('插入'))
    assert.ok(htmlZh.includes('SSR Test'))
    assert.equal(htmlZh.includes('notes-wysiwyg-footer'), false)
    assert.equal(htmlZh.includes('<select'), false)
    assert.equal(htmlZh.includes('type="search"'), false)
  } finally {
    for (const [key, prev] of savedGlobals.entries()) {
      if (prev === undefined) delete g[key]
      else g[key] = prev
    }
    await cleanupDir(tempRoot)
  }
})

test('SP-6c: consolidated notes client domain hooks expose clean module boundaries without escaping clientRoot', async () => {
  const tabMod = await import('../src/notes/client/useNoteTabLifecycle.ts')
  const editorMod = await import('../src/notes/client/useNoteEditorSession.ts')
  const vaultMod = await import('../src/notes/client/useNotesVaultsAndAssets.ts')
  assert.equal(typeof tabMod.useNoteTabLifecycle, 'function')
  assert.equal(typeof editorMod.useNoteEditorSession, 'function')
  assert.equal(typeof vaultMod.useNotesVaultsAndAssets, 'function')
})
