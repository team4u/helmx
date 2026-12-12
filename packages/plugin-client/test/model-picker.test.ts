/**
 * Shared ModelPickerControl + host model catalog slice integration tests
 * (contract shapes owned by the frozen sdk-contract ABI):
 * - manifest lock: ModelPickerControl and the model pure functions are listed
 *   in the protocol PLUGIN_CLIENT_SHARED_EXPORTS manifest and really exported;
 * - pure helpers: short-name/route-splitting display, thinking-level
 *   convergence (kernel clamp parity), default-chain tier presets, keyboard
 *   index stepping, copy interpolation;
 * - SSR: the control renders the trigger (short name + level suffix) with no
 *   browser side effects and zero emoji, reading the catalog through the
 *   stable PluginClientHostHandlesContext (useHostModels);
 * - churn isolation (#23 P0.2): the control itself reads no churning context
 *   (no locale / notify context reads — copy and notices arrive via props), so
 *   a memoized wrapper re-renders zero times under main-port identity churn
 *   and exactly once per real catalog revision;
 * - honesty gates: undefined slice = capability absent or first load in flight
 *   (explicit unavailable copy, never a fabricated empty-catalog truth);
 *   absent refreshModels hides the refresh entry instead of faking success;
 * - PI apply semantics coverage split: the interactive popover contract (row
 *   body = (model, null) default-chain apply, level chip = (model, level)
 *   single commit, reset row, search filtering, refresh wiring) is exercised
 *   end-to-end by the host consumer suites (web composer-keybindings /
 *   global-defaults-panel / plugin-detail-drawer / agent-standby tests mount
 *   this exact control in the full host bridge); this package keeps the
 *   contract, SSR, pure-helper and isolation invariants because the
 *   popper-dependent portal cannot expand under this package's minimal
 *   happy-dom setup.
 */
import './helpers/register-happy-dom.js'
import * as React from 'react'

import assert from 'node:assert/strict'
import { test } from 'vitest'
import { act } from 'react'
import * as ReactDOMClient from 'react-dom/client'
import { renderToString } from 'react-dom/server'
import {
  PLUGIN_CLIENT_SHARED_EXPORTS,
  formatModelShortName as protocolFormatModelShortName,
  type HostModelsSlice,
} from '@helmx/protocol'
import * as SDK from '../src/index.js'
import { ModelPickerControl, type ModelPickerControlProps } from '../src/ui/ModelPicker.js'
import {
  DEFAULT_MODEL_PICKER_COPY,
  formatModelPickerCopy,
  formatModelRowDisplay,
  formatModelShortName,
  initialModelActiveIndex,
  resolveDefaultChainThinkingLevel,
  resolveEffectiveThinkingLevel,
  stepActiveIndex,
} from '../src/ui/model-picker-model.js'
import {
  PluginClientHostContext,
  type PluginClientHostPort,
} from '../src/host-port.js'
import { useHostModels } from '../src/conversation-hooks.js'

const e = React.createElement

const CATALOG_MODELS = [
  { id: 'anthropic/claude-3-7-sonnet', provider: 'anthropic', modelId: 'claude-3-7-sonnet', available: true, thinkingLevels: ['off', 'low', 'high'] },
  { id: 'openai/gpt-4o-mini', provider: 'openai', modelId: 'gpt-4o-mini', available: true, thinkingLevels: ['off', 'low', 'medium'] },
  { id: 'magpie/auto/glm-5.3', provider: 'magpie', modelId: 'auto/glm-5.3', available: true, thinkingLevels: ['off', 'high'] },
  { id: 'faux/disabled-model', provider: 'faux', modelId: 'disabled-model', available: true, disabled: true, thinkingLevels: ['off'] },
  { id: 'faux/credential-gone', provider: 'faux', modelId: 'credential-gone', available: false, thinkingLevels: ['off'] },
]

interface CatalogHandle {
  slice: HostModelsSlice | undefined
  listeners: Set<() => void>
}

/** Minimal reference-stable host port carrying the model-catalog capability. */
function makePort(handle: CatalogHandle, extra?: Partial<PluginClientHostPort>): PluginClientHostPort {
  return {
    subscribeModels: (listener: () => void) => {
      handle.listeners.add(listener)
      return () => {
        handle.listeners.delete(listener)
      }
    },
    getModels: () => handle.slice,
    ...extra,
  } as unknown as PluginClientHostPort
}

// ---------------------------------------------------------------------------
// 1. Manifest lock + pure helpers
// ---------------------------------------------------------------------------

test('model picker symbols are in the protocol manifest and really exported (bidirectional lock)', () => {
  for (const name of ['useHostModels', 'ModelPickerControl', 'formatModelShortName', 'resolveEffectiveThinkingLevel', 'usePanelShortcut']) {
    assert.ok(
      (PLUGIN_CLIENT_SHARED_EXPORTS as readonly string[]).includes(name),
      `PLUGIN_CLIENT_SHARED_EXPORTS must include ${name}`,
    )
    assert.equal(typeof (SDK as Record<string, unknown>)[name], 'function', `the shared SDK must really export ${name}`)
  }
})

test('formatModelShortName / formatModelRowDisplay: nested route prefixes move to the source line', () => {
  assert.equal(formatModelShortName, protocolFormatModelShortName, 'model-picker must re-export canonical @helmx/protocol formatModelShortName')
  assert.equal(formatModelShortName('anthropic/claude-3-7-sonnet'), 'claude-3-7-sonnet')
  assert.equal(formatModelShortName('magpie/auto/glm-5.3'), 'glm-5.3')
  assert.equal(formatModelShortName('tier/architect'), 'tier/architect')
  assert.equal(formatModelShortName('plain-model'), 'plain-model')
  assert.equal(formatModelShortName(undefined), '')
  assert.equal(formatModelShortName('  '), '')
  assert.deepEqual(formatModelRowDisplay({ provider: 'magpie', modelId: 'auto/glm-5.3' }), {
    name: 'glm-5.3',
    source: 'magpie/auto',
  })
  assert.deepEqual(formatModelRowDisplay({ provider: 'anthropic', modelId: 'claude-3-7-sonnet' }), {
    name: 'claude-3-7-sonnet',
    source: 'anthropic',
  })
})

test('resolveEffectiveThinkingLevel / index stepping / copy interpolation semantics', () => {
  assert.equal(resolveEffectiveThinkingLevel(['off', 'low', 'high'], 'high'), 'high')
  // Kernel parity (pi-ai clampThinkingLevel): an unsupported level clamps to the nearest supported
  // one, searching upward first then downward, so the display never shows a level that does not run.
  assert.equal(resolveEffectiveThinkingLevel(['off', 'low', 'high'], 'max'), 'high')
  assert.equal(resolveEffectiveThinkingLevel(['off', 'high', 'xhigh'], 'max'), 'xhigh')
  assert.equal(resolveEffectiveThinkingLevel(['off', 'low'], 'xhigh'), 'low')
  // An explicit 'off' always passes (the kernel omits the reasoning parameter); an unconfigured
  // level stays empty (the SDK default runs and is never fabricated); a level outside the
  // canonical order and a model without declared levels yield '' too.
  assert.equal(resolveEffectiveThinkingLevel(['low', 'high'], 'off'), 'off')
  assert.equal(resolveEffectiveThinkingLevel(['high', 'xhigh'], ''), '')
  assert.equal(resolveEffectiveThinkingLevel(['off', 'high'], ''), '')
  assert.equal(resolveEffectiveThinkingLevel(['off', 'low'], 'ultra'), '')
  assert.equal(resolveEffectiveThinkingLevel([], 'high'), '')
  assert.equal(initialModelActiveIndex(CATALOG_MODELS, ''), -1)
  assert.equal(initialModelActiveIndex(CATALOG_MODELS, 'gpt'), 0)
  assert.equal(stepActiveIndex(-1, 3, 1), 0)
  assert.equal(stepActiveIndex(0, 3, -1), 2)
  assert.equal(stepActiveIndex(2, 3, 1), 0)
  assert.equal(stepActiveIndex(0, 0, 1), -1)
  assert.equal(formatModelPickerCopy('Use {model} · thinking {level}', { model: 'a/b', level: 'high' }), 'Use a/b · thinking high')
  assert.equal(DEFAULT_MODEL_PICKER_COPY.defaultLabel, 'Default model')
})

const TIER_CATALOG: HostModelsSlice = {
  models: [
    ...CATALOG_MODELS,
    { id: 'faux/sol', provider: 'faux', modelId: 'sol', available: true, thinkingLevels: ['high', 'xhigh'] },
    { id: 'faux/omni', provider: 'faux', modelId: 'omni', available: true, thinkingLevels: ['off', 'high', 'xhigh', 'max'] },
  ],
  modelTiers: [
    // Preset unsupported by the target: the kernel clamps max -> xhigh (never high).
    { id: 'reviewer', model: 'faux/sol', thinkingLevel: 'max', available: true, thinkingLevels: ['high', 'xhigh'] },
    { id: 'scout', model: 'faux/omni', thinkingLevel: 'max', available: true, thinkingLevels: ['off', 'high', 'xhigh', 'max'] },
    // No preset: the per-model default, then the level configured beside the reference, applies.
    { id: 'plain', model: 'faux/sol', available: true, thinkingLevels: ['high', 'xhigh'] },
  ],
  modelThinkingLevels: { 'faux/sol': 'xhigh', 'faux/omni': 'high' },
}

test('resolveDefaultChainThinkingLevel: conversation chain = tier preset > per-model default > configured level, kernel-clamped', () => {
  // Tier with preset: the per-model default and the configured level never mask the preset.
  assert.equal(resolveDefaultChainThinkingLevel(TIER_CATALOG, 'tier/scout', 'high'), 'max')
  // Unsupported preset converges the way the kernel clamps it (upward first, then downward).
  assert.equal(resolveDefaultChainThinkingLevel(TIER_CATALOG, 'tier/reviewer', 'high'), 'xhigh')
  // Tier without preset: the target's per-model default wins over the configured level.
  assert.equal(resolveDefaultChainThinkingLevel(TIER_CATALOG, 'tier/plain', 'high'), 'xhigh')
  // Concrete model: the per-model default wins over the configured level; without one the
  // configured level applies, converged; an empty chain shows nothing (the SDK default runs).
  assert.equal(resolveDefaultChainThinkingLevel(TIER_CATALOG, 'faux/sol', 'high'), 'xhigh')
  assert.equal(resolveDefaultChainThinkingLevel(TIER_CATALOG, 'faux/omni', ''), 'high')
  assert.equal(resolveDefaultChainThinkingLevel({ ...TIER_CATALOG, modelThinkingLevels: {} }, 'faux/sol', 'max'), 'xhigh')
  assert.equal(resolveDefaultChainThinkingLevel({ ...TIER_CATALOG, modelThinkingLevels: {} }, 'faux/sol', ''), '')
  // Unknown references: nothing for no reference; a concrete reference outside the catalog keeps
  // its chain result unconverged.
  assert.equal(resolveDefaultChainThinkingLevel(TIER_CATALOG, '', 'high'), '')
  assert.equal(resolveDefaultChainThinkingLevel(TIER_CATALOG, undefined, 'high'), '')
  assert.equal(resolveDefaultChainThinkingLevel(TIER_CATALOG, 'faux/missing', 'high'), 'high')
  // Catalog unknown: a concrete reference's configured level is a plain (unconverged) fact; a
  // tier's preset is unknown and outranks everything else, so nothing honest can be shown.
  assert.equal(resolveDefaultChainThinkingLevel(undefined, 'faux/sol', 'max'), 'max')
  assert.equal(resolveDefaultChainThinkingLevel(undefined, 'tier/scout', 'high'), '')
  // An unregistered tier (or one whose target is absent from the catalog) has no known preset to show.
  assert.equal(resolveDefaultChainThinkingLevel(TIER_CATALOG, 'tier/missing', 'high'), '')
  assert.equal(
    resolveDefaultChainThinkingLevel({ models: [], modelTiers: [{ id: 'ghost', model: 'faux/gone', thinkingLevel: 'max', available: false }] }, 'tier/ghost', 'high'),
    '',
  )
})

test('resolveDefaultChainThinkingLevel: compaction chain = configured compaction level > tier preset > per-model default', () => {
  // An explicit compaction level wins over both the tier preset and the per-model default.
  assert.equal(resolveDefaultChainThinkingLevel(TIER_CATALOG, 'tier/scout', 'high', 'compaction'), 'high')
  assert.equal(resolveDefaultChainThinkingLevel(TIER_CATALOG, 'faux/sol', 'high', 'compaction'), 'high')
  // Without one: the tier preset, then the target's per-model default; an empty chain shows nothing.
  assert.equal(resolveDefaultChainThinkingLevel(TIER_CATALOG, 'tier/scout', '', 'compaction'), 'max')
  assert.equal(resolveDefaultChainThinkingLevel(TIER_CATALOG, 'tier/plain', '', 'compaction'), 'xhigh')
  assert.equal(resolveDefaultChainThinkingLevel(TIER_CATALOG, 'faux/sol', '', 'compaction'), 'xhigh')
  assert.equal(resolveDefaultChainThinkingLevel({ ...TIER_CATALOG, modelThinkingLevels: {} }, 'faux/sol', '', 'compaction'), '')
})

test('resolveDefaultChainThinkingLevel: tier chain = explicit tier preset > per-model default, kernel-clamped', () => {
  // Explicit tier level (including explicit 'off') wins over per-model default.
  assert.equal(resolveDefaultChainThinkingLevel(TIER_CATALOG, 'faux/sol', 'high', 'tier'), 'high')
  assert.equal(resolveDefaultChainThinkingLevel(TIER_CATALOG, 'faux/omni', 'off', 'tier'), 'off')
  // Empty tier level falls back to per-model default, clamped to target capabilities.
  assert.equal(resolveDefaultChainThinkingLevel(TIER_CATALOG, 'faux/sol', '', 'tier'), 'xhigh')
  assert.equal(
    resolveDefaultChainThinkingLevel(
      { ...TIER_CATALOG, modelThinkingLevels: { 'faux/sol': 'max' } },
      'faux/sol',
      '',
      'tier',
    ),
    'xhigh',
  )
  // Both explicit level and per-model default empty -> returns '' (follows SDK default).
  assert.equal(resolveDefaultChainThinkingLevel({ ...TIER_CATALOG, modelThinkingLevels: {} }, 'faux/sol', '', 'tier'), '')
  // Empty model reference (e.g. starter draft with suggested hint) -> returns '' even if configuredLevel is set.
  assert.equal(resolveDefaultChainThinkingLevel(TIER_CATALOG, '', 'high', 'tier'), '')
  // Catalog unknown -> explicit level passes through unconverged, empty stays ''.
  assert.equal(resolveDefaultChainThinkingLevel(undefined, 'faux/sol', 'high', 'tier'), 'high')
  assert.equal(resolveDefaultChainThinkingLevel(undefined, 'faux/sol', '', 'tier'), '')
})

/** Mount the control over a catalog and return the trigger button text. */
async function renderTriggerText(
  props: Pick<ModelPickerControlProps, 'effectiveModel' | 'activeThinkingLevel'> & Partial<ModelPickerControlProps>,
): Promise<{ text: string; container: HTMLElement; done: () => Promise<void> }> {
  const handle: CatalogHandle = { slice: TIER_CATALOG, listeners: new Set() }
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = ReactDOMClient.createRoot(container)
  await act(async () => {
    root.render(
      e(PluginClientHostContext.Provider, { value: makePort(handle) },
        e(ModelPickerControl, {
          resetLabel: 'Reset',
          resetTitle: 'Reset',
          buttonTitle: 'Current model',
          onApply: () => {},
          onResetDefault: () => {},
          ...props,
        })),
    )
  })
  const trigger = container.querySelector<HTMLButtonElement>('button.composer-model-button')
  if (trigger === null) throw new Error('trigger button missing')
  return {
    text: trigger.textContent ?? '',
    container,
    done: async () => {
      await act(async () => {
        root.unmount()
      })
      container.remove()
    },
  }
}

test('tier-aware trigger: shows the caller-resolved level and falls back to the tier preset when empty, kernel-clamped', async () => {
  // Hosts pass the chain result (here: a draft override outranking the preset).
  const override = await renderTriggerText({ effectiveModel: 'tier/scout', activeThinkingLevel: 'xhigh' })
  try {
    assert.match(override.text, /tier\/scout/)
    assert.match(override.text, /· xhigh/)
  } finally {
    await override.done()
  }
  // Empty level: the tier's own preset shows, converged the way the kernel clamps it
  // (max on a high/xhigh model displays as xhigh, never the lowest level high).
  const scout = await renderTriggerText({ effectiveModel: 'tier/scout', activeThinkingLevel: '' })
  try {
    assert.match(scout.text, /· max/)
  } finally {
    await scout.done()
  }
  const reviewer = await renderTriggerText({ effectiveModel: 'tier/reviewer', activeThinkingLevel: '' })
  try {
    assert.match(reviewer.text, /· xhigh/)
    assert.doesNotMatch(reviewer.text, /· high/)
  } finally {
    await reviewer.done()
  }
  // Concrete models display the given level as before (no chain knowledge in the control).
  const concrete = await renderTriggerText({ effectiveModel: 'faux/sol', activeThinkingLevel: 'high' })
  try {
    assert.match(concrete.text, /· high/)
  } finally {
    await concrete.done()
  }
  const concreteEmpty = await renderTriggerText({ effectiveModel: 'faux/sol', activeThinkingLevel: '' })
  try {
    assert.doesNotMatch(concreteEmpty.text, /·/, 'an empty level on a concrete model shows no level (the chain is the host\'s call)')
  } finally {
    await concreteEmpty.done()
  }
})

test('tier rows badge the kernel-clamped preset level', async () => {
  const slice: HostModelsSlice = {
    ...TIER_CATALOG,
    models: [
      ...TIER_CATALOG.models,
      { id: 'faux/nothink', provider: 'faux', modelId: 'nothink', available: true, thinkingLevels: ['off'] },
    ],
    modelTiers: [
      ...(TIER_CATALOG.modelTiers ?? []),
      { id: 'bare', model: 'faux/fast', available: true, thinkingLevels: ['off', 'low', 'high'] },
      { id: 'staleoff', model: 'faux/nothink', available: true, thinkingLevels: ['off'] },
    ],
    modelThinkingLevels: {
      ...TIER_CATALOG.modelThinkingLevels,
      'faux/nothink': 'high',
    },
  }
  const handle: CatalogHandle = { slice, listeners: new Set() }
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = ReactDOMClient.createRoot(container)
  try {
    await act(async () => {
      root.render(
        e(PluginClientHostContext.Provider, { value: makePort(handle) },
          e(ModelPickerControl, {
            effectiveModel: 'faux/omni',
            activeThinkingLevel: 'high',
            resetLabel: 'Reset',
            resetTitle: 'Reset',
            buttonTitle: 'Current model',
            onApply: () => {},
            onResetDefault: () => {},
          })),
      )
    })
    await act(async () => {
      container.querySelector<HTMLButtonElement>('button.composer-model-button')?.click()
    })
    const rows = Array.from(document.body.querySelectorAll<HTMLElement>('.composer-model-row'))
    const reviewerRow = rows.find((row) => row.textContent?.includes('tier/reviewer'))
    const scoutRow = rows.find((row) => row.textContent?.includes('tier/scout'))
    const plainRow = rows.find((row) => row.textContent?.includes('tier/plain'))
    const bareRow = rows.find((row) => row.textContent?.includes('tier/bare'))
    const staleoffRow = rows.find((row) => row.textContent?.includes('tier/staleoff'))
    assert.ok(reviewerRow !== null && reviewerRow !== undefined, 'reviewer tier row renders')
    assert.equal(reviewerRow.querySelector('.badge-neutral')?.textContent, 'xhigh', 'unsupported preset badges the clamped level')
    assert.equal(scoutRow?.querySelector('.badge-neutral')?.textContent, 'max')
    assert.equal(plainRow?.querySelector('.badge-neutral')?.textContent, 'xhigh', 'tier without preset badges per-model default')
    assert.ok(bareRow !== undefined && bareRow.querySelector('.badge-neutral') === null, 'tier without preset or per-model default omits badge')
    assert.ok(staleoffRow !== undefined && staleoffRow.querySelector('.badge-neutral') === null, 'tier targeting non-thinking model omits badge even with stale per-model entry')
  } finally {
    await act(async () => {
      root.unmount()
    })
    container.remove()
  }
})

test('effectiveTierRef highlights the tier row while the trigger shows the resolved concrete model', async () => {
  const slice: HostModelsSlice = {
    ...TIER_CATALOG,
    modelTiers: [
      ...(TIER_CATALOG.modelTiers ?? []),
      { id: 'claude-auto', model: 'anthropic/claude-3-7-sonnet', thinkingLevel: 'high', available: true, thinkingLevels: ['off', 'low', 'high'] },
    ],
  }
  const handle: CatalogHandle = { slice, listeners: new Set() }
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = ReactDOMClient.createRoot(container)
  try {
    await act(async () => {
      root.render(
        e(PluginClientHostContext.Provider, { value: makePort(handle) },
          e(ModelPickerControl, {
            effectiveModel: 'anthropic/claude-3-7-sonnet',
            effectiveTierRef: 'tier/claude-auto',
            activeThinkingLevel: 'high',
            resetLabel: 'Reset',
            resetTitle: 'Reset',
            buttonTitle: 'Current model',
            onApply: () => {},
            onResetDefault: () => {},
          })),
      )
    })
    const trigger = container.querySelector<HTMLButtonElement>('button.composer-model-button')
    assert.ok(trigger !== null, 'trigger button renders')
    assert.match(trigger.textContent ?? '', /claude-3-7-sonnet/, 'trigger label shows the resolved concrete model')
    assert.doesNotMatch(trigger.textContent ?? '', /tier\/claude-auto/, 'trigger label never shows the tier ref')

    await act(async () => {
      trigger.click()
    })
    const rows = Array.from(document.body.querySelectorAll<HTMLElement>('.composer-model-row'))
    const tierRow = rows.find((row) => row.textContent?.includes('tier/claude-auto'))
    // The tier row's subtitle carries the target model too, so the concrete row is the one without a tier name.
    const modelRow = rows.find((row) => row.textContent?.includes('claude-3-7-sonnet') && !row.textContent?.includes('tier/'))
    assert.ok(tierRow !== undefined, 'tier row renders')
    assert.ok(modelRow !== undefined, 'concrete model row renders')
    assert.equal(tierRow.getAttribute('data-current'), 'true', 'tier row is marked current')
    assert.equal(tierRow.querySelector('button.composer-model-row-main')?.getAttribute('aria-current'), 'true')
    assert.equal(modelRow.getAttribute('data-current'), null, 'resolved concrete model row is not marked current')
    assert.equal(modelRow.querySelector('button.composer-model-row-main')?.getAttribute('aria-current'), null)
  } finally {
    await act(async () => {
      root.unmount()
    })
    container.remove()
  }
})

// ---------------------------------------------------------------------------
// 2. SSR + handle-driven rendering
// ---------------------------------------------------------------------------

test('SSR: trigger renders the effective model short name; the catalog slice stays undefined server-side (honest)', () => {
  const handle: CatalogHandle = { slice: { models: CATALOG_MODELS }, listeners: new Set() }
  const html = renderToString(
    e(PluginClientHostContext.Provider, { value: makePort(handle) },
      e(ModelPickerControl, {
        effectiveModel: 'anthropic/claude-3-7-sonnet',
        activeThinkingLevel: 'high',
        resetLabel: 'Reset',
        resetTitle: 'Reset',
        buttonTitle: 'Current model',
        onApply: () => {},
        onResetDefault: () => {},
      })),
  )
  // The frozen contract pins the server snapshot to undefined, so the trigger
  // renders the prop-driven short name while catalog-derived facts (level
  // suffix, capability lookups) honestly stay absent until hydration.
  assert.match(html, /claude-3-7-sonnet/)
  assert.match(html, /composer-model-button/)
  assert.doesNotMatch(html, /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u, 'zero emoji in the shared control')
})

test('churn isolation: stable host port re-renders useHostModels only on real catalog revisions', async () => {
  const handle: CatalogHandle = { slice: undefined, listeners: new Set() }
  const port = makePort(handle)

  let probeRenders = 0
  function ProbeInner(): React.ReactNode {
    probeRenders += 1
    const catalog = useHostModels()
    return e('span', { 'data-testid': 'probe' }, catalog === undefined ? 'unknown' : `ready:${catalog.models.length}`)
  }
  const Probe = React.memo(ProbeInner)

  const ControlProbe = React.memo(function ControlProbe(): React.ReactNode {
    return e(ModelPickerControl, {
      effectiveModel: 'anthropic/claude-3-7-sonnet',
      activeThinkingLevel: 'high',
      resetLabel: 'Reset',
      resetTitle: 'Reset',
      buttonTitle: 'Current model',
      onApply: () => {},
      onResetDefault: () => {},
    })
  })

  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = ReactDOMClient.createRoot(container)

  const renderFrame = async (): Promise<void> => {
    await act(async () => {
      root.render(
        e(PluginClientHostContext.Provider, { value: port },
          e(React.Fragment, null, e(Probe), e(ControlProbe))),
      )
    })
  }
  await renderFrame()
  assert.match(container.textContent ?? '', /unknown/)
  const probeBaseline = probeRenders

  for (let i = 0; i < 5; i++) await renderFrame()
  assert.equal(probeRenders, probeBaseline, 're-rendering the provider with a stable port must not re-render useHostModels consumers')
  assert.doesNotMatch(container.innerHTML, /· high/, 'the control output stays unchanged before catalog loads')

  await act(async () => {
    handle.slice = { models: CATALOG_MODELS }
    for (const listener of handle.listeners) listener()
  })
  assert.ok(probeRenders > probeBaseline, 'a real catalog revision re-renders useHostModels consumers')
  assert.match(container.textContent ?? '', /ready:5/)
  assert.match(container.innerHTML, /· high/, 'the control renders the effective level once the slice arrives')

  const afterRevision = probeRenders
  await act(async () => {
    for (const listener of handle.listeners) listener()
  })
  assert.equal(probeRenders, afterRevision, 'a same-reference notification must not re-render consumers')

  await act(async () => {
    root.unmount()
  })
  container.remove()
})

test('undefined slice (capability absent / first load in flight) renders the explicit unavailable state', () => {
  const handle: CatalogHandle = { slice: undefined, listeners: new Set() }
  const html = renderToString(
    e(PluginClientHostContext.Provider, { value: makePort(handle) },
      e(ModelPickerControl, {
        effectiveModel: undefined,
        activeThinkingLevel: 'off',
        resetLabel: 'Reset',
        resetTitle: 'Reset',
        buttonTitle: 'Current model',
        onApply: () => {},
        onResetDefault: () => {},
      })),
  )
  assert.ok(html.length > 0, 'the control renders with an undefined slice (no crash)')
  assert.match(DEFAULT_MODEL_PICKER_COPY.catalogUnavailable, /unavailable/i, 'SDK default copy carries an explicit unavailable state')
})

test('copy is prop-driven: overrides replace English defaults verbatim (zero locale context reads)', () => {
  const handle: CatalogHandle = { slice: { models: CATALOG_MODELS }, listeners: new Set() }
  const html = renderToString(
    e(PluginClientHostContext.Provider, { value: makePort(handle) },
      e(ModelPickerControl, {
        effectiveModel: undefined,
        activeThinkingLevel: 'off',
        resetLabel: '重置',
        resetTitle: '重置',
        buttonTitle: '标题',
        copy: { defaultLabel: '跟随默认模型', searchAria: '搜索模型' },
        onApply: () => {},
        onResetDefault: () => {},
      })),
  )
  assert.match(html, /跟随默认模型/)
})

test('empty loaded catalog (models: []) displays emptyCatalog copy and optional Models Center CTA instead of noMatches', async () => {
  const handle: CatalogHandle = { slice: { models: [] }, listeners: new Set() }
  let openedModels = 0
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = ReactDOMClient.createRoot(container)
  try {
    await act(async () => {
      root.render(
        e(PluginClientHostContext.Provider, { value: makePort(handle) },
          e(ModelPickerControl, {
            effectiveModel: undefined,
            activeThinkingLevel: 'off',
            resetLabel: 'Reset',
            resetTitle: 'Reset',
            buttonTitle: 'Current model',
            onApply: () => {},
            onResetDefault: () => {},
            onOpenModelsCenter: () => {
              openedModels += 1
            },
          })),
      )
    })
    const trigger = container.querySelector<HTMLButtonElement>('button.composer-model-button')
    assert.ok(trigger !== null)
    await act(async () => {
      trigger.click()
    })
    const popover = document.body.querySelector<HTMLElement>('.composer-model-popover')
    assert.ok(popover !== null, 'model picker popover opens')
    assert.equal(popover.getAttribute('data-mode'), 'default')
    assert.ok(popover.querySelector('.composer-model-header .composer-model-search-bar') !== null, 'header wraps search bar')
    assert.ok(popover.querySelector('.composer-model-footer .composer-model-reset') !== null, 'reset button renders in footer')
    assert.ok(popover.querySelector('.composer-model-footer .popover-kbd-hint') === null, 'empty catalog omits navHint')
    assert.match(popover.textContent ?? '', /No models available/, 'empty catalog shows emptyCatalog copy')
    assert.doesNotMatch(popover.textContent ?? '', /No matching models/, 'empty catalog must not misreport noMatches')
    const cta = popover.querySelector<HTMLButtonElement>('.composer-model-empty button')
    assert.ok(cta !== null, 'optional onOpenModelsCenter renders setup CTA button')
    assert.match(cta.textContent ?? '', /Configure models/)
    await act(async () => {
      cta.click()
    })
    assert.equal(openedModels, 1, 'clicking setup CTA invokes onOpenModelsCenter')
  } finally {
    await act(async () => {
      root.unmount()
    })
    container.remove()
  }
})

test('populated catalog renders single-row header, current-row data attribute, and footer navHint without header kbd-hint', async () => {
  const handle: CatalogHandle = { slice: { models: CATALOG_MODELS }, listeners: new Set() }
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = ReactDOMClient.createRoot(container)
  try {
    await act(async () => {
      root.render(
        e(
          PluginClientHostContext.Provider,
          { value: makePort(handle, { refreshModels: async () => ({ errors: {} }) }) },
          e(ModelPickerControl, {
            effectiveModel: 'openai/gpt-4o-mini',
            activeThinkingLevel: 'medium',
            resetLabel: 'Reset',
            resetTitle: 'Reset',
            buttonTitle: 'Current model',
            onApply: () => {},
            onResetDefault: () => {},
          }),
        ),
      )
    })
    const trigger = container.querySelector<HTMLButtonElement>('button.composer-model-button')
    assert.ok(trigger !== null)
    await act(async () => {
      trigger.click()
    })
    const popover = document.body.querySelector<HTMLElement>('.composer-model-popover')
    assert.ok(popover !== null)
    assert.ok(popover.querySelector('.composer-model-header .composer-model-search-bar') !== null)
    assert.ok(popover.querySelector('.composer-model-header .composer-model-header-actions .composer-model-refresh-btn') !== null)
    assert.ok(popover.querySelector('.composer-model-scroll .popover-header .popover-kbd-hint') === null)
    assert.ok(popover.querySelector('.composer-model-footer .composer-model-reset') !== null)
    assert.ok(popover.querySelector('.composer-model-footer .popover-kbd-hint') !== null)
    const currentRow = popover.querySelector<HTMLElement>('.composer-model-row[data-current="true"]')
    assert.ok(currentRow !== null)
    assert.match(currentRow.textContent ?? '', /gpt-4o-mini/)
    assert.equal(currentRow.classList.contains('popover-item-active'), false)
  } finally {
    await act(async () => {
      root.unmount()
    })
    container.remove()
  }
})

test('refreshCatalog aborts state updates and notices cleanly when unmounted mid-flight', async () => {
  const handle: CatalogHandle = { slice: { models: CATALOG_MODELS }, listeners: new Set() }
  let resolveRefresh: ((value: { errors: Record<string, string> }) => void) | undefined
  const notices: Array<{ message: string; tone: string }> = []
  let refreshedCallbacks = 0

  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = ReactDOMClient.createRoot(container)
  try {
    await act(async () => {
      root.render(
        e(
          PluginClientHostContext.Provider,
          {
            value: makePort(handle, {
              refreshModels: () =>
                new Promise((resolve) => {
                  resolveRefresh = resolve
                }),
            }),
          },
          e(ModelPickerControl, {
            effectiveModel: 'openai/gpt-4o-mini',
            activeThinkingLevel: 'medium',
            resetLabel: 'Reset',
            resetTitle: 'Reset',
            buttonTitle: 'Current model',
            onApply: () => {},
            onResetDefault: () => {},
            onCatalogRefreshed: () => {
              refreshedCallbacks += 1
            },
            onNotice: (message, tone) => {
              notices.push({ message, tone })
            },
          }),
        ),
      )
    })
    const trigger = container.querySelector<HTMLButtonElement>('button.composer-model-button')
    assert.ok(trigger !== null)
    await act(async () => {
      trigger.click()
    })
    const refreshBtn = document.body.querySelector<HTMLButtonElement>('.composer-model-refresh-btn')
    assert.ok(refreshBtn !== null)
    await act(async () => {
      refreshBtn.click()
    })
    assert.ok(resolveRefresh !== undefined, 'refreshModels invoked')

    // Unmount before refresh resolves.
    await act(async () => {
      root.unmount()
    })
    await act(async () => {
      resolveRefresh?.({ errors: {} })
      await Promise.resolve()
    })

    assert.equal(refreshedCallbacks, 0, 'unmounted component skips onCatalogRefreshed')
    assert.equal(notices.length, 0, 'unmounted component emits zero notices after unmount')
  } finally {
    container.remove()
  }
})

test('ModelPickerControl nextTurnMode: toggles one-turn tab, stages badge + quick clear, disables on busy, and supports initialMode', async () => {
  const slice: HostModelsSlice = {
    models: CATALOG_MODELS,
    modelTiers: [
      { id: 'coder', model: 'anthropic/claude-3-7-sonnet', thinkingLevel: 'high', available: true },
    ],
  }
  const handle: CatalogHandle = { slice, listeners: new Set() }

  const applied: Array<{ model: string; thinkingLevel: string | null }> = []
  const nextTurnChanges: Array<{ model?: string; thinkingLevel?: string } | null> = []
  const initialChanges: Array<string | null> = []

  const renderPicker = async (props: Partial<ModelPickerControlProps>) => {
    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = ReactDOMClient.createRoot(container)
    await act(async () => {
      root.render(
        e(
          PluginClientHostContext.Provider,
          { value: makePort(handle) },
          e(ModelPickerControl, {
            effectiveModel: 'openai/gpt-4o-mini',
            activeThinkingLevel: 'medium',
            resetLabel: 'Reset',
            resetTitle: 'Reset',
            buttonTitle: 'Model',
            onApply: (model, thinkingLevel) => {
              applied.push({ model, thinkingLevel })
            },
            onResetDefault: () => {},
            ...props,
          }),
        ),
      )
    })
    return {
      container,
      cleanup: async () => {
        await act(async () => {
          root.unmount()
        })
        container.remove()
      },
    }
  }

  // 1. Default persistent selection vs Next turn only mode
  const run1 = await renderPicker({
    nextTurnMode: {
      onChange: (override) => {
        nextTurnChanges.push(override)
      },
    },
  })
  try {
    const trigger = run1.container.querySelector<HTMLButtonElement>('button.composer-model-button')
    assert.ok(trigger !== null)
    await act(async () => {
      trigger.click()
    })
    const popover = document.body.querySelector<HTMLElement>('.composer-model-popover')
    assert.ok(popover !== null)
    assert.match(popover.textContent ?? '', /tier\/coder/)
    const tabs = Array.from(popover.querySelectorAll<HTMLButtonElement>('.composer-model-mode-bar [role="tab"]'))
    assert.deepEqual(
      tabs.map((btn) => (btn.textContent ?? '').trim()),
      ['Session', 'Temp'],
    )
    const nextTurnTab = tabs.find((btn) => (btn.textContent ?? '').trim() === 'Temp')
    assert.ok(nextTurnTab !== undefined)
    await act(async () => {
      nextTurnTab.click()
    })
    assert.equal(popover.getAttribute('data-mode'), 'next-turn')
    assert.match(popover.querySelector('.composer-model-mode-hint')?.textContent ?? '', /Applies to the next message only/)
    assert.ok(popover.querySelector('.composer-model-mode-hint svg') === null)
    const tierRow = Array.from(popover.querySelectorAll<HTMLButtonElement>('.composer-model-row-main')).find((btn) =>
      (btn.textContent ?? '').includes('tier/coder'),
    )
    assert.ok(tierRow !== undefined)
    await act(async () => {
      tierRow.click()
    })
    assert.deepEqual([...nextTurnChanges], [{ model: 'tier/coder' }])
    assert.equal(applied.length, 0)
  } finally {
    await run1.cleanup()
  }

  // 2. Staged override displays staged model + accent badge + sibling quick-clear button
  const run2 = await renderPicker({
    nextTurnMode: {
      model: 'anthropic/claude-3-7-sonnet',
      thinkingLevel: 'high',
      onChange: (override) => {
        nextTurnChanges.push(override)
      },
    },
  })
  try {
    const rootEl = run2.container.querySelector<HTMLElement>('.composer-picker-root')
    assert.equal(rootEl?.getAttribute('data-next-turn'), 'true')
    const trigger = run2.container.querySelector<HTMLButtonElement>('button.composer-model-button')
    assert.ok(trigger !== null)
    assert.match(trigger.textContent ?? '', /claude-3-7-sonnet/)
    assert.match(trigger.textContent ?? '', /high/)
    assert.match(trigger.textContent ?? '', /Temp/)
    const stagedBadge = trigger.querySelector<HTMLElement>('.composer-model-temp-badge')
    assert.ok(stagedBadge !== null)
    assert.equal(stagedBadge.textContent?.trim(), 'Temp')
    assert.equal(stagedBadge.classList.contains('badge-neutral'), true)
    assert.equal(stagedBadge.classList.contains('badge-accent'), false)
    const clearBtn = run2.container.querySelector<HTMLButtonElement>('button.composer-model-next-turn-clear')
    assert.ok(clearBtn !== null)
    await act(async () => {
      clearBtn.click()
    })
    assert.deepEqual(nextTurnChanges.at(-1), null)
  } finally {
    await run2.cleanup()
  }

  // 3. Busy state disables Next turn only tab and initialMode invokes fallback/onChange
  const run3 = await renderPicker({
    effectiveModel: undefined,
    initialMode: {
      enabled: true,
      defaultModel: 'openai/gpt-4o-mini',
      onChange: (model) => {
        initialChanges.push(model)
      },
    },
    nextTurnMode: {
      busy: true,
      onChange: (override) => {
        nextTurnChanges.push(override)
      },
    },
  })
  try {
    const trigger = run3.container.querySelector<HTMLButtonElement>('button.composer-model-button')
    assert.ok(trigger !== null)
    assert.match(trigger.textContent ?? '', /gpt-4o-mini/)
    await act(async () => {
      trigger.click()
    })
    const popover = document.body.querySelector<HTMLElement>('.composer-model-popover')
    assert.ok(popover !== null)
    const tabs = Array.from(popover.querySelectorAll<HTMLButtonElement>('.composer-model-mode-bar [role="tab"]'))
    const nextTurnTab = tabs.find((btn) => (btn.textContent ?? '').trim() === 'Temp')
    assert.ok(nextTurnTab !== undefined)
    assert.equal(nextTurnTab.disabled, true)
    const modelRow = Array.from(popover.querySelectorAll<HTMLButtonElement>('.composer-model-row-main')).find((btn) => {
      const text = btn.textContent ?? ''
      return !text.includes('tier/') && text.includes('claude-3-7-sonnet')
    })
    assert.ok(modelRow !== undefined)
    await act(async () => {
      modelRow.click()
    })
    assert.deepEqual([...initialChanges], ['anthropic/claude-3-7-sonnet'])
  } finally {
    await run3.cleanup()
  }

  // 4. runtimeOverride renders unified inline Temp badge inside composer trigger without staged fill or clear button
  const run4 = await renderPicker({
    runtimeOverride: true,
    effectiveModel: 'anthropic/claude-3-7-sonnet',
    activeThinkingLevel: 'high',
  })
  try {
    const rootEl = run4.container.querySelector<HTMLElement>('.composer-picker-root')
    assert.ok(rootEl !== null)
    assert.equal(rootEl.getAttribute('data-runtime-override'), 'true')
    assert.equal(rootEl.getAttribute('data-next-turn'), null)
    assert.equal(rootEl.classList.contains('composer-model-has-next-turn'), false)
    const trigger = run4.container.querySelector<HTMLButtonElement>('button.composer-model-button')
    assert.ok(trigger !== null)
    const stagedBadge = trigger.querySelector<HTMLElement>('.composer-model-temp-badge')
    assert.ok(stagedBadge !== null)
    assert.equal(stagedBadge.textContent?.trim(), 'Temp')
    assert.equal(stagedBadge.classList.contains('badge-neutral'), true)
    assert.equal(stagedBadge.classList.contains('badge-accent'), false)
    assert.ok(run4.container.querySelector('button.composer-model-next-turn-clear') === null)
  } finally {
    await run4.cleanup()
  }

  // 5. variant="field" ignores runtimeOverride badge and attribute
  const run5 = await renderPicker({
    variant: 'field',
    runtimeOverride: true,
    effectiveModel: 'anthropic/claude-3-7-sonnet',
    activeThinkingLevel: 'high',
  })
  try {
    const rootEl = run5.container.querySelector<HTMLElement>('.composer-picker-root')
    assert.ok(rootEl !== null)
    assert.equal(rootEl.getAttribute('data-runtime-override'), null)
    assert.ok(run5.container.querySelector('.composer-model-temp-badge') === null)
  } finally {
    await run5.cleanup()
  }
})

test('ModelPickerControl SSR: variant="field" renders standard 32px/28px bordered form trigger wired to FieldContext', async () => {
  const { Field } = await import('@helmx/ui')
  const handle: CatalogHandle = {
    slice: { models: CATALOG_MODELS },
    listeners: new Set(),
  }

  const fieldHtml = renderToString(
    e(
      PluginClientHostContext.Provider,
      { value: makePort(handle) },
      e(
        Field,
        { label: 'Planner model', error: 'Model is required' },
        e(ModelPickerControl, {
          variant: 'field',
          size: 'sm',
          effectiveModel: undefined,
          activeThinkingLevel: '',
          placeholderLabel: 'Pick a model',
          onApply: () => {},
        }),
      ),
    ),
  )
  assert.match(fieldHtml, /composer-picker-root helmx-model-picker-field helmx-model-picker-sm/)
  assert.match(fieldHtml, /class="helmx-model-picker-trigger composer-model-button"/)
  assert.doesNotMatch(fieldHtml, /btn-ghost/, 'field variant must not wear ghost button classes')
  assert.match(fieldHtml, /helmx-model-picker-placeholder">Pick a model<\/span>/)
  assert.match(fieldHtml, /helmx-model-picker-chevron/)
  assert.match(fieldHtml, /role="combobox"/, 'field variant exposes combobox role matching Select')
  assert.match(fieldHtml, /aria-invalid="true"/, 'field variant emits aria-invalid="true" when enclosing Field has an error')
  assert.match(fieldHtml, /data-invalid="true"/, 'field variant mirrors data-invalid="true"')
  assert.match(fieldHtml, /aria-describedby="[^"]*-error"/, 'field variant inherits aria-describedby from enclosing Field')

  // Default variant="composer" preserves compact ghost button classes unchanged
  const composerHtml = renderToString(
    e(
      PluginClientHostContext.Provider,
      { value: makePort(handle) },
      e(ModelPickerControl, {
        effectiveModel: 'openai/gpt-4o-mini',
        activeThinkingLevel: 'medium',
        onApply: () => {},
      }),
    ),
  )
  assert.match(composerHtml, /class="btn btn-ghost btn-sm composer-model-button"/)
  assert.doesNotMatch(composerHtml, /helmx-model-picker-field/)
})

test('ModelPickerControl keyboard & ARIA: combobox/listbox roles, Home/End, ArrowLeft/Right thinking level cycling, modifier/IME guards, and Esc clear-then-close', async () => {
  const handle: CatalogHandle = { slice: { models: CATALOG_MODELS }, listeners: new Set() }
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = ReactDOMClient.createRoot(container)
  const applied: Array<{ model: string; level: string | null }> = []

  const setSearchVal = (input: HTMLInputElement, value: string): void => {
    const proto = Object.getPrototypeOf(input)
    Object.getOwnPropertyDescriptor(proto, 'value')?.set?.call(input, value)
    const reactPropsKey = Object.keys(input).find((k) => k.startsWith('__reactProps$'))
    assert.ok(reactPropsKey !== undefined)
    const props = (input as unknown as Record<string, Record<string, unknown>>)[reactPropsKey]!
    ;(props['onChange'] as (ev: { target: Element; currentTarget: Element }) => void)({
      target: input,
      currentTarget: input,
    })
  }

  try {
    await act(async () => {
      root.render(
        e(
          PluginClientHostContext.Provider,
          { value: makePort(handle) },
          e(ModelPickerControl, {
            effectiveModel: 'openai/gpt-4o-mini',
            activeThinkingLevel: 'medium',
            resetLabel: 'Reset',
            resetTitle: 'Reset',
            buttonTitle: 'Current model',
            onApply: (model, level) => {
              applied.push({ model, level })
            },
            onResetDefault: () => {},
          }),
        ),
      )
    })

    const trigger = container.querySelector<HTMLButtonElement>('button.composer-model-button')!
    await act(async () => {
      trigger.click()
    })

    const popover = document.body.querySelector<HTMLElement>('.composer-model-popover')!
    const searchInput = popover.querySelector<HTMLInputElement>('.composer-model-search-input input')!
    const listbox = popover.querySelector<HTMLElement>('[role="listbox"]')!
    const options = Array.from(popover.querySelectorAll<HTMLElement>('[role="option"]'))

    assert.equal(searchInput.getAttribute('role'), 'combobox')
    assert.equal(searchInput.getAttribute('aria-expanded'), 'true')
    assert.equal(searchInput.getAttribute('aria-controls'), listbox.id)
    assert.equal(searchInput.getAttribute('aria-activedescendant'), null)
    assert.equal(options.length, 3, 'three available & enabled models render as role="option"')
    assert.equal(options[1]!.getAttribute('aria-selected'), 'true')
    assert.equal(options[0]!.getAttribute('aria-selected'), 'false')
    for (const btn of popover.querySelectorAll<HTMLButtonElement>('.composer-model-row-main, .composer-model-level-chip')) {
      assert.equal(btn.tabIndex, -1, 'row buttons and thinking chips stay out of sequential Tab order')
    }

    // Modifier chords & IME composing are ignored
    await act(async () => {
      searchInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', ctrlKey: true, bubbles: true, cancelable: true }))
      searchInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'End', shiftKey: true, bubbles: true, cancelable: true }))
      searchInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', isComposing: true, bubbles: true, cancelable: true }))
      searchInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', keyCode: 229, bubbles: true, cancelable: true }))
    })
    assert.equal(searchInput.getAttribute('aria-activedescendant'), null)

    // End jumps to last option, Home jumps to first option
    await act(async () => {
      popover.dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true, cancelable: true }))
    })
    assert.equal(searchInput.getAttribute('aria-activedescendant'), options[2]!.id)
    assert.equal(options[2]!.classList.contains('popover-item-active'), true)

    await act(async () => {
      popover.dispatchEvent(new KeyboardEvent('keydown', { key: 'Home', bubbles: true, cancelable: true }))
    })
    assert.equal(searchInput.getAttribute('aria-activedescendant'), options[0]!.id)

    // ArrowRight/ArrowLeft cycle thinking levels on highlighted model row (['off', 'low', 'high'])
    await act(async () => {
      searchInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true }))
    })
    assert.equal(options[0]!.querySelector('[data-kbd-active="true"]')?.textContent, 'off')
    await act(async () => {
      searchInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true }))
    })
    assert.equal(options[0]!.querySelector('[data-kbd-active="true"]')?.textContent, 'low')
    await act(async () => {
      searchInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true, cancelable: true }))
    })
    assert.equal(options[0]!.querySelector('[data-kbd-active="true"]')?.textContent, 'off')
    await act(async () => {
      searchInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true, cancelable: true }))
    })
    assert.equal(options[0]!.querySelector('[data-kbd-active="true"]')?.textContent, 'high')

    // Enter confirms highlighted model + keyboard-selected thinking level
    await act(async () => {
      searchInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
    })
    assert.deepEqual(applied, [{ model: 'anthropic/claude-3-7-sonnet', level: 'high' }])
    assert.ok(document.body.querySelector('.composer-model-popover') === null, 'Enter closes popover')

    // Reopen and verify clearOnEscape: 1st Esc clears query & keeps popover open, 2nd Esc closes popover
    await act(async () => {
      trigger.click()
    })
    const popover2 = document.body.querySelector<HTMLElement>('.composer-model-popover')!
    const searchInput2 = popover2.querySelector<HTMLInputElement>('.composer-model-search-input input')!
    await act(async () => {
      searchInput2.focus()
      setSearchVal(searchInput2, 'sonnet')
    })
    assert.equal(searchInput2.value, 'sonnet')

    await act(async () => {
      searchInput2.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
    })
    assert.equal(searchInput2.value, '', 'first Escape clears search query')
    assert.ok(document.body.querySelector('.composer-model-popover') !== null, 'first Escape keeps popover open')

    await act(async () => {
      searchInput2.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
    })
    assert.ok(document.body.querySelector('.composer-model-popover') === null, 'second Escape closes popover')
  } finally {
    await act(async () => {
      root.unmount()
    })
    container.remove()
  }
})

test('ModelPickerControl (T13): unified model list with no External agents separation or ACP badges/icons, and excludeAgentTurnModels', async () => {
  const mixedCatalog: HostModelsSlice = {
    models: [
      {
        id: 'openai/gpt-4o-mini',
        provider: 'openai',
        modelId: 'gpt-4o-mini',
        available: true,
        thinkingLevels: ['off', 'low'],
      },
      {
        id: 'acp/codex/o3',
        provider: 'acp',
        modelId: 'codex/o3',
        available: true,
        executionMode: 'agent_turn',
        thinkingLevels: ['off', 'high'],
      },
    ],
    modelTiers: [
      {
        id: 'fast',
        model: 'openai/gpt-4o-mini',
        description: 'Fast LLM',
        available: true,
        thinkingLevels: ['off', 'low'],
      },
      {
        id: 'coding',
        model: 'acp/codex/o3',
        description: 'External coding agent',
        available: true,
        executionMode: 'agent_turn',
        thinkingLevels: ['off', 'high'],
      },
    ],
  }
  const handle: CatalogHandle = { slice: mixedCatalog, listeners: new Set() }
  const port = makePort(handle)

  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = ReactDOMClient.createRoot(container)
  try {
    // 1. Trigger sets data-execution-mode for agent_turn model and tier resolving to agent_turn, without rendering a cpu icon
    await act(async () => {
      root.render(
        e(
          PluginClientHostContext.Provider,
          { value: port },
          e(ModelPickerControl, {
            effectiveModel: 'acp/codex/o3',
            activeThinkingLevel: '',
            onApply: () => {},
          }),
        ),
      )
    })
    const acpTrigger = container.querySelector<HTMLButtonElement>('button.composer-model-button')!
    assert.equal(acpTrigger.getAttribute('data-execution-mode'), 'agent_turn')
    assert.ok(acpTrigger.querySelector('.composer-model-agent-icon') === null)
    assert.ok(acpTrigger.querySelector('svg.lucide-cpu') === null)
    assert.equal(acpTrigger.querySelectorAll('svg').length, 1)

    await act(async () => {
      root.render(
        e(
          PluginClientHostContext.Provider,
          { value: port },
          e(ModelPickerControl, {
            effectiveModel: 'tier/coding',
            activeThinkingLevel: '',
            onApply: () => {},
          }),
        ),
      )
    })
    const tierTrigger = container.querySelector<HTMLButtonElement>('button.composer-model-button')!
    assert.equal(tierTrigger.getAttribute('data-execution-mode'), 'agent_turn')
    assert.ok(tierTrigger.querySelector('.composer-model-agent-icon') === null)
    assert.ok(tierTrigger.querySelector('svg.lucide-cpu') === null)
    assert.equal(tierTrigger.querySelectorAll('svg').length, 1)

    // 2. Popover renders agent_turn models seamlessly inside the single unified model list (no External agents / 外部代理 header, zero ACP badges/icons)
    await act(async () => {
      root.render(
        e(
          PluginClientHostContext.Provider,
          { value: port },
          e(ModelPickerControl, {
            effectiveModel: 'openai/gpt-4o-mini',
            activeThinkingLevel: '',
            onApply: () => {},
          }),
        ),
      )
    })
    const trigger = container.querySelector<HTMLButtonElement>('button.composer-model-button')!
    assert.equal(trigger.getAttribute('data-execution-mode'), null)
    assert.ok(trigger.querySelector('.composer-model-agent-icon') === null)
    assert.ok(trigger.querySelector('svg.lucide-cpu') === null)
    assert.equal(trigger.querySelectorAll('svg').length, 1)
    await act(async () => {
      trigger.click()
    })
    const popover = document.body.querySelector<HTMLElement>('.composer-model-popover')!
    const headers = [...popover.querySelectorAll('.popover-header')].map((h) => (h.textContent ?? '').trim())
    assert.deepEqual(headers, ['Model tiers', 'Model list'])
    assert.ok(!headers.includes('External agents'))
    assert.ok(!headers.includes('外部代理'))
    assert.equal('agentTurnHeader' in DEFAULT_MODEL_PICKER_COPY, false)

    const options = [...popover.querySelectorAll<HTMLElement>('[role="option"]')]
    assert.equal(options.length, 4)
    // Tier resolving to agent_turn keeps data-execution-mode without redundant `· ACP` subtitle or badge
    const codingTierRow = options.find((opt) => (opt.textContent ?? '').includes('tier/coding'))!
    assert.equal(codingTierRow.getAttribute('data-execution-mode'), 'agent_turn')
    assert.equal(codingTierRow.querySelector('.composer-model-row-source')?.textContent, 'External coding agent')
    assert.ok(!(codingTierRow.querySelector('.composer-model-row-source')?.textContent ?? '').includes('· ACP'))
    assert.ok(codingTierRow.querySelector('.composer-model-agent-badge') === null)
    // Concrete agent_turn model renders seamlessly in the unified model list without ACP badge/icon or `· ACP` subtitle
    const acpModelRow = options.find((opt) => (opt.textContent ?? '').includes('acp/codex'))!
    assert.equal(acpModelRow.getAttribute('data-execution-mode'), 'agent_turn')
    assert.ok(acpModelRow.querySelector('.composer-model-agent-badge') === null)
    assert.ok(acpModelRow.querySelector('.composer-model-agent-icon') === null)
    assert.ok(acpModelRow.querySelector('svg.lucide-cpu') === null)
    assert.ok(!(acpModelRow.textContent ?? '').includes('· ACP'))

    // 3. excludeAgentTurnModels={true} filters out both agent_turn models and tiers resolving to them
    await act(async () => {
      root.render(
        e(
          PluginClientHostContext.Provider,
          { value: port },
          e(ModelPickerControl, {
            effectiveModel: 'openai/gpt-4o-mini',
            activeThinkingLevel: '',
            excludeAgentTurnModels: true,
            onApply: () => {},
          }),
        ),
      )
    })
    const filteredPopover = document.body.querySelector<HTMLElement>('.composer-model-popover')!
    const filteredHeaders = [...filteredPopover.querySelectorAll('.popover-header')].map((h) => (h.textContent ?? '').trim())
    assert.deepEqual(filteredHeaders, ['Model tiers', 'Model list'])
    const filteredOptions = [...filteredPopover.querySelectorAll<HTMLElement>('[role="option"]')]
    assert.equal(filteredOptions.length, 2)
    assert.ok(!filteredOptions.some((opt) => (opt.textContent ?? '').includes('tier/coding')))
    assert.ok(!filteredOptions.some((opt) => (opt.textContent ?? '').includes('acp/codex')))
  } finally {
    await act(async () => {
      root.unmount()
    })
    container.remove()
  }
})
