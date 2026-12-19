/**
 * Version-awareness pure-logic tests (version-watch-model.ts + dirty-state bridges):
 * production/dev entry detection, probe matrix, verdict/throttle state machine,
 * focus/visibility protection, WebView-safe reload URL & loop-guard budgets,
 * standby-draft and Composer/form dirty-state aggregation.
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, describe, test } from 'vitest'
import { isElementVisibleInDocument } from '../src/lib/dom-visibility.js'
import { createWebTranslator } from '../src/i18n/catalog.js'
import {
  applyProbeResult,
  buildIndexProbeUrl,
  buildVersionReloadUrl,
  claimFingerprintAutoReload,
  detectDocumentProductionEntry,
  FINGERPRINT_RELOAD_GUARD_KEY,
  initialVersionWatchState,
  isComposerManagedInput,
  isTextInputElement,
  parseIndexHtmlProductionEntry,
  probeAllowed,
  probeLatestIndexEntry,
  readTextInputValue,
  RELOAD_CACHE_BUSTER_PARAM,
  resolveVersionDeferReason,
  shouldReloadNow,
  versionDeferHint,
  versionUpdatePending,
  type IndexEntryProbeDeps,
  type VersionDeferReason,
} from '../src/shell/version-watch-model.js'
import {
  clearComposerDirty,
  clearConversationFormDirty,
  getComposerDirtySummary,
  isComposerDirtySnapshot,
  setComposerDirty,
  setConversationFormDirty,
  subscribeComposerDirty,
  type ComposerDirtySnapshot,
} from '../src/conversation/conversation-stores.js'
import {
  resetStandbyDrafts,
  standbyDirtyDraftKeys,
  standbyDraftKey,
  subscribeStandbyDrafts,
  updateStandbyDraft,
} from '../src/conversation/conversation-stores.js'

const enT = createWebTranslator('en')
const CLEAN_COMPOSER: ComposerDirtySnapshot = { hasDraftText: false, editingEntry: false, hasAttachments: false, busy: false }

const builtIndexHtml = (src: string, css = '/assets/index-CssHash.css'): string =>
  `<!doctype html><html lang="zh-CN"><head><meta charset="UTF-8" /><title>Helmx</title>` +
  `<script>(function () { try { localStorage.getItem('x') } catch (_) {} })()</script>` +
  `<script type="module" crossorigin src="${src}"></script>` +
  `<link rel="stylesheet" crossorigin href="${css}" /></head>` +
  `<body><div id="root"></div></body></html>`

const docOf = (html: string): Document => new DOMParser().parseFromString(html, 'text/html')
const htmlResponse = (html: string, contentType = 'text/html; charset=utf-8'): Response =>
  new Response(html, { status: 200, headers: { 'content-type': contentType } })

function makeProbeStub(respond: () => Response | Promise<Response>) {
  const calls: Array<{ url: string; init: RequestInit }> = []
  const deps: IndexEntryProbeDeps = {
    fetchHtml: async (url, init) => {
      calls.push({ url, init })
      return respond()
    },
  }
  return { calls, deps }
}

function memoryStorage(failures: { getItem?: boolean; setItem?: boolean } = {}): Storage {
  const map = new Map<string, string>()
  return {
    get length() { return map.size },
    clear: () => map.clear(),
    getItem: (k) => { if (failures.getItem) throw new DOMException('read failed', 'SecurityError'); return map.get(k) ?? null },
    key: (i) => Array.from(map.keys())[i] ?? null,
    removeItem: (k) => { map.delete(k) },
    setItem: (k, v) => { if (failures.setItem) throw new DOMException('write failed', 'QuotaExceededError'); map.set(k, v) },
  }
}

describe('version-watch-model', () => {
  const usedComposerKeys: string[] = []
  const reportComposerDirty = (key: string, snapshot: ComposerDirtySnapshot, conversationId?: number): void => {
    if (!usedComposerKeys.includes(key)) usedComposerKeys.push(key)
    setComposerDirty(key, snapshot, conversationId)
  }

  afterEach(() => {
    resetStandbyDrafts()
    for (const key of usedComposerKeys) clearComposerDirty(key)
    usedComposerKeys.length = 0
  })

  test('entry detection: combines module script + CSS + modulepreload, strips query/fragment, rejects dev/blank/ambiguous/external', () => {
    const baseHtml = builtIndexHtml('/assets/index-BE2B9fA8.js')
    assert.equal(detectDocumentProductionEntry(docOf(baseHtml)), '/assets/index-BE2B9fA8.js|/assets/index-CssHash.css')
    assert.notEqual(
      detectDocumentProductionEntry(docOf(baseHtml)),
      detectDocumentProductionEntry(docOf(builtIndexHtml('/assets/index-BE2B9fA8.js', '/assets/index-NewCssHash.css'))),
    )

    const cases: Array<[string, string | null]> = [
      [
        '<!doctype html><html><head><script type="module" crossorigin src="/assets/index-BE2B9fA8.js"></script>' +
          '<link rel="modulepreload" crossorigin href="/assets/vendor-z-1.js">' +
          '<link rel="modulepreload" crossorigin href="/assets/vendor-a-2.js">' +
          '<link rel="stylesheet" crossorigin href="/assets/index-CssHash.css"></head></html>',
        '/assets/index-BE2B9fA8.js|/assets/index-CssHash.css|/assets/vendor-a-2.js|/assets/vendor-z-1.js',
      ],
      [builtIndexHtml('/assets/index-Q.js?v=2&x=1#frag', '/assets/index-CssHash.css?v=9#s'), '/assets/index-Q.js|/assets/index-CssHash.css'],
      ['<html><head><script type="module" src="/assets/index-Q.js?v=1"></script><script type="module" src="/assets/index-Q.js?v=2"></script></head></html>', '/assets/index-Q.js'],
      ['<!doctype html><html><body><script type="module" src="/src/main.tsx"></script></body></html>', null],
      ['<!doctype html><html><body><div id="root"></div></body></html>', null],
      ['<html><head><script type="module" src="/assets/index-one.js"></script><script type="module" src="/assets/other-two.js"></script></head></html>', null],
      [
        '<html><head><script>inline()</script><script type="module" src="https://cdn.example.com/assets/index-x.js"></script>' +
          '<script type="module" src="assets/relative.js"></script><script type="module" src="/assets/index-only.js"></script></head></html>',
        '/assets/index-only.js',
      ],
    ]
    for (const [html, expected] of cases) assert.equal(detectDocumentProductionEntry(docOf(html)), expected)
    assert.equal(parseIndexHtmlProductionEntry(builtIndexHtml('/assets/a.js').replace('</head>', '<script type="module" src="/assets/b.js"></script></head>')), null)
  })

  test('probing: uniquified no-store fetch, auto-increment nonce, and failure matrix returns null without throwing', async () => {
    const stub = makeProbeStub(() => htmlResponse(builtIndexHtml('/assets/index-NEW.js')))
    assert.equal(await probeLatestIndexEntry({ ...stub.deps, nonce: () => 'n-1' }), '/assets/index-NEW.js|/assets/index-CssHash.css')
    assert.equal(stub.calls[0]!.url, '/index.html?helmxv=n-1')
    assert.equal(stub.calls[0]!.init.cache, 'no-store')
    assert.deepEqual(stub.calls[0]!.init.headers, { accept: 'text/html' })
    assert.equal(buildIndexProbeUrl('zzz'), '/index.html?helmxv=zzz')

    const seq = makeProbeStub(() => htmlResponse(builtIndexHtml('/assets/index-A.js')))
    await probeLatestIndexEntry(seq.deps)
    await probeLatestIndexEntry(seq.deps)
    assert.notEqual(seq.calls[0]!.url, seq.calls[1]!.url)

    const failures: Array<() => Response> = [
      () => { throw new TypeError('network down') },
      () => new Response('boom', { status: 500 }),
      () => htmlResponse('plain', 'text/plain; charset=utf-8'),
      () => htmlResponse('{"error":"x"}', 'application/json'),
      () => htmlResponse('<!doctype html><html><body>no scripts</body></html>'),
      () => htmlResponse('<!doctype html><html><body><script type="module" src="/src/main.tsx"></script></body></html>'),
    ]
    for (const respond of failures) assert.equal(await probeLatestIndexEntry(makeProbeStub(respond).deps), null)
  })

  test('version verdict state machine, reload trigger, and throttle window', () => {
    let state = initialVersionWatchState('/assets/index-A.js')
    assert.equal(versionUpdatePending(state), false)
    state = applyProbeResult(state, '/assets/index-A.js')
    assert.equal(versionUpdatePending(state), false)
    state = applyProbeResult(state, '/assets/index-B.js')
    assert.equal(versionUpdatePending(state), true)
    state = applyProbeResult(state, null)
    assert.equal(versionUpdatePending(state), true)
    state = applyProbeResult(state, '/assets/index-A.js')
    assert.equal(versionUpdatePending(state), false)

    assert.equal(shouldReloadNow({ pending: true, dirty: false, reloadTriggered: false }), true)
    assert.equal(shouldReloadNow({ pending: true, dirty: true, reloadTriggered: false }), false)
    assert.equal(shouldReloadNow({ pending: true, dirty: false, reloadTriggered: true }), false)
    assert.equal(shouldReloadNow({ pending: false, dirty: false, reloadTriggered: false }), false)

    const now = 1_000_000
    assert.equal(probeAllowed(now, null, 5_000), true)
    assert.equal(probeAllowed(now, now - 4_999, 5_000), false)
    assert.equal(probeAllowed(now, now - 5_000, 5_000), true)
  })

  test('focus-protection, element visibility, and defer-reason resolution/copy', () => {
    const dom = docOf(
      '<html><body><input id="t"/><input id="s" type="search"/><input id="cb" type="checkbox"/><input id="f" type="file"/>' +
        '<input id="dis" disabled/><input id="ro" readonly/><textarea id="ta"></textarea>' +
        '<textarea id="mta" data-composer-draft-managed="true"></textarea>' +
        '<div id="ce" contenteditable="true" data-composer-draft-managed="true"><p>hi</p><span id="cen">txt</span></div>' +
        '<div id="cef" contenteditable="false">ro</div><div id="cer" contenteditable="true" aria-readonly="true">locked</div>' +
        '<div id="div"></div></body></html>',
    )
    const byId = (id: string) => dom.getElementById(id)
    for (const [el, ok] of [
      [byId('t'), true], [byId('s'), true], [byId('cb'), false], [byId('f'), false],
      [byId('dis'), false], [byId('ro'), false], [byId('ta'), true], [byId('ce'), true],
      [byId('cen'), true], [byId('cef'), false], [byId('cer'), false], [byId('div'), false], [null, false],
    ] as const) assert.equal(isTextInputElement(el), ok)

    assert.equal(isComposerManagedInput(byId('mta')), true)
    assert.equal(isComposerManagedInput(byId('ce')), true)
    assert.equal(isComposerManagedInput(byId('cen')), true)
    assert.equal(isComposerManagedInput(byId('ta')), false)
    assert.equal(readTextInputValue(byId('ce')!), 'hitxt')

    // Element visibility check
    const wrap = document.createElement('div')
    const input = document.createElement('input')
    wrap.appendChild(input)
    assert.equal(isElementVisibleInDocument(input), false)
    document.body.appendChild(wrap)
    assert.equal(isElementVisibleInDocument(input), true)
    wrap.style.display = 'none'
    assert.equal(isElementVisibleInDocument(input), false)
    wrap.style.display = ''
    wrap.hidden = true
    assert.equal(isElementVisibleInDocument(input), false)
    wrap.remove()

    // Defer reason resolution & copy
    const deferCases: Array<[Parameters<typeof resolveVersionDeferReason>[0], VersionDeferReason]> = [
      [{ foregroundDraft: false, backgroundDraft: false, modalOpen: false }, null],
      [{ foregroundDraft: true, backgroundDraft: true, modalOpen: false }, 'draft'],
      [{ foregroundDraft: false, backgroundDraft: true, modalOpen: false }, 'background-draft'],
      [{ foregroundDraft: false, backgroundDraft: true, modalOpen: true }, 'background-draft-and-modal'],
      [{ foregroundDraft: false, backgroundDraft: false, modalOpen: true }, 'modal'],
    ]
    for (const [args, expected] of deferCases) assert.equal(resolveVersionDeferReason(args), expected)

    assert.equal(versionDeferHint(null, enT), '')
    const hintChecks: Array<[Exclude<VersionDeferReason, null>, string[], string[]]> = [
      ['draft', ['Unsubmitted input'], ['window']],
      ['background-draft', ['Another conversation'], []],
      ['modal', ['window is open'], ['input']],
      ['draft-and-modal', ['Unsubmitted input', 'an open window'], []],
      ['background-draft-and-modal', ['Another conversation', 'window is open'], []],
    ]
    for (const [reason, mustHave, mustNot] of hintChecks) {
      const hint = versionDeferHint(reason, enT)
      assert.ok(hint.endsWith('auto refresh deferred'))
      for (const s of mustHave) assert.ok(hint.includes(s))
      for (const s of mustNot) assert.ok(!hint.includes(s))
    }
  })

  test('WebView-safe refresh URL construction and fingerprint cross-page loop guard', () => {
    const loc = { pathname: '/', search: '', hash: '#/a/p1' }
    assert.equal(buildVersionReloadUrl({ pathname: '/', search: '', hash: '' }, null), '/')
    assert.equal(buildVersionReloadUrl({ pathname: '/', search: '', hash: '#/c/7' }, null), '/#/c/7')
    assert.equal(buildVersionReloadUrl({ pathname: '/', search: '?x=1&y=2', hash: '#/a/p1' }, null), '/?x=1&y=2#/a/p1')
    assert.equal(buildVersionReloadUrl(loc, 'aaa'), `/?${RELOAD_CACHE_BUSTER_PARAM}=aaa#/a/p1`)
    assert.equal(buildVersionReloadUrl({ ...loc, search: `?${RELOAD_CACHE_BUSTER_PARAM}=aaa` }, 'bbb'), `/?${RELOAD_CACHE_BUSTER_PARAM}=bbb#/a/p1`)
    assert.equal(buildVersionReloadUrl({ ...loc, search: `?x=1&${RELOAD_CACHE_BUSTER_PARAM}=aaa&y=2` }, null), '/?x=1&y=2#/a/p1')
    const first = buildVersionReloadUrl(loc, 'n1')
    const second = buildVersionReloadUrl({ ...loc, search: first.slice(first.indexOf('?')) }, 'n2')
    assert.equal(second.match(new RegExp(`${RELOAD_CACHE_BUSTER_PARAM}=`, 'g'))?.length, 1)

    const storage = memoryStorage()
    assert.equal(claimFingerprintAutoReload(storage, '/assets/index-B.js'), true)
    assert.equal(storage.getItem(FINGERPRINT_RELOAD_GUARD_KEY), '/assets/index-B.js')
    assert.equal(claimFingerprintAutoReload(storage, '/assets/index-B.js'), false)
    assert.equal(claimFingerprintAutoReload(storage, '/assets/index-C.js'), true)
    assert.equal(claimFingerprintAutoReload(storage, null), true)

    assert.equal(claimFingerprintAutoReload(null, '/assets/index-B.js'), false)
    assert.equal(claimFingerprintAutoReload(memoryStorage({ getItem: true }), '/assets/index-B.js'), false)
    assert.equal(claimFingerprintAutoReload(memoryStorage({ setItem: true }), '/assets/index-D.js'), false)
  })

  test('standby-draft, Composer, and conversation form dirty-state bridges', () => {
    const key = standbyDraftKey({ panel: 'primary', profileId: 'p1' })
    assert.deepEqual(standbyDirtyDraftKeys(), [])
    updateStandbyDraft(key, { text: '  ' })
    assert.deepEqual(standbyDirtyDraftKeys(), [])
    const draftPairs: Array<[Parameters<typeof updateStandbyDraft>[1], Parameters<typeof updateStandbyDraft>[1]]> = [
      [{ text: 'hello' }, { text: '' }],
      [{ sending: true }, { sending: false }],
      [{ localFiles: [{ key: 'f', file: new File(['x'], 'a.txt'), name: 'a.txt', size: 1, mimeType: 'text/plain' }] }, { localFiles: [] }],
      [{ uploaded: [{ artifactId: 'a1', name: 'a', size: 1, mimeType: 'text/plain' }] }, { uploaded: [] }],
    ]
    for (const [dirtyPatch, cleanPatch] of draftPairs) {
      updateStandbyDraft(key, dirtyPatch)
      assert.deepEqual(standbyDirtyDraftKeys(), [key])
      updateStandbyDraft(key, cleanPatch)
      assert.deepEqual(standbyDirtyDraftKeys(), [])
    }

    const splitKey = standbyDraftKey({ panel: 'split', profileId: 'p2' })
    let standbyNotified = 0
    const offStandby = subscribeStandbyDrafts(() => { standbyNotified += 1 })
    updateStandbyDraft(splitKey, { text: 'draft' })
    assert.deepEqual(standbyDirtyDraftKeys(), [splitKey])
    assert.ok(standbyNotified >= 1)
    offStandby()

    // Composer dirty bridge
    assert.equal(getComposerDirtySummary().anyDirty, false)
    assert.equal(isComposerDirtySnapshot(CLEAN_COMPOSER), false)
    for (const field of ['hasDraftText', 'editingEntry', 'hasAttachments', 'busy'] as const) {
      assert.equal(isComposerDirtySnapshot({ ...CLEAN_COMPOSER, [field]: true }), true)
    }

    let composerNotified = 0
    const offComposer = subscribeComposerDirty(() => { composerNotified += 1 })
    reportComposerDirty('composer-primary', { ...CLEAN_COMPOSER, hasDraftText: true })
    reportComposerDirty('composer-split', CLEAN_COMPOSER)
    assert.equal(getComposerDirtySummary().anyDirty, true)
    clearComposerDirty('composer-primary')
    assert.equal(getComposerDirtySummary().anyDirty, false)
    assert.ok(composerNotified >= 2)
    const before = composerNotified
    reportComposerDirty('composer-split', CLEAN_COMPOSER)
    assert.equal(composerNotified, before)
    clearComposerDirty('composer-split')
    offComposer()

    reportComposerDirty('composer-busy', { ...CLEAN_COMPOSER, busy: true }, 42)
    assert.deepEqual(getComposerDirtySummary(), { anyDirty: true, conversationIds: [42], hasUnscopedDirty: false })
    clearComposerDirty('composer-busy')

    setConversationFormDirty('ask-card:test-1', true, 17)
    assert.deepEqual(getComposerDirtySummary(), { anyDirty: true, conversationIds: [17], hasUnscopedDirty: false })
    setConversationFormDirty('ask-card:test-1', false, 17)
    assert.equal(getComposerDirtySummary().anyDirty, false)
    clearConversationFormDirty('ask-card:test-1')
  })
})
