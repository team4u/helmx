import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { describe, test } from 'vitest'
import * as React from 'react'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { useBlobResource, type BlobResourceState } from '../src/conversation/preview-modal/use-blob-resource.js'

describe('conversation shared useBlobResource lifecycle', () => {
  test('loads blob, creates object URL, aborts in-flight requests on key change, and revokes URL on unmount', async () => {
    const revoked: string[] = []
    let urlCounter = 0
    const origCreate = URL.createObjectURL
    const origRevoke = URL.revokeObjectURL
    URL.createObjectURL = () => `blob:test-${++urlCounter}`
    URL.revokeObjectURL = (u: string) => {
      revoked.push(u)
    }

    const signals: AbortSignal[] = []
    const latest: { current: BlobResourceState } = { current: { status: 'idle' } }

    function Probe({ enabled, resourceKey }: { enabled: boolean; resourceKey: string }) {
      latest.current = useBlobResource(enabled, resourceKey, async (signal) => {
        signals.push(signal)
        return new Blob([resourceKey], { type: 'text/plain' })
      })
      return React.createElement('span', null, latest.current.status)
    }

    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)
    try {
      await act(async () => {
        root.render(React.createElement(Probe, { enabled: true, resourceKey: 'a.txt' }))
      })
      assert.equal(latest.current.status, 'ready')
      if (latest.current.status === 'ready') assert.equal(latest.current.objectUrl, 'blob:test-1')

      await act(async () => {
        root.render(React.createElement(Probe, { enabled: true, resourceKey: 'b.txt' }))
      })
      assert.equal(signals[0]?.aborted, true)
      assert.deepEqual(revoked, ['blob:test-1'])

      await act(async () => {
        root.unmount()
      })
      assert.deepEqual(revoked, ['blob:test-1', 'blob:test-2'])
    } finally {
      URL.createObjectURL = origCreate
      URL.revokeObjectURL = origRevoke
      container.remove()
    }
  })
})
