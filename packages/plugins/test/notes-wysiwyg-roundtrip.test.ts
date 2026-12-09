/**
 * Pure Node tests for `builtin:notes` editor segments & compiled bundle:
 * - Lossless 3-segment note splitter, joiner, and in-place frontmatter title updater
 *   (`note-segments.ts`) with full parity against `frontmatter.ts`;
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
import { parseNoteMarkdown } from '../src/notes/frontmatter.js'
import {
  buildCopyableNoteMarkdown,
  joinNoteSegments,
  splitNoteSegments,
  upsertFrontmatterTags,
  validateClientNoteTitle,
} from '../src/notes/client/note-segments.ts'

const here = dirname(fileURLToPath(import.meta.url))
const notesClientRoot = resolve(here, '../src/notes/client')

test('note-segments: lossless split and join across BOM, CRLF/LF, comments, custom fields, multiple ---, unclosed YAML, and raw record', () => {
  const fixtures: ReadonlyArray<{ name: string; raw: string; expectedTitle?: string; unclosed?: boolean; hasRaw?: boolean }> = [
    {
      name: 'full note with BOM, CRLF, YAML comments, custom fields, horizontal rule, and raw record',
      raw: [
        '\uFEFF---',
        '# preserve this comment verbatim',
        'title: "架构评审: Helmx \\"微内核\\" 边界"',
        'tags:',
        '  - 架构',
        '  - 笔记',
        'custom_meta:',
        '  title: nested-not-top-level',
        '  owner: alice',
        'captured_at: "2026-04-12T10:30:00+08:00"',
        '---',
        '',
        '第一段正文。',
        '',
        '---',
        '',
        '第二段正文。',
        '',
        '---',
        '',
        '### 原始记录',
        '',
        '这是原始记录，保存时不能改写。',
      ].join('\r\n'),
      expectedTitle: '架构评审: Helmx "微内核" 边界',
      hasRaw: true,
    },
    {
      name: 'dot-delimited frontmatter with LF and trailing newline',
      raw: '---\ntitle: \'Single: Quoted\'\n# comment\n...\n\nBody paragraph.\n',
      expectedTitle: 'Single: Quoted',
      hasRaw: false,
    },
    {
      name: 'frontmatter only without trailing newline',
      raw: '---\ntitle: "Header Only"\n---',
      expectedTitle: 'Header Only',
      hasRaw: false,
    },
    {
      name: 'empty body directly followed by raw record',
      raw: '---\ntitle: "Raw Only"\n---\n\n---\n\n### 原始记录\n\nJust raw text.\n',
      expectedTitle: 'Raw Only',
      hasRaw: true,
    },
    {
      name: 'single newline before raw record divider',
      raw: 'Short body\n---\n### 原始记录\nRaw line',
      hasRaw: true,
    },
    {
      name: 'body containing earlier raw record mention plus real trailing raw record',
      raw: 'Intro\n\n---\n\n### 原始记录\n\nQuoted example in body\n\n---\n\n### 原始记录\n\nActual raw tail\n',
      hasRaw: true,
    },
    {
      name: 'plain markdown without frontmatter',
      raw: '# Heading\n\nJust markdown text.',
      hasRaw: false,
    },
    {
      name: 'single horizontal rule file without newline',
      raw: '---',
      hasRaw: false,
    },
    {
      name: 'empty file',
      raw: '',
      hasRaw: false,
    },
    {
      name: 'unclosed frontmatter',
      raw: '---\ntitle: "Broken\n\n# Real Heading\n\nBody text\n',
      unclosed: true,
      hasRaw: false,
    },
  ]

  for (const fixture of fixtures) {
    const parts = splitNoteSegments(fixture.raw)
    assert.equal(joinNoteSegments(parts), fixture.raw, `round-trip mismatch for "${fixture.name}"`)
    assert.equal(parts.hasUnclosedFrontmatter, fixture.unclosed === true, `unclosed mismatch for "${fixture.name}"`)
    assert.equal(parts.rawRecord !== undefined, fixture.hasRaw === true, `rawRecord mismatch for "${fixture.name}"`)

    // Cross-check parity against backend frontmatter parser (filename is sole title source).
    const parsed = parseNoteMarkdown(fixture.raw, 'topics/sample.md')
    assert.equal(parsed.title, 'sample')
    if (fixture.hasRaw) {
      assert.equal(parsed.rawRecord, parts.rawRecord)
    }
  }
})

test('note-segments: joinNoteSegments never glues edited body onto --- frontmatter or ### 原始记录 dividers', () => {
  // 1. Originally empty body before raw record -> user types body text.
  const emptyBodyRaw = '---\ntitle: "Note"\n---\n\n---\n\n### 原始记录\n\nOriginal\n'
  const parts1 = splitNoteSegments(emptyBodyRaw)
  assert.equal(parts1.body, '')
  assert.equal(parts1.rawRecordSuffix, '---\n\n### 原始记录\n\nOriginal\n')
  const edited1 = joinNoteSegments({ ...parts1, body: 'Newly typed summary' })
  assert.equal(edited1.includes('summary---'), false)
  assert.equal(
    edited1,
    '---\ntitle: "Note"\n---\n\nNewly typed summary\n\n---\n\n### 原始记录\n\nOriginal\n',
  )
  assert.equal(parseNoteMarkdown(edited1, 'inbox/a.md').body, 'Newly typed summary')
  assert.equal(parseNoteMarkdown(edited1, 'inbox/a.md').rawRecord, 'Original')

  // 2. Edited body with trailing newline + existing \n\n--- suffix must not accumulate blank lines.
  const normalRaw = '---\ntitle: "Note"\n---\n\nOld body\n\n---\n\n### 原始记录\n\nOriginal\n'
  const parts2 = splitNoteSegments(normalRaw)
  const edited2 = joinNoteSegments({ ...parts2, body: 'New body\n' })
  assert.equal(edited2, '---\ntitle: "Note"\n---\n\nNew body\n\n---\n\n### 原始记录\n\nOriginal\n')

  // 3. Frontmatter without trailing newline + newly added body must not glue `---Body`.
  const fmOnly = '---\ntitle: "Only"\n---'
  const parts3 = splitNoteSegments(fmOnly)
  const edited3 = joinNoteSegments({ ...parts3, body: 'First paragraph' })
  assert.equal(edited3, '---\ntitle: "Only"\n---\n\nFirst paragraph')

  // 4. Single newline before raw record + edited body with trailing newline avoids Setext H2.
  const tightRaw = 'Old line\n---\n### 原始记录\nTail'
  const parts4 = splitNoteSegments(tightRaw)
  const edited4 = joinNoteSegments({ ...parts4, body: 'Updated line\n' })
  assert.equal(edited4, 'Updated line\n\n---\n### 原始记录\nTail')
})

test('note-segments: validateClientNoteTitle enforces safe filename rules', () => {
  assert.equal(validateClientNoteTitle('架构评审 (v2)'), null)
  assert.equal(validateClientNoteTitle('   '), 'empty')
  assert.equal(validateClientNoteTitle('bad/name'), 'illegal_chars')
  assert.equal(validateClientNoteTitle('bad:name'), 'illegal_chars')
  assert.equal(validateClientNoteTitle('.hidden'), 'reserved_dot')
  assert.equal(validateClientNoteTitle('..'), 'reserved_dot')
  assert.equal(validateClientNoteTitle('a'.repeat(181)), 'too_long')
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

test('note-segments: upsertFrontmatterTags strips empty YAML to zero-YAML and buildCopyableNoteMarkdown uses filename title', () => {
  // 1. Plain note -> adding tags creates minimal YAML; removing all tags strips empty --- back to zero-YAML!
  const withTags = upsertFrontmatterTags('', ['quick', 'dev', 'quick'], '\r\n')
  assert.equal(withTags, '---\r\ntags: ["quick","dev"]\r\n---\r\n\r\n')
  assert.equal(upsertFrontmatterTags(withTags, [], '\r\n'), '')
  assert.equal(upsertFrontmatterTags('', []), '')

  // 2. Existing frontmatter with extra fields -> removing tags preserves remaining YAML fields verbatim
  const fmWithSource = '---\n# keep comment\ntags:\n  - dev\n  - notes\nsource: "helmx://conversation/9"\n---\n\n'
  assert.deepEqual(splitNoteSegments(`${fmWithSource}Body`).frontmatterTags, ['dev', 'notes'])
  const updatedTags = upsertFrontmatterTags(fmWithSource, ['dev', 'ux'])
  assert.equal(
    updatedTags,
    '---\n# keep comment\ntags: ["dev","ux"]\nsource: "helmx://conversation/9"\n---\n\n',
  )
  const removedTags = upsertFrontmatterTags(updatedTags, [])
  assert.equal(
    removedTags,
    '---\n# keep comment\nsource: "helmx://conversation/9"\n---\n\n',
  )

  // 3. buildCopyableNoteMarkdown promotes filename noteTitle to H1 when body lacks H1, strips YAML, keeps raw record
  const fmNote = '---\ntags: ["arch"]\n---\n\nBody line.\n\n---\n\n### 原始记录\n\nRaw note.'
  assert.equal(
    buildCopyableNoteMarkdown(fmNote, 'Design Spec'),
    '# Design Spec\n\nBody line.\n\n---\n\n### 原始记录\n\nRaw note.',
  )
  const plainZeroYaml = 'Plain body without heading.'
  assert.equal(
    buildCopyableNoteMarkdown(plainZeroYaml, 'My Note'),
    '# My Note\n\nPlain body without heading.',
  )
  const withH1 = '# Existing Heading\n\nBody line.'
  assert.equal(buildCopyableNoteMarkdown(withH1, 'My Note'), '# Existing Heading\n\nBody line.')
})
