/**
 * Version-awareness pure-logic tests (version-watch-model.ts + the dirty-state
 * bridges): production/dev entry detection, valid-HTML parsing, probe failures
 * never misreport, version-change verdicts, throttle verdicts, WebView-safe
 * refresh-URL construction and loop-guard budgets, standby-draft and Composer
 * dirty-state aggregation (the pure fact sources of the auto-refresh defer
 * conditions).
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { describe, afterEach, test } from 'node:test'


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
} from '../src/conversation/composer-dirty.js'
import {
  resetStandbyDrafts,
  standbyDirtyDraftKeys,
  standbyDraftKey,
  subscribeStandbyDrafts,
  updateStandbyDraft,
} from '../src/conversation/standby-model.js'
const enT = createWebTranslator('en')
describe("version-watch-model", () => {


  afterEach(() => {
    resetStandbyDrafts()
    for (const key of usedComposerKeys) clearComposerDirty(key)
    usedComposerKeys.length = 0
  })

  /** Test isolation: record the Composer report keys registered by this file; afterEach clears them all. */
  const usedComposerKeys: string[] = []
  function reportComposerDirty(key: string, snapshot: ComposerDirtySnapshot, conversationId?: number): void {
    if (!usedComposerKeys.includes(key)) usedComposerKeys.push(key)
    setComposerDirty(key, snapshot, conversationId)
  }

  /** An index.html in the real Vite build shape (a unique module script in head + an inline theme script + a css link). */
  const builtIndexHtml = (src: string): string =>
    `<!doctype html><html lang="zh-CN"><head><meta charset="UTF-8" /><title>Helmx</title>` +
    `<script>(function () { try { localStorage.getItem('x') } catch (_) {} })()</script>` +
    `<script type="module" crossorigin src="${src}"></script>` +
    `<link rel="stylesheet" crossorigin href="/assets/index-CssHash.css" /></head>` +
    `<body><div id="root"></div></body></html>`

  const docOf = (html: string): Document => new DOMParser().parseFromString(html, 'text/html')

  const CLEAN_COMPOSER: ComposerDirtySnapshot = { hasDraftText: false, editingEntry: false, hasAttachments: false, busy: false }

  // ---------------------------------------------------------------------------
  // Entry detection (current document)
  // ---------------------------------------------------------------------------

  test('production entry detection: combines unique /assets/ module script with initial CSS and modulepreload links', { timeout: 60_000 }, () => {
    const doc = docOf(builtIndexHtml('/assets/index-BE2B9fA8.js'))
    assert.equal(detectDocumentProductionEntry(doc), '/assets/index-BE2B9fA8.js|/assets/index-CssHash.css')

    const withPreloads = docOf(
      '<!doctype html><html><head>' +
        '<script type="module" crossorigin src="/assets/index-BE2B9fA8.js"></script>' +
        '<link rel="modulepreload" crossorigin href="/assets/vendor-z-1.js">' +
        '<link rel="modulepreload" crossorigin href="/assets/vendor-a-2.js">' +
        '<link rel="stylesheet" crossorigin href="/assets/index-CssHash.css">' +
        '</head><body></body></html>',
    )
    assert.equal(
      detectDocumentProductionEntry(withPreloads),
      '/assets/index-BE2B9fA8.js|/assets/index-CssHash.css|/assets/vendor-a-2.js|/assets/vendor-z-1.js',
      'stylesheets and modulepreload chunks are deduplicated and sorted canonically',
    )

    // CSS-only and vendor-only upgrades produce distinct signatures even when entry JS is unchanged
    const cssOnlyUpgrade = docOf(
      builtIndexHtml('/assets/index-BE2B9fA8.js').replace('/assets/index-CssHash.css', '/assets/index-NewCssHash.css'),
    )
    assert.notEqual(detectDocumentProductionEntry(doc), detectDocumentProductionEntry(cssOnlyUpgrade))
  })

  test('the entry fingerprint ignores src/href query/fragment params: deploy-pipeline cache-busters never change the fingerprint', { timeout: 60_000 }, () => {
    const doc = docOf(
      builtIndexHtml('/assets/index-Q.js?v=2&x=1#frag').replace(
        '/assets/index-CssHash.css',
        '/assets/index-CssHash.css?v=9#s',
      ),
    )
    assert.equal(
      detectDocumentProductionEntry(doc),
      '/assets/index-Q.js|/assets/index-CssHash.css',
      'the fingerprint takes only the path part for script and link assets',
    )
    // the same path with or without params is the same build: no second candidate (ambiguity sleeps)
    const two = docOf(
      '<html><head>' +
        '<script type="module" src="/assets/index-Q.js?v=1"></script>' +
        '<script type="module" src="/assets/index-Q.js?v=2"></script>' +
        '</head></html>',
    )
    assert.equal(detectDocumentProductionEntry(two), '/assets/index-Q.js', 'same-path scripts differing only in query params dedupe into one candidate')
  })

  test('a Vite dev entry (/src/main.tsx) sleeps: returns null, never guesses', { timeout: 60_000 }, () => {
    const dev = docOf(
      '<!doctype html><html><body><div id="root"></div><script type="module" src="/src/main.tsx"></script></body></html>',
    )
    assert.equal(detectDocumentProductionEntry(dev), null)
  })

  test('no module script (unit-test/SSR shapes) and blank documents return null', { timeout: 60_000 }, () => {
    assert.equal(detectDocumentProductionEntry(docOf('<!doctype html><html><body><div id="root"></div></body></html>')), null)
  })

  test('ambiguous entry candidates are never guessed: two distinct /assets/ module scripts return null', { timeout: 60_000 }, () => {
    const ambiguous = docOf(
      '<html><head>' +
        '<script type="module" src="/assets/index-one.js"></script>' +
        '<script type="module" src="/assets/other-two.js"></script>' +
        '</head></html>',
    )
    assert.equal(detectDocumentProductionEntry(ambiguous), null)
    assert.equal(parseIndexHtmlProductionEntry(builtIndexHtml('/assets/a.js').replace('</head>', '<script type="module" src="/assets/b.js"></script></head>')), null)
  })

  test('non-/assets/ same-origin paths (CDN absolute URLs, relative paths) and inline scripts never count as candidates', { timeout: 60_000 }, () => {
    const doc = docOf(
      '<html><head>' +
        '<script>inline()</script>' +
        '<script type="module" src="https://cdn.example.com/assets/index-x.js"></script>' +
        '<script type="module" src="assets/relative.js"></script>' +
        '<script type="module" src="/assets/index-only.js"></script>' +
        '</head></html>',
    )
    assert.equal(detectDocumentProductionEntry(doc), '/assets/index-only.js')
  })

  // ---------------------------------------------------------------------------
  // Probing (no-store /index.html fetch and boundary validation)
  // ---------------------------------------------------------------------------

  interface ProbeStub {
    calls: Array<{ url: string; init: RequestInit }>
    deps: IndexEntryProbeDeps
    respond: (response: () => Response | Promise<Response>) => void
  }

  function makeProbeStub(initial: () => Response | Promise<Response>): ProbeStub {
    const calls: Array<{ url: string; init: RequestInit }> = []
    let respond = initial
    return {
      calls,
      deps: {
        fetchHtml: async (url, init) => {
          calls.push({ url, init })
          return respond()
        },
      },
      respond: (next) => {
        respond = next
      },
    }
  }

  const htmlResponse = (html: string, contentType = 'text/html; charset=utf-8'): Response =>
    new Response(html, { status: 200, headers: { 'content-type': contentType } })

  test('probe success: fetches /index.html with a uniquified URL, no-store + Accept: text/html + a unique production entry', { timeout: 60_000 }, async () => {
    const stub = makeProbeStub(() => htmlResponse(builtIndexHtml('/assets/index-NEW.js')))
    const entry = await probeLatestIndexEntry({ ...stub.deps, nonce: () => 'n-1' })
    assert.equal(entry, '/assets/index-NEW.js|/assets/index-CssHash.css')
    assert.equal(stub.calls.length, 1)
    assert.equal(stub.calls[0]!.url, '/index.html?helmxv=n-1', 'the URL carries a cache-busting unique param (for cache layers that may ignore no-store)')
    assert.equal(stub.calls[0]!.init.cache, 'no-store')
    assert.deepEqual(stub.calls[0]!.init.headers, { accept: 'text/html' })
    assert.equal(buildIndexProbeUrl('zzz'), '/index.html?helmxv=zzz')
  })

  test('the default probe nonce auto-increments: two probes within the same millisecond still differ', { timeout: 60_000 }, async () => {
    const stub = makeProbeStub(() => htmlResponse(builtIndexHtml('/assets/index-A.js')))
    await probeLatestIndexEntry(stub.deps)
    await probeLatestIndexEntry(stub.deps)
    assert.equal(stub.calls.length, 2)
    assert.notEqual(stub.calls[0]!.url, stub.calls[1]!.url, 'the default nonce includes a sequence number and is necessarily unique')
  })

  test('probe failure matrix: network error / non-2xx / non-HTML / invalid structure / dev shape all return null without throwing', { timeout: 60_000 }, async () => {
    const networkError = makeProbeStub(() => {
      throw new TypeError('network down')
    })
    assert.equal(await probeLatestIndexEntry(networkError.deps), null)

    const http500 = makeProbeStub(() => new Response('boom', { status: 500 }))
    assert.equal(await probeLatestIndexEntry(http500.deps), null)

    const notHtml = makeProbeStub(() => htmlResponse('plain', 'text/plain; charset=utf-8'))
    assert.equal(await probeLatestIndexEntry(notHtml.deps), null)

    const jsonBody = makeProbeStub(() => htmlResponse('{"error":"x"}', 'application/json'))
    assert.equal(await probeLatestIndexEntry(jsonBody.deps), null)

    const noEntry = makeProbeStub(() => htmlResponse('<!doctype html><html><body>no scripts</body></html>'))
    assert.equal(await probeLatestIndexEntry(noEntry.deps), null)

    const devShape = makeProbeStub(() =>
      htmlResponse('<!doctype html><html><body><script type="module" src="/src/main.tsx"></script></body></html>'),
    )
    assert.equal(await probeLatestIndexEntry(devShape.deps), null)
  })

  // ---------------------------------------------------------------------------
  // Version verdict state machine and throttling
  // ---------------------------------------------------------------------------

  test('version verdict: initially not pending; a change pends; a deploy rollback restores; a probe failure keeps the verdict', { timeout: 60_000 }, () => {
    let state = initialVersionWatchState('/assets/index-A.js')
    assert.equal(versionUpdatePending(state), false)

    state = applyProbeResult(state, '/assets/index-A.js')
    assert.equal(versionUpdatePending(state), false)

    state = applyProbeResult(state, '/assets/index-B.js')
    assert.equal(versionUpdatePending(state), true)

    // probe failure: keeps the B verdict — no misjudge, no rollback
    state = applyProbeResult(state, null)
    assert.equal(versionUpdatePending(state), true)

    // deploy rollback (B back to A): the pending-refresh state clears
    state = applyProbeResult(state, '/assets/index-A.js')
    assert.equal(versionUpdatePending(state), false)
  })

  test('refresh trigger verdict: reloads only when pending + clean + not yet triggered; dirty / already triggered / not pending never trigger', { timeout: 60_000 }, () => {
    const base = initialVersionWatchState('/assets/index-A.js')
    const pending = applyProbeResult(base, '/assets/index-B.js')
    assert.equal(versionUpdatePending(pending), true)
    assert.equal(shouldReloadNow({ pending: true, dirty: false, reloadTriggered: false }), true)
    assert.equal(shouldReloadNow({ pending: true, dirty: true, reloadTriggered: false }), false)
    assert.equal(shouldReloadNow({ pending: true, dirty: false, reloadTriggered: true }), false)
    assert.equal(shouldReloadNow({ pending: false, dirty: false, reloadTriggered: false }), false)
    assert.equal(versionUpdatePending(base), false)
  })

  test('throttle verdict: no history passes immediately; inside the window denies; after the window passes', { timeout: 60_000 }, () => {
    const now = 1_000_000
    assert.equal(probeAllowed(now, null, 5_000), true)
    assert.equal(probeAllowed(now, now - 4_999, 5_000), false)
    assert.equal(probeAllowed(now, now - 5_000, 5_000), true)
  })

  test('focus-protection verdict: only enabled editable text inputs/textareas count', { timeout: 60_000 }, () => {
    const input = docOf('<html><body><input id="a" /></body></html>').querySelector('input')
    const search = docOf('<html><body><input type="search" /></body></html>').querySelector('input')
    const checkbox = docOf('<html><body><input type="checkbox" /></body></html>').querySelector('input')
    const file = docOf('<html><body><input type="file" /></body></html>').querySelector('input')
    const disabled = docOf('<html><body><input disabled /></body></html>').querySelector('input')
    const readonly = docOf('<html><body><input readonly /></body></html>').querySelector('input')
    const textarea = docOf('<html><body><textarea></textarea></body></html>').querySelector('textarea')
    const managed = docOf('<html><body><textarea data-composer-draft-managed="true"></textarea></body></html>').querySelector('textarea')
    const ceDoc = docOf('<html><body><div contenteditable="true" data-composer-draft-managed="true"><p>hi</p><span id="nested-child">txt</span></div><div contenteditable="false">ro</div><div contenteditable="true" aria-readonly="true">locked</div></body></html>')
    const ce = ceDoc.querySelector('[contenteditable="true"]')
    const ceNested = ceDoc.querySelector('#nested-child')
    const ceFalse = ceDoc.querySelector('[contenteditable="false"]')
    const ceReadonly = ceDoc.querySelector('[aria-readonly="true"]')
    const div = docOf('<html><body><div></div></body></html>').querySelector('div')
    assert.equal(isTextInputElement(input), true)
    assert.equal(isTextInputElement(search), true)
    assert.equal(isTextInputElement(checkbox), false)
    assert.equal(isTextInputElement(file), false)
    assert.equal(isTextInputElement(disabled), false)
    assert.equal(isTextInputElement(readonly), false)
    assert.equal(isTextInputElement(textarea), true)
    assert.equal(isTextInputElement(ce), true)
    assert.equal(isTextInputElement(ceNested), true)
    assert.equal(isTextInputElement(ceFalse), false)
    assert.equal(isTextInputElement(ceReadonly), false)
    assert.equal(isTextInputElement(div), false)
    assert.equal(isTextInputElement(null), false)
    assert.equal(isComposerManagedInput(managed), true)
    assert.equal(isComposerManagedInput(ce), true)
    assert.equal(isComposerManagedInput(ceNested), true)
    assert.equal(isComposerManagedInput(textarea), false)
    assert.equal(readTextInputValue(ce!), 'hitxt')
  })

  test('element visibility check: disconnected, hidden attr, or display:none ancestor returns false', { timeout: 60_000 }, () => {
    const wrap = document.createElement('div')
    const input = document.createElement('input')
    wrap.appendChild(input)
    assert.equal(isElementVisibleInDocument(input), false, 'disconnected element is not visible')

    document.body.appendChild(wrap)
    assert.equal(isElementVisibleInDocument(input), true)

    wrap.style.display = 'none'
    assert.equal(isElementVisibleInDocument(input), false, 'display:none ancestor hides input')

    wrap.style.display = ''
    wrap.hidden = true
    assert.equal(isElementVisibleInDocument(input), false, 'hidden ancestor hides input')
    wrap.remove()
  })

  test('defer-reason resolution and copy: foreground draft, background draft, modal, and combinations', { timeout: 60_000 }, () => {
    assert.equal(resolveVersionDeferReason({ foregroundDraft: false, backgroundDraft: false, modalOpen: false }), null)
    assert.equal(resolveVersionDeferReason({ foregroundDraft: true, backgroundDraft: true, modalOpen: false }), 'draft')
    assert.equal(resolveVersionDeferReason({ foregroundDraft: false, backgroundDraft: true, modalOpen: false }), 'background-draft')
    assert.equal(resolveVersionDeferReason({ foregroundDraft: false, backgroundDraft: true, modalOpen: true }), 'background-draft-and-modal')
    assert.equal(resolveVersionDeferReason({ foregroundDraft: false, backgroundDraft: false, modalOpen: true }), 'modal')

    assert.ok(versionDeferHint('draft', enT).includes('Unsubmitted input'))
    assert.ok(!versionDeferHint('draft', enT).includes('window'), 'a pure draft never mentions a window')
    assert.ok(versionDeferHint('background-draft', enT).includes('Another conversation'))
    assert.ok(versionDeferHint('modal', enT).includes('window is open'))
    assert.ok(!versionDeferHint('modal', enT).includes('input'), 'a pure modal never mentions input')
    assert.ok(versionDeferHint('draft-and-modal', enT).includes('Unsubmitted input'))
    assert.ok(versionDeferHint('draft-and-modal', enT).includes('an open window'))
    assert.ok(versionDeferHint('background-draft-and-modal', enT).includes('Another conversation'))
    assert.ok(versionDeferHint('background-draft-and-modal', enT).includes('window is open'))
    assert.equal(versionDeferHint(null, enT), '')
    for (const reason of ['draft', 'background-draft', 'modal', 'draft-and-modal', 'background-draft-and-modal'] as const) {
      assert.ok(versionDeferHint(reason, enT).endsWith('auto refresh deferred'))
    }
  })

  /** In-memory Storage stand-in (faults injectable). */
  function memoryStorage(failures: { getItem?: boolean; setItem?: boolean } = {}): Storage {
    const map = new Map<string, string>()
    return {
      get length() {
        return map.size
      },
      clear: () => map.clear(),
      getItem: (key: string) => {
        if (failures.getItem) throw new DOMException('read failed', 'SecurityError')
        return map.get(key) ?? null
      },
      key: (index: number) => Array.from(map.keys())[index] ?? null,
      removeItem: (key: string) => {
        map.delete(key)
      },
      setItem: (key: string, value: string) => {
        if (failures.setItem) throw new DOMException('write failed', 'QuotaExceededError')
        map.set(key, value)
      },
    }
  }

  // ---------------------------------------------------------------------------
  // WebView-safe refresh URL construction
  // ---------------------------------------------------------------------------

  test('refresh URL: nonce=null keeps pathname/query/hash for a clean same-URL navigation, introducing no parameters', { timeout: 60_000 }, () => {
    assert.equal(buildVersionReloadUrl({ pathname: '/', search: '', hash: '' }, null), '/')
    assert.equal(buildVersionReloadUrl({ pathname: '/', search: '', hash: '#/c/7' }, null), '/#/c/7')
    assert.equal(buildVersionReloadUrl({ pathname: '/', search: '?x=1&y=2', hash: '#/a/p1' }, null), '/?x=1&y=2#/a/p1')
  })

  test('refresh URL cache-buster: appends a unique param replacing the old value each time, never accumulating; the hash stays untouched at the end', { timeout: 60_000 }, () => {
    const loc = { pathname: '/', search: '', hash: '#/a/p1' }
    assert.equal(buildVersionReloadUrl(loc, 'aaa'), `/?${RELOAD_CACHE_BUSTER_PARAM}=aaa#/a/p1`)
    // building again on an address already carrying an old buster: replaced, not stacked
    assert.equal(
      buildVersionReloadUrl({ ...loc, search: `?${RELOAD_CACHE_BUSTER_PARAM}=aaa` }, 'bbb'),
      `/?${RELOAD_CACHE_BUSTER_PARAM}=bbb#/a/p1`,
      'the old buster is replaced, not accumulated',
    )
    // nonce=null strips historical busters; all other existing params stay untouched
    assert.equal(
      buildVersionReloadUrl({ ...loc, search: `?x=1&${RELOAD_CACHE_BUSTER_PARAM}=aaa&y=2` }, null),
      '/?x=1&y=2#/a/p1',
    )
    // even after multiple consecutive upgrades, at most one buster param exists
    const first = buildVersionReloadUrl(loc, 'n1')
    const second = buildVersionReloadUrl({ ...loc, search: first.slice(first.indexOf('?')) }, 'n2')
    assert.equal(second.match(new RegExp(`${RELOAD_CACHE_BUSTER_PARAM}=`, 'g'))?.length, 1, 'at most one buster in the address')
  })

  // ---------------------------------------------------------------------------
  // Fingerprint auto-refresh cross-page loop guard
  // ---------------------------------------------------------------------------

  test('fingerprint auto-refresh cross-page loop guard: the same target entry auto-fires once; different entries pass', { timeout: 60_000 }, () => {
    const storage = memoryStorage()
    assert.equal(claimFingerprintAutoReload(storage, '/assets/index-B.js'), true, 'first attempt at B: allowed and recorded')
    assert.equal(storage.getItem(FINGERPRINT_RELOAD_GUARD_KEY), '/assets/index-B.js')
    assert.equal(claimFingerprintAutoReload(storage, '/assets/index-B.js'), false, 'auto-firing again at the same entry: denied (the last one never landed; loop guard)')
    assert.equal(claimFingerprintAutoReload(storage, '/assets/index-C.js'), true, 'a new deploy (different entry): normally allowed')
    assert.equal(claimFingerprintAutoReload(storage, null), true, 'no fingerprint evidence (unreachable defensive branch): passes')
  })

  test('fingerprint loop guard fail-closed: unavailable storage always denies auto refresh (a storage-disabled WebView + stale cache = infinite loop)', { timeout: 60_000 }, () => {
    assert.equal(claimFingerprintAutoReload(null, '/assets/index-B.js'), false, 'no storage denies')
    assert.equal(claimFingerprintAutoReload(memoryStorage({ getItem: true }), '/assets/index-B.js'), false, 'a throwing read denies')
    assert.equal(claimFingerprintAutoReload(memoryStorage({ setItem: true }), '/assets/index-D.js'), false, 'a throwing write denies (never passes without landing the marker)')
  })

  // ---------------------------------------------------------------------------
  // Standby-draft dirtiness (defer condition one of version refresh)
  // ---------------------------------------------------------------------------

  test('standby-draft dirtiness: an empty draft is clean; any of text/localFiles/uploaded/sending makes it dirty', { timeout: 60_000 }, () => {
    const key = standbyDraftKey({ panel: 'primary', profileId: 'p1' })
    assert.deepEqual(standbyDirtyDraftKeys(), [])

    updateStandbyDraft(key, { text: '  ' })
    assert.deepEqual(standbyDirtyDraftKeys(), [], 'a purely blank body is no unsubmitted content')

    updateStandbyDraft(key, { text: 'hello' })
    assert.deepEqual(standbyDirtyDraftKeys(), [key])
    updateStandbyDraft(key, { text: '' })
    assert.deepEqual(standbyDirtyDraftKeys(), [])

    updateStandbyDraft(key, { sending: true })
    assert.deepEqual(standbyDirtyDraftKeys(), [key])
    updateStandbyDraft(key, { sending: false })

    updateStandbyDraft(key, { localFiles: [{ key: 'f', file: new File(['x'], 'a.txt'), name: 'a.txt', size: 1, mimeType: 'text/plain' }] })
    assert.deepEqual(standbyDirtyDraftKeys(), [key])
    updateStandbyDraft(key, { localFiles: [] })

    updateStandbyDraft(key, { uploaded: [{ artifactId: 'a1', name: 'a', size: 1, mimeType: 'text/plain' }] })
    assert.deepEqual(standbyDirtyDraftKeys(), [key])
  })

  test('standby-draft subscription: notified when the aggregate dirty flag flips', { timeout: 60_000 }, () => {
    const key = standbyDraftKey({ panel: 'split', profileId: 'p2' })
    let notified = 0
    const off = subscribeStandbyDrafts(() => {
      notified += 1
    })
    updateStandbyDraft(key, { text: 'draft' })
    assert.deepEqual(standbyDirtyDraftKeys(), [key])
    assert.ok(notified >= 1)
    off()
  })

  // ---------------------------------------------------------------------------
  // Composer dirty-state bridge (defer condition two of version refresh)
  // ---------------------------------------------------------------------------

  test('Composer dirty-state bridge: instance-key isolation, aggregation, unmount clearing and subscription', { timeout: 60_000 }, () => {
    assert.equal(getComposerDirtySummary().anyDirty, false)
    assert.equal(isComposerDirtySnapshot(CLEAN_COMPOSER), false)
    assert.equal(isComposerDirtySnapshot({ ...CLEAN_COMPOSER, hasDraftText: true }), true)
    assert.equal(isComposerDirtySnapshot({ ...CLEAN_COMPOSER, editingEntry: true }), true)
    assert.equal(isComposerDirtySnapshot({ ...CLEAN_COMPOSER, hasAttachments: true }), true)
    assert.equal(isComposerDirtySnapshot({ ...CLEAN_COMPOSER, busy: true }), true)

    let notified = 0
    const off = subscribeComposerDirty(() => {
      notified += 1
    })

    // the same conversation rendered on main and split screens simultaneously: two instance keys never overwrite each other
    reportComposerDirty('composer-primary', { ...CLEAN_COMPOSER, hasDraftText: true })
    reportComposerDirty('composer-split', CLEAN_COMPOSER)
    assert.equal(getComposerDirtySummary().anyDirty, true, 'any dirty instance makes the aggregate dirty')

    clearComposerDirty('composer-primary')
    assert.equal(getComposerDirtySummary().anyDirty, false, 'after the dirty instance unmounts, the aggregate restores')
    assert.ok(notified >= 2, 'aggregate boolean flips trigger the subscription')

    // repeated clean-snapshot reports do not trigger the subscription (aggregate unchanged)
    const before = notified
    reportComposerDirty('composer-split', CLEAN_COMPOSER)
    assert.equal(notified, before)

    clearComposerDirty('composer-split')
    off()
  })

  test('Composer dirty-state bridge: busy (in-flight send/upload) also constitutes an unsubmitted scene', { timeout: 60_000 }, () => {
    reportComposerDirty('composer-busy', { ...CLEAN_COMPOSER, busy: true }, 42)
    assert.deepEqual(getComposerDirtySummary(), {
      anyDirty: true,
      conversationIds: [42],
      hasUnscopedDirty: false,
    })
  })

  test('Conversation form dirty bridge: AskCard / non-composer forms aggregate per conversation and clear cleanly', { timeout: 60_000 }, () => {
    setConversationFormDirty('ask-card:test-1', true, 17)
    assert.deepEqual(getComposerDirtySummary(), {
      anyDirty: true,
      conversationIds: [17],
      hasUnscopedDirty: false,
    })
    setConversationFormDirty('ask-card:test-1', false, 17)
    assert.equal(getComposerDirtySummary().anyDirty, false)
    clearConversationFormDirty('ask-card:test-1')
  })
})
