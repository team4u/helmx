import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import * as React from 'react'
import { renderToString } from 'react-dom/server'
import { afterEach, test } from 'vitest'
import { UI_SHARED_EXPORTS } from '@helmx/protocol'
import { Badge, Button, CopyButton, ModalDialog, PaneToolbar, SegmentedControl } from '../src/index.js'
import { actClick, resetHappyDom, withMountedRoot } from './helpers/dom-harness.js'

afterEach(() => resetHappyDom())

test('PaneToolbar is registered in UI_SHARED_EXPORTS', () => {
  assert.ok((UI_SHARED_EXPORTS as readonly string[]).includes('PaneToolbar'))
})

test('PaneToolbar SSR: emits slots, surface/border/density modifiers, accessible names, and omits falsy slots', () => {
  const fullHtml = renderToString(
    <PaneToolbar
      label="Preview toolbar"
      surface="elevated"
      border="all"
      density="compact"
      className="custom-toolbar"
      data-testid="full-toolbar"
      start={
        <SegmentedControl
          size="sm"
          value="rich"
          onValueChange={() => {}}
          aria-label="View mode"
          items={[
            { value: 'rich', label: 'Rich' },
            { value: 'source', label: 'Source' },
          ]}
        />
      }
      meta={
        <>
          <span className="helmx-pane-toolbar-title mono">docs/architecture/overview.md</span>
          <Badge tone="neutral" mono>14 KB</Badge>
        </>
      }
      actions={
        <>
          <CopyButton text="# Overview" label="Copy" responsiveLabel className="btn btn-secondary btn-sm" />
          <Button size="sm" icon="download" aria-label="Download">
            <span className="pane-action-label">Download</span>
          </Button>
        </>
      }
    />,
  )

  for (const pat of [
    /role="toolbar"/,
    /aria-label="Preview toolbar"/,
    /helmx-pane-toolbar--surface-elevated/,
    /helmx-pane-toolbar--border-all/,
    /helmx-pane-toolbar--density-compact/,
    /custom-toolbar/,
    /data-testid="full-toolbar"/,
    /data-has-start="true"/,
    /data-has-meta="true"/,
    /data-has-actions="true"/,
    /helmx-pane-toolbar-start/,
    /helmx-pane-toolbar-meta/,
    /helmx-pane-toolbar-actions/,
    /helmx-pane-toolbar-title/,
    /class="pane-action-label">Copy<\/span>/,
    /class="pane-action-label">Download<\/span>/,
  ]) {
    assert.match(fullHtml, pat)
  }

  const noStartHtml = renderToString(
    <PaneToolbar
      aria-label="Explicit aria"
      label="Fallback label"
      start={false}
      meta={<span className="helmx-pane-toolbar-title">src/index.ts</span>}
      actions={<Button size="sm">Raw</Button>}
    />,
  )
  assert.match(noStartHtml, /aria-label="Explicit aria"/)
  assert.doesNotMatch(noStartHtml, /data-has-start/)
  assert.doesNotMatch(noStartHtml, /helmx-pane-toolbar-start/)
  assert.match(noStartHtml, /data-has-meta="true"/)
  assert.match(noStartHtml, /data-has-actions="true"/)

  const noMetaHtml = renderToString(
    <PaneToolbar
      surface="transparent"
      border="none"
      start={<span>Mode</span>}
      meta={null}
      actions={<Button size="sm">Save</Button>}
    />,
  )
  assert.match(noMetaHtml, /helmx-pane-toolbar--surface-transparent/)
  assert.match(noMetaHtml, /helmx-pane-toolbar--border-none/)
  assert.match(noMetaHtml, /data-has-start="true"/)
  assert.doesNotMatch(noMetaHtml, /data-has-meta/)
  assert.doesNotMatch(noMetaHtml, /helmx-pane-toolbar-meta/)
})

test('PaneToolbar DOM: forwards ref, integrates inside ModalDialog toolbar, switches SegmentedControl', async () => {
  const toolbarRef = React.createRef<HTMLDivElement>()
  let mode: 'rich' | 'source' = 'rich'

  await withMountedRoot(
    <ModalDialog
      open
      inline
      onClose={() => {}}
      title="README.md"
      toolbar={
        <PaneToolbar
          ref={toolbarRef}
          surface="transparent"
          border="none"
          label="Document actions"
          start={
            <SegmentedControl<'rich' | 'source'>
              size="sm"
              value={mode}
              onValueChange={(next) => { mode = next }}
              aria-label="Render mode"
              items={[
                { value: 'rich', label: 'Rich' },
                { value: 'source', label: 'Source' },
              ]}
            />
          }
          actions={<CopyButton text="# README" label="Copy" responsiveLabel className="btn btn-secondary btn-sm" />}
        />
      }
    >
      <p>Body</p>
    </ModalDialog>,
    async ({ host }) => {
      const modalToolbar = host.querySelector<HTMLElement>('.helmx-modal-toolbar')
      assert.ok(modalToolbar !== null)
      const paneToolbar = modalToolbar.querySelector<HTMLElement>(':scope > .helmx-pane-toolbar')
      assert.ok(paneToolbar !== null)
      assert.ok(toolbarRef.current === paneToolbar)
      assert.equal(paneToolbar.getAttribute('role'), 'toolbar')
      assert.equal(paneToolbar.getAttribute('aria-label'), 'Document actions')
      assert.equal(paneToolbar.getAttribute('data-has-start'), 'true')
      assert.equal(paneToolbar.getAttribute('data-has-meta'), null)
      assert.equal(paneToolbar.getAttribute('data-has-actions'), 'true')

      const copyLabel = paneToolbar.querySelector<HTMLElement>('.helmx-pane-toolbar-actions .pane-action-label')
      assert.equal(copyLabel?.textContent, 'Copy')

      await actClick(paneToolbar.querySelector('button[role="tab"]:nth-of-type(2)'))
      assert.equal(mode, 'source')
    },
  )
})
