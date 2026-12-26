import { useMemo, useSyncExternalStore } from 'react'
import { usePluginClientHost } from '@helmx/plugin-client'
import { prepareProgram } from '../program.js'
import { createClientCatalog } from './spec-action.ts'
import { pickPinnableParams } from './workspace/pinned-model.ts'

/** Recheck only the contracts this card actually read. Unrelated plugin refreshes must preserve edits. */
export function useCardProgram(code: string, conversationId?: number, initialState?: Record<string, unknown>, streaming = false) {
  const port = usePluginClientHost()
  const read = useMemo(() => {
    const watched = new Set<string>()
    const catalog = createClientCatalog(id => { watched.add(id); return port.getActionManifest(id) })
    const signature = () => {
      if (!watched.size) return ''
      if (!port.isActionCatalogReady()) return 'loading'
      return JSON.stringify([...watched].map(id => {
        const action = catalog.getActionManifest(id)
        return action && [action.visibility, action.readOnly, action.inputSchema]
      }))
    }
    function prepare() {
      watched.clear()
      const parsed = prepareProgram(code, streaming, catalog)
      const { ready } = parsed
      let paramError: string | undefined
      if (ready && initialState && !streaming) {
        try {
          for (const [key, value] of Object.entries(pickPinnableParams(initialState, ready.bindKeys))) ready.write(key, value)
        } catch (error) { paramError = String(error) }
      }
      const contract = signature()
      return { ready, program: parsed.program, pendingTitle: parsed.pendingTitle, issues: parsed.issues, paramError, catalog, contract, waiting: contract === 'loading' }
    }
    let current = prepare()
    return () => {
      if (current.contract !== signature()) current = prepare()
      return current
    }
  }, [port, code, conversationId, initialState, streaming])
  return useSyncExternalStore(port.subscribeActionCatalog, read, read)
}

export type CardProgram = ReturnType<typeof useCardProgram>
