import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import * as React from 'react'
import { renderToString } from 'react-dom/server'
import { afterEach, test } from 'vitest'
import { UI_SHARED_EXPORTS } from '@helmx/protocol'
import { Badge, Button, CopyButton, ModalDialog, PaneToolbar, SegmentedControl } from '../src/index.js'
import { actClick, assertExcludesAll, assertIncludesAll, mustQuery, resetHappyDom, withMountedRoot } from './helpers/dom-harness.js'

afterEach(() => resetHappyDom())

const MODE_ITEMS = [{ value: 'rich', label: 'Rich' }, { value: 'source', label: 'Source' }] as const

test('PaneToolbar export & SSR: emits slots, surface/border/density modifiers, aria labels, and omits falsy slots', () => {
  assert.ok((UI_SHARED_EXPORTS as readonly string[]).includes('PaneToolbar'))
  const fullHtml = renderToString(
    <PaneToolbar
      label="Preview toolbar" surface="elevated" border="all" density="compact" className="custom-toolbar" data-testid="full-toolbar"
      start={<SegmentedControl size="sm" value="rich" onValueChange={() => {}} aria-label="View mode" items={[...MODE_ITEMS]} />}
      meta={<><span className="helmx-pane-toolbar-title mono">docs/architecture/overview.md</span><Badge tone="neutral" mono>14 KB</Badge></>}
      actions={<>
        <CopyButton text="# Overview" label="Copy" responsiveLabel className="btn btn-secondary btn-sm" />
        <Button size="sm" icon="download" aria-label="Download"><span className="pane-action-label">Download</span></Button>
      </>}
    />,
  )
  assertIncludesAll(fullHtml, [
    'role="toolbar"', 'aria-label="Preview toolbar"', 'helmx-pane-toolbar--surface-elevated', 'helmx-pane-toolbar--border-all',
    'helmx-pane-toolbar--density-compact', 'custom-toolbar', 'data-testid="full-toolbar"',
    'data-has-start="true"', 'data-has-meta="true"', 'data-has-actions="true"',
    'helmx-pane-toolbar-start', 'helmx-pane-toolbar-meta', 'helmx-pane-toolbar-actions', 'helmx-pane-toolbar-title',
    'class="pane-action-label">Copy</span>', 'class="pane-action-label">Download</span>',
  ])

  const noStart = renderToString(
    <PaneToolbar aria-label="Explicit aria" label="Fallback label" start={false} meta={<span className="helmx-pane-toolbar-title">src/index.ts</span>} actions={<Button size="sm">Raw</Button>} />,
  )
  assertIncludesAll(noStart, ['aria-label="Explicit aria"', 'data-has-meta="true"', 'data-has-actions="true"'])
  assertExcludesAll(noStart, ['data-has-start', 'helmx-pane-toolbar-start'])

  const noMeta = renderToString(<PaneToolbar surface="transparent" border="none" start={<span>Mode</span>} meta={null} actions={<Button size="sm">Save</Button>} />)
  assertIncludesAll(noMeta, ['helmx-pane-toolbar--surface-transparent', 'helmx-pane-toolbar--border-none', 'data-has-start="true"'])
  assertExcludesAll(noMeta, ['data-has-meta', 'helmx-pane-toolbar-meta'])
})

test('PaneToolbar DOM: forwards ref, integrates inside ModalDialog toolbar, switches SegmentedControl', async () => {
  const toolbarRef = React.createRef<HTMLDivElement>()
  let mode: 'rich' | 'source' = 'rich'
  await withMountedRoot(
    <ModalDialog open inline onClose={() => {}} title="README.md" toolbar={
      <PaneToolbar
        ref={toolbarRef} surface="transparent" border="none" label="Document actions"
        start={<SegmentedControl<'rich' | 'source'> size="sm" value={mode} onValueChange={(n) => { mode = n }} aria-label="Render mode" items={[...MODE_ITEMS]} />}
        actions={<CopyButton text="# README" label="Copy" responsiveLabel className="btn btn-secondary btn-sm" />}
      />
    }><p>Body</p></ModalDialog>,
    async ({ host }) => {
      const paneToolbar = mustQuery<HTMLElement>(mustQuery(host, '.helmx-modal-toolbar'), ':scope > .helmx-pane-toolbar')
      assert.ok(toolbarRef.current === paneToolbar)
      assert.deepEqual(
        ['role', 'aria-label', 'data-has-start', 'data-has-meta', 'data-has-actions'].map((a) => paneToolbar.getAttribute(a)),
        ['toolbar', 'Document actions', 'true', null, 'true'],
      )
      assert.equal(paneToolbar.querySelector('.helmx-pane-toolbar-actions .pane-action-label')?.textContent, 'Copy')
      await actClick(paneToolbar.querySelector('button[role="tab"]:nth-of-type(2)'))
      assert.equal(mode, 'source')
    },
  )
})
