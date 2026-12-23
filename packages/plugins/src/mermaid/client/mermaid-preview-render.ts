import { putBoundedCacheEntry } from '@helmx/plugin-client'
import { createMermaidFrame, type MermaidFrame } from './mermaid-frame.ts'

type Theme = 'light' | 'dark'
interface RenderOptions {
  theme: Theme
  code: string
  id: string
  isStale: () => boolean
  isVisible: () => boolean
}
interface RenderedDiagram { id: string; svg: string }
interface RenderJob {
  readers: RenderOptions[]
  result: Promise<RenderedDiagram | null>
  resolve: (value: RenderedDiagram | null) => void
  reject: (reason: unknown) => void
}

const cache = new Map<string, RenderedDiagram>()
const pending = new Map<string, RenderJob>()
let frame: MermaidFrame | undefined
let readers = 0
let running = false

function withRenderId(result: RenderedDiagram, id: string): string {
  // SVG references must stay local to each inline or enlarged copy of a cached diagram.
  return result.id === id ? result.svg : result.svg.replaceAll(result.id, id)
}

export function getCachedMermaidSvg(theme: Theme, code: string, id: string): string | null {
  const result = cache.get(`${theme}:${code}`)
  return result === undefined ? null : withRenderId(result, id)
}

export function retainMermaidFrame(): () => void {
  readers += 1
  return () => {
    readers -= 1
    if (readers === 0) { frame?.close(); frame = undefined }
  }
}

interface QueuedJob { key: string; job: RenderJob; visible: boolean }

function nextJob(): QueuedJob | undefined {
  let nearby: QueuedJob | undefined
  for (const [key, job] of pending) {
    if (job.readers.every((reader) => reader.isStale())) {
      pending.delete(key)
      job.resolve(null)
      continue
    }
    if (job.readers.some((reader) => !reader.isStale() && reader.isVisible())) return { key, job, visible: true }
    nearby ??= { key, job, visible: false }
  }
  return nearby
}

async function renderQueue(): Promise<void> {
  if (running) return
  running = true
  try {
    let next = nextJob()
    while (next !== undefined) {
      if (!next.visible && typeof requestIdleCallback === 'function') {
        await new Promise<void>((resolve) => { requestIdleCallback(() => resolve(), { timeout: 150 }) })
        next = nextJob()
        if (next === undefined) break
      }
      const { key, job } = next
      const { theme, code, id } = job.readers[0]!
      // The active job remains discoverable for another view of the same diagram.
      try {
        if (frame === undefined || frame.closed) frame = createMermaidFrame()
        const svg = await frame.render({ theme, code, id })
        const result = { id, svg }
        putBoundedCacheEntry(cache, key, result, 200)
        job.resolve(result)
      } catch (error) {
        job.reject(error)
      } finally {
        pending.delete(key)
      }
      next = nextJob()
    }
  } finally {
    running = false
  }
}

export async function renderMermaidPreview(options: RenderOptions): Promise<string> {
  const { theme, code, id, isStale } = options
  if (isStale()) return ''
  const cached = getCachedMermaidSvg(theme, code, id)
  if (cached !== null) return cached
  const key = `${theme}:${code}`
  let job = pending.get(key)
  if (job === undefined) {
    let resolve!: RenderJob['resolve']
    let reject!: RenderJob['reject']
    const result = new Promise<RenderedDiagram | null>((done, fail) => { resolve = done; reject = fail })
    job = { readers: [], result, resolve, reject }
    pending.set(key, job)
  }
  job.readers.push(options)
  void renderQueue()
  const result = await job.result
  return result === null || isStale() ? '' : withRenderId(result, id)
}
