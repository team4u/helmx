/**
 * Pure Node tests for `builtin:notes` title/copy helpers & compiled `NoteWysiwygEditor.tsx` bundle / SSR safety.
 */
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { test } from 'vitest'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { CLIENT_SHARED_GLOBALS, buildPluginClientBundleDir } from '@helmx/plugin-build'
import { PLUGIN_CLIENT_CSS_EXPORT } from '@helmx/protocol'
import { cleanupDir, makeTempDir } from '@helmx/test-kit/node'
import { buildCopyableNoteMarkdown, validateClientNoteTitle } from '../src/notes/client/note-title.ts'
import { extractMarkdownHeadings } from '../src/notes/client/toc.ts'
import { parseNoteMarkdown } from '../src/notes/note-markdown.ts'

const notesClientRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../src/notes/client')

test('note-title, copyable H1 promotion, external frontmatter TOC/preview, and <br /> stripping', () => {
  for (const [inp, exp] of [
    ['架构评审 (v2)', null], ['   ', 'empty'], ['bad/name', 'illegal_chars'], ['bad:name', 'illegal_chars'],
    ['.hidden', 'reserved_dot'], ['..', 'reserved_dot'], ['a'.repeat(181), 'too_long'],
  ] as const) assert.equal(validateClientNoteTitle(inp), exp)

  assert.equal(buildCopyableNoteMarkdown('Plain body.', 'My Note'), '# My Note\n\nPlain body.')
  assert.equal(buildCopyableNoteMarkdown('# Existing\n\nBody.', 'My Note'), '# Existing\n\nBody.')
  assert.equal(buildCopyableNoteMarkdown('\uFEFFBody.\r\n\r\n---\r\n\r\n### 原始记录\r\n\r\nRaw.', 'Spec'), '# Spec\n\nBody.\n\n---\n\n### 原始记录\n\nRaw.')

  const ext = '---\n# YAML comment\ntitle: Ignored\ntags: [a]\n---\n\n## Real Section\n\nActual prose.'
  const parsed = parseNoteMarkdown(ext, 'topics/External Doc.md')
  assert.ok(parsed.title === 'External Doc' && parsed.body.startsWith('---\n# YAML') && !parsed.excerpt.includes('Ignored') && !parsed.preview.includes('tags:') && parsed.preview.includes('Actual prose.'))
  assert.deepEqual(extractMarkdownHeadings(ext).map((h) => ({ level: h.level, text: h.text, line: h.line })), [{ level: 2, text: 'Real Section', line: 7 }])

  const br = parseNoteMarkdown('* first\n* <br />\n- [ ] <br />\n\n<br />\n\nFinal.', 'topics/Br.md')
  assert.ok(!br.excerpt.includes('<br') && !br.preview.includes('<br') && br.preview.includes('Final.'))
})

test('plugin-build, SSR safety, and clean client hook boundaries for NoteWysiwygEditor.tsx', async () => {
  const tempRoot = await makeTempDir('helmx-notes-editor-build-')
  const outDir = join(tempRoot, 'dist-client')
  const g = globalThis as Record<string, unknown>
  const saved = new Map<string, unknown>()
  const setG = (k: string, v: unknown) => { saved.set(k, g[k]); g[k] = v }

  try {
    const built = await buildPluginClientBundleDir({ pluginId: 'builtin:notes', clientRoot: notesClientRoot, outDir, modules: ['NoteWysiwygEditor.tsx'] })
    const entry = built.manifest.modules['NoteWysiwygEditor.tsx']!
    assert.ok(entry.exports.includes('NoteWysiwygEditor') && entry.exports.includes(PLUGIN_CLIENT_CSS_EXPORT) && (entry.chunks?.length ?? 0) === 0)
    const entryPath = join(outDir, entry.entryFile)
    const src = await readFile(entryPath, 'utf8')
    assert.ok(src.includes('__helmx_shared_ui') && src.includes('MarkdownEditor') && !src.includes('@milkdown/') && src.includes('@layer plugin-ui') && src.includes('[data-plugin-id=\\"builtin:notes\\"]') && !src.includes('__helmx_shared_lucide_react'))

    const req = createRequire(new URL('../../plugin-client/package.json', import.meta.url))
    const React = req('react') as typeof import('react')
    const ReactDOMServer = req('react-dom/server') as { renderToString: (node: import('react').ReactNode) => string }
    const [HelmxUi, HelmxPluginClient] = await Promise.all([import('@helmx/ui'), import('@helmx/plugin-client')])
    setG(CLIENT_SHARED_GLOBALS['react']!, React)
    setG(CLIENT_SHARED_GLOBALS['react-dom']!, req('react-dom'))
    setG(CLIENT_SHARED_GLOBALS['react/jsx-runtime']!, req('react/jsx-runtime'))
    setG(CLIENT_SHARED_GLOBALS['@helmx/ui']!, HelmxUi)
    setG(CLIENT_SHARED_GLOBALS['@helmx/plugin-client']!, HelmxPluginClient)

    const mod = (await import(pathToFileURL(entryPath).href)) as { NoteWysiwygEditor: React.ComponentType<Record<string, unknown>> }
    const props = { notePath: 'topics/SSR.md', noteTitle: 'SSR Test', originalContent: 'Hello **world**.', draftContent: 'Hello **world**.', saving: false, isDirty: false, onDraftChange: () => {}, onSave: () => {} }
    const htmlEn = ReactDOMServer.renderToString(React.createElement(mod.NoteWysiwygEditor, props))
    assert.ok(htmlEn.includes('SSR Test') && htmlEn.includes('Heading') && htmlEn.includes('Insert') && !htmlEn.includes('helmx-md-toolbar-mode') && !htmlEn.includes('notes-wysiwyg-footer') && !htmlEn.includes('<select') && !htmlEn.includes('type="search"'))

    const zhHost = { getLocale: () => 'zh-CN' as const, subscribePrefs: () => () => {} } as unknown as import('@helmx/plugin-client').PluginClientHostPort
    const htmlZh = ReactDOMServer.renderToString(React.createElement(HelmxPluginClient.PluginClientHostContext.Provider, { value: zhHost }, React.createElement(mod.NoteWysiwygEditor, { ...props, isDirty: true })))
    assert.ok(htmlZh.includes('一级标题') && htmlZh.includes('插入') && !htmlZh.includes('源码') && !htmlZh.includes('<select'))
  } finally {
    for (const [k, prev] of saved) { if (prev === undefined) delete g[k]; else g[k] = prev }
    await cleanupDir(tempRoot)
  }

  const [tab, ed, va] = await Promise.all([
    import('../src/notes/client/useNoteTabLifecycle.ts'),
    import('../src/notes/client/useNoteEditorSession.ts'),
    import('../src/notes/client/useNotesVaultsAndAssets.ts'),
  ])
  assert.ok(typeof tab.useNoteTabLifecycle === 'function' && typeof ed.useNoteEditorSession === 'function' && typeof va.useNotesVaultsAndAssets === 'function')
})
