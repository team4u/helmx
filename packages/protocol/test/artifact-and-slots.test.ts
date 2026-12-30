import assert from 'node:assert/strict'
import { test } from 'vitest'
import {
  ARTIFACT_KINDS,
  ASSISTANT_ANSWER_ACTIONS_SLOT,
  ASSISTANT_TURN_FOOTER_SLOT,
  COMPOSER_DOCK_SLOT,
  COMPOSER_ENV_SLOT,
  COMPOSER_MENU_SLOT,
  COMPOSER_STATUS_SLOT,
  COMPOSER_SCOPE_SLOT, COMPOSER_TOOLBAR_SLOT,
  CONVERSATION_HEADER_SLOT,
  CONVERSATION_SELECTION_SLOT,
  CONVERSATION_THREADS_SLOT,
  HOST_SLOT_CATALOG,
  HOST_SLOT_TARGETS,
  MODEL_PROVIDER_DETAIL_SECTION_SLOT,
  NODE_DETAIL_SECTION_SLOT,
  OVERVIEW_CARD_META_SLOT,
  OVERVIEW_CARD_PROGRESS_SLOT,
  PREVIEW_TOOLBAR_SLOT,
  REFERENCE_PREVIEW_SLOT,
  PROFILE_DETAIL_SECTION_SLOT, PROFILE_RESOURCE_PICKER_SLOT,
  SKILL_BADGE_SLOT,
  SKILL_CATALOG_SLOT,
  SKILL_DETAIL_SECTION_SLOT,
  isArtifactKind,
  type ArtifactKind,
  type ArtifactMetadata,
  type ExternalTurnArchiveDoc,
  type ExternalTurnLiveDoc,
  type ExternalTurnToolStep,
  type ExternalTurnTrace,
  type HostModelEntry,
  type ModelCatalogEntry,
  type ModelTierCatalogEntry,
  type ModelTurnTraceSource,
  type PluginProviderOptions,
  type PluginProviderTurnTraceOptions,
  type PluginSlotContributionSpec,
  type ReferencePreviewSlotProps,
} from '../src/index.js'
import type {
  ExternalTurnArchiveDoc as BrowserExternalTurnArchiveDoc,
  ExternalTurnLiveDoc as BrowserExternalTurnLiveDoc,
  ExternalTurnToolStep as BrowserExternalTurnToolStep,
  ExternalTurnTrace as BrowserExternalTurnTrace,
  HostModelEntry as BrowserHostModelEntry,
  ModelCatalogEntry as BrowserModelCatalogEntry,
  ModelTierCatalogEntry as BrowserModelTierCatalogEntry,
  ModelTurnTraceSource as BrowserModelTurnTraceSource,
  PluginProviderTurnTraceOptions as BrowserPluginProviderTurnTraceOptions,
  ReferencePreviewSlotProps as BrowserReferencePreviewSlotProps,
} from '../src/browser.js'

test('host slot constants, frozen HOST_SLOT_CATALOG, and PluginSlotContributionSpec contract', () => {
  assert.deepEqual(
    [COMPOSER_STATUS_SLOT, COMPOSER_SCOPE_SLOT, COMPOSER_TOOLBAR_SLOT, COMPOSER_MENU_SLOT, COMPOSER_DOCK_SLOT, CONVERSATION_HEADER_SLOT, ASSISTANT_ANSWER_ACTIONS_SLOT, ASSISTANT_TURN_FOOTER_SLOT, CONVERSATION_THREADS_SLOT, CONVERSATION_SELECTION_SLOT, OVERVIEW_CARD_META_SLOT, OVERVIEW_CARD_PROGRESS_SLOT, PREVIEW_TOOLBAR_SLOT, REFERENCE_PREVIEW_SLOT, MODEL_PROVIDER_DETAIL_SECTION_SLOT],
    ['builtin:composer/status', 'builtin:composer/scope', 'builtin:composer/toolbar', 'builtin:composer/menu', 'builtin:composer/dock', 'builtin:conversation/header', 'builtin:conversation/answer-actions', 'builtin:conversation/answer-footer', 'builtin:conversation/threads', 'builtin:conversation/selection', 'builtin:overview/card-meta', 'builtin:overview/card-progress', 'builtin:preview/toolbar', 'builtin:preview/reference', 'builtin:model/provider-detail-section'],
  )
  assert.deepEqual(HOST_SLOT_TARGETS, [
    PROFILE_DETAIL_SECTION_SLOT, PROFILE_RESOURCE_PICKER_SLOT, MODEL_PROVIDER_DETAIL_SECTION_SLOT, NODE_DETAIL_SECTION_SLOT,
    SKILL_CATALOG_SLOT, SKILL_BADGE_SLOT, SKILL_DETAIL_SECTION_SLOT,
    COMPOSER_STATUS_SLOT, COMPOSER_SCOPE_SLOT, COMPOSER_TOOLBAR_SLOT, COMPOSER_MENU_SLOT, COMPOSER_ENV_SLOT, COMPOSER_DOCK_SLOT,
    CONVERSATION_HEADER_SLOT, ASSISTANT_ANSWER_ACTIONS_SLOT, ASSISTANT_TURN_FOOTER_SLOT, CONVERSATION_THREADS_SLOT, CONVERSATION_SELECTION_SLOT,
    OVERVIEW_CARD_META_SLOT, OVERVIEW_CARD_PROGRESS_SLOT, PREVIEW_TOOLBAR_SLOT, REFERENCE_PREVIEW_SLOT,
  ])
  assert.equal(HOST_SLOT_CATALOG.length, HOST_SLOT_TARGETS.length)
  const env = HOST_SLOT_CATALOG.find(entry => entry.target === COMPOSER_ENV_SLOT)
  assert.deepEqual([env?.target, env?.conversationContext, env?.propsType], ['builtin:composer/environment', 'required', 'ComposerEnvSlotProps'])
  assert.deepEqual(HOST_SLOT_CATALOG.filter(slot => slot.ownerPluginId === 'builtin:skill').map(slot => [slot.target, slot.propsType]), [
    ['builtin:skill/catalog', 'SkillCatalogSlotProps'], ['builtin:skill/badge', 'SkillBadgeSlotProps'],
    ['builtin:skill/detail-section', 'SkillDetailSlotProps'],
  ])
  const header = HOST_SLOT_CATALOG.find(entry => entry.target === CONVERSATION_HEADER_SLOT)
  assert.deepEqual([header?.conversationContext, header?.propsType], ['required', 'ConversationHeaderSlotProps'])
  assert.equal(Object.isFrozen(HOST_SLOT_CATALOG), true)
  const singleSlots = new Set<string>([COMPOSER_SCOPE_SLOT, REFERENCE_PREVIEW_SLOT, PROFILE_RESOURCE_PICKER_SLOT, OVERVIEW_CARD_PROGRESS_SLOT])
  const seen = new Set<string>()
  for (const entry of HOST_SLOT_CATALOG) {
    assert.ok(Object.isFrozen(entry) && !seen.has(entry.target))
    seen.add(entry.target)
    assert.equal(entry.target, `${entry.ownerPluginId}/${entry.slotName}`)
    assert.equal(entry.mode, singleSlots.has(entry.target) ? 'single' : 'list')
    assert.ok(entry.propsType.length > 0 && entry.description.length > 0 && ['none', 'optional', 'required'].includes(entry.conversationContext))
  }
  assert.deepEqual([...seen], [...HOST_SLOT_TARGETS])

  const preview = HOST_SLOT_CATALOG.find(entry => entry.target === REFERENCE_PREVIEW_SLOT)
  assert.deepEqual([preview?.conversationContext, preview?.propsType], ['optional', 'ReferencePreviewSlotProps'])
  const props: ReferencePreviewSlotProps = {
    reference: { provider: 'example', kind: 'document', id: '1', label: 'Example' },
    onClose: () => {},
  }
  const browserProps: BrowserReferencePreviewSlotProps = props
  assert.equal(browserProps.onOpenInWorkbench, undefined)

  const validSpec: PluginSlotContributionSpec = { id: 'slot-ok', target: COMPOSER_STATUS_SLOT, client: { module: 'index.tsx', export: 'StatusBadge' } }
  assert.equal(validSpec.client.export, 'StatusBadge')
  // @ts-expect-error client is required on PluginSlotContributionSpec
  const missingClient: PluginSlotContributionSpec = { id: 'slot-missing-client', target: COMPOSER_STATUS_SLOT }
  assert.ok(missingClient)
})

test('ArtifactKind / isArtifactKind / ArtifactMetadata.kind required-field contract', () => {
  const kinds = ['upload', 'registered', 'spill'] as const satisfies readonly ArtifactKind[]
  assert.deepEqual([...ARTIFACT_KINDS], [...kinds])
  for (const kind of kinds) assert.equal(isArtifactKind(kind), true)
  for (const bad of [undefined, null, '', 'other', 'UPLOAD', 1, {}, '__proto__']) assert.equal(isArtifactKind(bad), false)

  const meta: ArtifactMetadata = { id: 'art-1', conversationId: 1, kind: 'upload', name: 'demo.txt', path: 'artifacts/1/demo.txt', mimeType: 'text/plain', size: 5, createdAt: 1000 }
  assert.equal(meta.kind, 'upload')
  // @ts-expect-error kind is a required field and cannot be omitted
  const missingKind: ArtifactMetadata = { id: 'art-2', conversationId: 1, name: 'demo.txt', path: 'artifacts/1/demo.txt', mimeType: 'text/plain', size: 5, createdAt: 1000 }
  assert.ok(missingKind)
})

test('External turn trace contracts are exported identically from root and browser entries', () => {
  const turnTraceOpts: PluginProviderTurnTraceOptions = { liveDoc: 'turn-live', archiveDoc: 'turn-archive' }
  const browserOpts: BrowserPluginProviderTurnTraceOptions = turnTraceOpts
  const providerOpts: PluginProviderOptions = { executionMode: 'agent_turn', turnTrace: browserOpts }
  const source: ModelTurnTraceSource = { pluginId: 'test:driver', ...turnTraceOpts }
  const browserSource: BrowserModelTurnTraceSource = source
  const step: ExternalTurnToolStep = {
    callId: 'c1', toolName: 'bash', input: { command: 'ls' }, resultText: 'ok', status: 'done',
    isError: false, startedAt: 1000, endedAt: 1200, durationMs: 200, afterContentIndex: 1, presentationMeta: { exitCode: 0 },
  }
  const browserStep: BrowserExternalTurnToolStep = step
  const trace: ExternalTurnTrace = { turnId: 'turn-1', taskId: 42, attempt: 1, assistantTimestamp: 1300, toolSteps: [browserStep] }
  const browserTrace: BrowserExternalTurnTrace = trace
  const browserLiveDoc: BrowserExternalTurnLiveDoc = { activeTurn: browserTrace } satisfies ExternalTurnLiveDoc
  const browserArchiveDoc: BrowserExternalTurnArchiveDoc = { turns: [browserTrace] } satisfies ExternalTurnArchiveDoc
  const browserModelEntry: BrowserModelCatalogEntry = { provider: 'ext', modelId: 'agent', available: true, executionMode: 'agent_turn', turnTrace: browserSource } satisfies ModelCatalogEntry
  const browserTierEntry: BrowserModelTierCatalogEntry = { id: 'coding', model: 'ext/agent', available: true, executionMode: 'agent_turn', turnTrace: browserSource } satisfies ModelTierCatalogEntry
  const browserHostEntry: BrowserHostModelEntry = { id: 'ext/agent', provider: 'ext', modelId: 'agent', available: true, thinkingLevels: ['off'], executionMode: 'agent_turn', turnTrace: browserSource } satisfies HostModelEntry
  assert.deepEqual(
    [providerOpts.turnTrace?.liveDoc, browserLiveDoc.activeTurn?.turnId, browserArchiveDoc.turns?.length, browserModelEntry.turnTrace?.pluginId, browserTierEntry.turnTrace?.archiveDoc, browserHostEntry.turnTrace?.liveDoc],
    ['turn-live', 'turn-1', 1, 'test:driver', 'turn-archive', 'turn-live'],
  )
})
