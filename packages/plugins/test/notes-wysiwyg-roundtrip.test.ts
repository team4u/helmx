/**
 * Pure Node tests for `builtin:notes` Stage 2 WYSIWYG editor engine:
 * - Lossless 3-segment note splitter, joiner, and in-place frontmatter title updater
 *   (`note-segments.ts`) with full parity against `frontmatter.ts`;
 * - Real Headless Milkdown CommonMark + GFM parse -> serialize round-trip fidelity
 *   (`markdown-wysiwyg-runtime.ts`) without any browser/DOM: GitHub Alerts, mermaid fences,
 *   GFM tables, task lists, relative `.md` links, headings, inline marks, code blocks,
 *   blockquotes, lists, and horizontal rules;
 * - Lazy loader deduplication & retry recovery (`editor-loader.ts`);
 * - Build/source-mode `npmDependencies` helper (`editor-npm-deps.ts`) zero-dep prebuilt invariant;
 * - Real `@helmx/plugin-build` esbuild compilation of `NoteWysiwygEditor.tsx` verifying
 *   containment, CSS policy, `scopePluginCss`, async Milkdown chunk splitting, and SSR
 *   `renderToString` safety.
 */
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import {
  CLIENT_SHARED_GLOBALS,
  buildPluginClientBundleDir,
} from '@helmx/plugin-build'
import { PLUGIN_CLIENT_CSS_EXPORT, clientNpmRootsOf } from '@helmx/protocol'
import { cleanupDir, makeTempDir } from '@helmx/test-kit/node'
import {
  NOTES_EDITOR_NPM_SPECIFIERS,
  resolveNotesEditorNpmDependencies,
} from '../src/notes/editor-npm-deps.js'
import { parseNoteMarkdown } from '../src/notes/frontmatter.js'
import {
  joinNoteSegments,
  splitNoteSegments,
  updateFrontmatterTitle,
} from '../src/notes/client/note-segments.ts'

const TIMEOUT = { timeout: 60_000 } as const
const here = dirname(fileURLToPath(import.meta.url))
const notesClientRoot = resolve(here, '../src/notes/client')

interface LoadedRuntimeModule {
  postProcessSerializedMarkdown: (markdown: string) => string
  roundTripMarkdownForTest: (markdown: string) => Promise<string>
}

interface NoteWysiwygRuntime {
  createWysiwygEditor: (options: unknown) => Promise<unknown>
}

interface LoadedEditorLoaderModule {
  createNoteWysiwygLoader: (
    importer?: () => Promise<NoteWysiwygRuntime>,
  ) => { load: () => Promise<NoteWysiwygRuntime>; reset: () => void }
}

const runtimeModPromise = import(
  pathToFileURL(join(notesClientRoot, 'markdown-wysiwyg-runtime.ts')).href,
) as Promise<LoadedRuntimeModule>

const loaderModPromise = import(
  pathToFileURL(join(notesClientRoot, 'editor-loader.ts')).href,
) as Promise<LoadedEditorLoaderModule>

test('note-segments: lossless split and join across BOM, CRLF/LF, comments, custom fields, multiple ---, unclosed YAML, and raw record', TIMEOUT, () => {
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
    assert.equal(parts.hasFrontmatterTitle, fixture.expectedTitle !== undefined, `hasFrontmatterTitle mismatch for "${fixture.name}"`)
    assert.equal(parts.frontmatterTitle, fixture.expectedTitle, `title mismatch for "${fixture.name}"`)
    assert.equal(parts.rawRecord !== undefined, fixture.hasRaw === true, `rawRecord mismatch for "${fixture.name}"`)

    // Cross-check parity against backend frontmatter parser.
    const parsed = parseNoteMarkdown(fixture.raw, 'topics/sample.md')
    if (fixture.expectedTitle !== undefined) {
      assert.equal(parsed.title, fixture.expectedTitle)
    }
    if (fixture.hasRaw) {
      assert.equal(parsed.rawRecord, parts.rawRecord)
    }
  }
})

test('note-segments: joinNoteSegments never glues edited body onto --- frontmatter or ### 原始记录 dividers', TIMEOUT, () => {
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

test('note-segments: updateFrontmatterTitle updates top-level title in-place with JSON escaping and preserves all comments/fields/EOL', TIMEOUT, () => {
  const crlfRaw = [
    '---',
    '# top comment',
    'title: Old Title',
    'nested:',
    '  title: keep-nested-title',
    'tags: ["a", "b"]',
    '# bottom comment',
    '---',
    '',
    'Body text',
  ].join('\r\n')

  const parts = splitNoteSegments(crlfRaw)
  const updatedPrefix = updateFrontmatterTitle(parts.frontmatterPrefix, 'New "Quoted": 标题 \\ 1')
  const joined = joinNoteSegments({ ...parts, frontmatterPrefix: updatedPrefix })

  assert.ok(joined.includes('# top comment\r\n'))
  assert.ok(joined.includes(`title: ${JSON.stringify('New "Quoted": 标题 \\ 1')}\r\n`))
  assert.ok(joined.includes('  title: keep-nested-title\r\n'))
  assert.ok(joined.includes('tags: ["a", "b"]\r\n'))
  assert.ok(joined.includes('# bottom comment\r\n'))
  assert.equal(parseNoteMarkdown(joined, 'topics/t.md').title, 'New "Quoted": 标题 \\ 1')

  // Block scalar title replacement collapses cleanly to single quoted line.
  const blockTitle = '---\ntitle: >\n  Line one\n  Line two\ntags: [x]\n---\n\nBody\n'
  const blockParts = splitNoteSegments(blockTitle)
  assert.equal(blockParts.frontmatterTitle, 'Line one Line two')
  const blockUpdated = updateFrontmatterTitle(blockParts.frontmatterPrefix, 'Single Line')
  assert.equal(blockUpdated, '---\ntitle: "Single Line"\ntags: [x]\n---\n\n')
})

test('milkdown runtime: pure Node round-trip preserves GitHub Alerts, mermaid blocks, GFM tables, task lists, relative .md links, and CommonMark', TIMEOUT, async () => {
  const { postProcessSerializedMarkdown, roundTripMarkdownForTest } = await runtimeModPromise
  const markdown = [
    '# Heading 1',
    '',
    '## Heading 2',
    '',
    '### Heading 3',
    '',
    'Paragraph with **bold**, *italic*, ~~strike~~, `inline code`, [relative](./other.md), [parent](../topics/arch.md#sec), and [中文](./笔记.md).',
    '',
    '> [!NOTE]',
    '> Note alert content.',
    '',
    '> [!TIP]',
    '> Tip alert content.',
    '',
    '> [!IMPORTANT]',
    '> Important alert content.',
    '',
    '> [!WARNING]',
    '> Warning alert with **bold** and `code`.',
    '',
    '> [!CAUTION]',
    '> Caution alert content.',
    '',
    '> Regular blockquote line.',
    '',
    '```mermaid',
    'flowchart TD',
    '  A[Start] --> B[Finish]',
    '```',
    '',
    '```ts',
    'export const answer: number = 42',
    '```',
    '',
    '```markdown',
    '> \\[!WARNING]',
    '```',
    '',
    '- Bullet item one',
    '  - Nested bullet',
    '- Bullet item two',
    '',
    '1. First ordered',
    '2. Second ordered',
    '',
    '- [ ] Unchecked task',
    '- [x] Checked task',
    '',
    '| Column A | Column B | Column C |',
    '| :--- | :---: | ---: |',
    '| alpha | beta | 123 |',
    '',
    '---',
  ].join('\n')

  const output = await roundTripMarkdownForTest(markdown)

  // GitHub Alerts MUST NEVER be mangled into `> \[!...]`.
  for (const kind of ['NOTE', 'TIP', 'IMPORTANT', 'WARNING', 'CAUTION']) {
    assert.ok(output.includes(`> [!${kind}]`), `expected > [!${kind}] in output`)
    assert.equal(
      output.includes(`> \\[!${kind}]`) && !output.includes('```markdown\n> \\[!WARNING]\n```'),
      false,
      `unexpected escaped > \\[!${kind}] outside code fence`,
    )
  }
  assert.equal(output.includes('> \\[!NOTE]'), false)
  assert.equal(output.includes('> \\[!TIP]'), false)
  assert.equal(output.includes('> \\[!IMPORTANT]'), false)
  assert.equal(output.includes('> \\[!CAUTION]'), false)

  // Fenced code blocks (mermaid, ts, and escaped alert sample inside markdown fence) stay verbatim.
  assert.ok(output.includes('```mermaid\nflowchart TD\n  A[Start] --> B[Finish]\n```'))
  assert.ok(output.includes('```ts\nexport const answer: number = 42\n```'))
  assert.ok(output.includes('```markdown\n> \\[!WARNING]\n```'))

  // Headings, inline marks, relative .md links, blockquote, lists, tasks, GFM table, and HR.
  assert.ok(output.includes('# Heading 1'))
  assert.ok(output.includes('## Heading 2'))
  assert.ok(output.includes('### Heading 3'))
  assert.ok(output.includes('**bold**'))
  assert.ok(output.includes('*italic*'))
  assert.ok(output.includes('~~strike~~'))
  assert.ok(output.includes('`inline code`'))
  assert.ok(output.includes('[relative](./other.md)'))
  assert.ok(output.includes('[parent](../topics/arch.md#sec)'))
  assert.ok(output.includes('[中文](./笔记.md)'))
  assert.ok(output.includes('> Regular blockquote line.'))
  assert.ok(output.includes('- Bullet item one'))
  assert.ok(output.includes('1. First ordered'))
  assert.ok(output.includes('- [ ] Unchecked task'))
  assert.ok(output.includes('- [x] Checked task'))
  assert.ok(output.includes('| Column A | Column B | Column C |'))
  assert.ok(output.includes('---'))

  // Second pass must be completely idempotent.
  const secondPass = await roundTripMarkdownForTest(output)
  assert.equal(secondPass, output)

  // Empty document stays empty.
  assert.equal(await roundTripMarkdownForTest(''), '')

  // Nested alert post-processing check.
  assert.equal(postProcessSerializedMarkdown('> > \\[!WARNING\\]\n> > inner'), '> > [!WARNING]\n> > inner')
})

test('editor-loader: deduplicates concurrent loads and recovers cleanly after a transient failure', TIMEOUT, async () => {
  const { createNoteWysiwygLoader } = await loaderModPromise
  let calls = 0
  let shouldFail = true
  const fakeRuntime: NoteWysiwygRuntime = {
    createWysiwygEditor: async () => {
      throw new Error('not invoked in loader unit test')
    },
  }

  const loader = createNoteWysiwygLoader(async () => {
    calls += 1
    if (shouldFail) {
      throw new Error('simulated chunk network failure')
    }
    return fakeRuntime
  })

  await assert.rejects(() => loader.load(), /simulated chunk network failure/)
  assert.equal(calls, 1)

  shouldFail = false
  const [a, b] = await Promise.all([loader.load(), loader.load()])
  assert.ok(a === fakeRuntime)
  assert.ok(b === fakeRuntime)
  assert.equal(calls, 2)

  loader.reset()
  const c = await loader.load()
  assert.ok(c === fakeRuntime)
  assert.equal(calls, 3)
})

test('editor-npm-deps: returns empty object in prebuilt mode and full Milkdown root map in source mode', TIMEOUT, () => {
  assert.deepEqual(resolveNotesEditorNpmDependencies('/fake/prebuilt/dist-client'), {})

  const sourceDeps = resolveNotesEditorNpmDependencies(undefined)
  assert.ok(sourceDeps.npmDependencies !== undefined)
  for (const spec of NOTES_EDITOR_NPM_SPECIFIERS) {
    assert.equal(typeof sourceDeps.npmDependencies[spec], 'string', `missing specifier ${spec}`)
    assert.ok(sourceDeps.npmDependencies[spec]!.length > 0)
  }
})

test('plugin-build & SSR: NoteWysiwygEditor.tsx compiles through containment/CSS policy with async Milkdown chunk and renders cleanly via renderToString', TIMEOUT, async () => {
  const tempRoot = await makeTempDir('helmx-notes-editor-build-')
  const outDir = join(tempRoot, 'dist-client')

  const g = globalThis as Record<string, unknown>
  const savedGlobals = new Map<string, unknown>()
  const setSharedGlobal = (key: string, value: unknown): void => {
    savedGlobals.set(key, g[key])
    g[key] = value
  }

  try {
    const sourceDeps = resolveNotesEditorNpmDependencies(undefined)
    const built = await buildPluginClientBundleDir({
      pluginId: 'builtin:notes',
      clientRoot: notesClientRoot,
      outDir,
      modules: ['NoteWysiwygEditor.tsx'],
      npmRoots: clientNpmRootsOf(sourceDeps.npmDependencies),
    })

    const entry = built.manifest.modules['NoteWysiwygEditor.tsx']
    assert.ok(entry !== undefined, 'manifest must contain NoteWysiwygEditor.tsx')
    assert.ok(entry.exports.includes('NoteWysiwygEditor'), 'bundle must export NoteWysiwygEditor')
    assert.ok(entry.exports.includes(PLUGIN_CLIENT_CSS_EXPORT), 'bundle must export scoped CSS')
    assert.ok(
      Array.isArray(entry.chunks) && entry.chunks.length > 0,
      'dynamic import of Milkdown runtime must produce at least one async chunk',
    )

    const entryPath = join(outDir, entry.entryFile)
    const entrySource = await readFile(entryPath, 'utf8')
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

    const noteSample = '---\ntitle: "SSR Test"\n---\n\nHello **world**.\n\n---\n\n### 原始记录\n\nOriginal\n'
    const htmlEn = ReactDOMServer.renderToString(
      React.createElement(mod.NoteWysiwygEditor, {
        originalContent: noteSample,
        draftContent: noteSample,
        saving: false,
        isDirty: false,
        onDraftChange: () => {},
        onSave: () => {},
      }),
    )
    assert.ok(htmlEn.includes('WYSIWYG'))
    assert.ok(htmlEn.includes('Source'))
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
          originalContent: noteSample,
          draftContent: noteSample,
          saving: false,
          isDirty: true,
          onDraftChange: () => {},
          onSave: () => {},
        }),
      ),
    )

    assert.ok(htmlZh.includes('所见即所得'))
    assert.ok(htmlZh.includes('源码'))
    assert.ok(htmlZh.includes('标题级别'))
    assert.ok(htmlZh.includes('插入'))
    assert.ok(htmlZh.includes('SSR Test'))
    assert.equal(htmlZh.includes('notes-wysiwyg-footer'), false)
    assert.equal(htmlZh.includes('<select'), false)
    assert.equal(htmlZh.includes('type="search"'), false)

    // Unclosed frontmatter renders warning callout and starts in Source mode safely in SSR.
    const unclosedSample = '---\ntitle: "Broken\n\nBody text'
    const htmlUnclosed = ReactDOMServer.renderToString(
      React.createElement(
        HelmxPluginClient.PluginClientHostContext.Provider,
        { value: zhHost },
        React.createElement(mod.NoteWysiwygEditor, {
          originalContent: unclosedSample,
          draftContent: unclosedSample,
          saving: false,
          isDirty: false,
          onDraftChange: () => {},
          onSave: () => {},
        }),
      ),
    )
    assert.ok(htmlUnclosed.includes('YAML 元数据未闭合'))
    assert.ok(htmlUnclosed.includes('<textarea'))
  } finally {
    for (const [key, prev] of savedGlobals.entries()) {
      if (prev === undefined) delete g[key]
      else g[key] = prev
    }
    await cleanupDir(tempRoot)
  }
})
