import { parse, serialize, type DefaultTreeAdapterTypes } from 'parse5'
import { parse as parseCss, walk } from 'css-tree'
import { MAX_PREVIEW_TEXT_BYTES } from './artifact-preview-text.js'

const MAX_FILES = 256
const MAX_BYTES = 16 * 1024 * 1024
const MAX_EMBEDDED = 32 * 1024 * 1024
const types = new Map(Object.entries({
  js: 'text/javascript', mjs: 'text/javascript', css: 'text/css',
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', svg: 'image/svg+xml',
  webp: 'image/webp', avif: 'image/avif', bmp: 'image/bmp', ico: 'image/x-icon',
  woff: 'font/woff', woff2: 'font/woff2', ttf: 'font/ttf', otf: 'font/otf',
  mp3: 'audio/mpeg', wav: 'audio/wav', ogg: 'audio/ogg', mp4: 'video/mp4', webm: 'video/webm',
}))
const isPage = (path: string) => /\.html?$/i.test(path)
const mime = (path: string) => types.get(/\.([a-z0-9]+)$/i.exec(path)?.[1]?.toLowerCase() ?? '')
const safeSegment = (segment: string) => !!segment && !segment.startsWith('.') && segment !== '~' &&
  segment.trim() === segment && !/[\\/:?#%\p{Cc}]/u.test(segment)

/** Paths stay relative to the entry directory, even on a Windows node. */
export function prototypePath(from: string, href: string): string | undefined {
  if (!href || href.length > 1024) return
  const parts = from.split('/').slice(0, -1)
  for (const raw of href.trim().split(/[?#]/, 1)[0]!.split('/')) {
    if (raw === '.') continue
    if (raw === '..') {
      if (!parts.pop()) return
      continue
    }
    let part: string
    try { part = decodeURIComponent(raw) } catch { return }
    if (!safeSegment(part)) return
    parts.push(part)
  }
  return parts.join('/')
}

export type ReadPrototypeFile = (path: string, signal: AbortSignal) => Promise<Uint8Array>
export interface HtmlPrototype {
  entry: string
  pages: string[]
  source?: string
  read?: ReadPrototypeFile
}
export interface HtmlPage {
  path: string
  source: string
  html: string
  links: Map<string, string>
  missing: string[]
}

export async function openHtmlArchive(blob: Blob): Promise<HtmlPrototype> {
  if (blob.size > MAX_BYTES) throw new Error('ZIP > 16 MiB')
  const { unzipSync } = await import('fflate')
  const names = new Set<string>()
  let total = 0, count = 0
  const files = unzipSync(new Uint8Array(await blob.arrayBuffer()), {
    filter({ name, originalSize, size, compression }) {
      if (++count > MAX_FILES) throw new Error('ZIP > 256 entries')
      if (name.endsWith('/') || name.startsWith('__MACOSX/') || /(^|\/)\.DS_Store$/.test(name)) return false
      if (name.length > 1024 || !name.split('/').every(safeSegment) || names.has(name)) throw new Error(`Invalid ZIP path: ${name.slice(0, 100)}`)
      names.add(name)
      if (!isPage(name) && !mime(name)) return false
      // Check the declared output before fflate allocates it. Stored entries use the compressed length.
      total += Math.max(size, originalSize)
      if (!Number.isSafeInteger(total) || total > MAX_BYTES || (isPage(name) && originalSize > MAX_PREVIEW_TEXT_BYTES)) throw new Error('ZIP limit: 16 MiB / 1 MiB HTML')
      if (compression === 0 && size !== originalSize) throw new Error('Invalid ZIP entry size')
      return true
    },
  })
  const pages = Object.keys(files).filter(isPage)
  const roots = pages.filter(path => /(^|\/)index\.html?$/i.test(path))
  const entry = roots.find(path => !path.includes('/')) ?? (roots.length === 1 ? roots[0] : undefined)
  if (!entry) throw new Error('index.html')
  return { entry, pages: [entry, ...pages.filter(path => path !== entry)], read: async (path) => {
    const bytes = files[path]
    if (!bytes) throw new Error(path)
    return bytes
  } }
}

function dataUrl(type: string, bytes: Uint8Array) {
  let binary = ''
  for (let i = 0; i < bytes.length; i += 16384) binary += String.fromCharCode(...bytes.subarray(i, i + 16384))
  return `data:${type};base64,${btoa(binary)}`
}

// Only substitute parsed URL tokens. Keep comments, custom properties and the rest of the CSS intact.
async function rewriteCss(css: string, inline: boolean, replace: (href: string, stylesheet: boolean) => Promise<string | undefined>) {
  if (!/url\s*\(|@import/i.test(css)) return css
  const ast = parseCss(css, { positions: true, parseCustomProperty: true, context: inline ? 'declarationList' : 'stylesheet' })
  const refs: { start: number; end: number; value: string; stylesheet: boolean }[] = []
  walk(ast, function (node) {
    const stylesheet = this.atrule?.name.toLowerCase() === 'import'
    if ((node.type === 'Url' || (stylesheet && node.type === 'String')) && node.loc) {
      refs.push({ start: node.loc.start.offset, end: node.loc.end.offset, value: node.value, stylesheet })
    }
  })
  let output = '', pos = 0
  for (const ref of refs) {
    const url = await replace(ref.value, ref.stylesheet)
    if (!url) continue
    output += css.slice(pos, ref.start) + `url("${url}")`
    pos = ref.end
  }
  return output + css.slice(pos)
}

export async function readHtmlSource(bundle: HtmlPrototype, path: string, signal: AbortSignal): Promise<string> {
  signal.throwIfAborted()
  if (path === bundle.entry && bundle.source !== undefined) return bundle.source
  if (!bundle.read) throw new Error(path)
  const bytes = await bundle.read(path, signal)
  signal.throwIfAborted()
  if (bytes.byteLength > MAX_PREVIEW_TEXT_BYTES) throw new Error('HTML > 1 MiB')
  return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
}

export async function prepareHtmlPage(bundle: HtmlPrototype, path: string, source: string, signal: AbortSignal): Promise<HtmlPage> {
  signal.throwIfAborted()
  const decoder = new TextDecoder('utf-8', { fatal: true })
  const links = new Map<string, string>()
  const missing = new Set<string>()
  const cache = new Map<string, string>()
  let total = new TextEncoder().encode(source).length, embedded = 0, count = 0, requests = 1
  async function read(file: string) {
    signal.throwIfAborted()
    if (!bundle.read || ++requests > 64) throw new Error(file)
    const bytes = await bundle.read(file, signal)
    signal.throwIfAborted()
    total += bytes.byteLength
    if (total > MAX_BYTES) throw new RangeError('Resources > 16 MiB')
    return bytes
  }
  async function resolve(from: string, href: string, kind: 'media' | 'style' | 'script', depth = 0): Promise<string | undefined> {
    if (!href || /^\s*(?:#|data:)/i.test(href)) return
    if (++count > 512) throw new Error('Resources > 512 references')
    const file = prototypePath(from, href)
    const type = file && mime(file)
    const allowed = kind === 'style' ? type === 'text/css' : kind === 'script' ? type === 'text/javascript' : type && !type.startsWith('text/')
    if (!file || !type || !allowed || depth > 4 || !bundle.read) {
      missing.add(href.slice(0, 120))
      return
    }
    let url = cache.get(file)
    if (!url) {
      let bytes: Uint8Array
      try { bytes = await read(file) } catch (error) {
        if (signal.aborted || error instanceof RangeError) throw error
        missing.add(file)
        return
      }
      if (kind === 'style') {
        const css = await rewriteCss(decoder.decode(bytes), false, (value, stylesheet) => resolve(file, value, stylesheet ? 'style' : 'media', depth + 1))
        bytes = new TextEncoder().encode(css)
      }
      url = dataUrl(type, bytes)
      cache.set(file, url)
    }
    // Repeated references and nested stylesheets can expand far beyond the size of the original files.
    embedded += url.length
    if (embedded > MAX_EMBEDDED) throw new Error('Embedded data > 32 MiB')
    const hash = /#[\w.-]+$/.exec(href)?.[0]
    return url + (hash ?? '')
  }
  // Parsing with a browser DOM can start requests in the host before the sandbox has applied its policy.
  const doc = parse(source)
  const stack: DefaultTreeAdapterTypes.ChildNode[] = [...doc.childNodes].reverse()
  while (stack.length) {
    const node = stack.pop()!
    if (!('tagName' in node)) continue
    for (let i = node.childNodes.length - 1; i >= 0; i--) stack.push(node.childNodes[i]!)
    const tag = node.tagName
    for (const attr of node.attrs) {
      const value = attr.value
      if (attr.name === 'style') {
        attr.value = await rewriteCss(value, true, href => resolve(path, href, 'media'))
      } else if (attr.name === 'href' && (tag === 'a' || tag === 'area')) {
        const file = prototypePath(path, value)
        if (file && isPage(file) && bundle.read && (bundle.source !== undefined || bundle.pages.includes(file))) links.set(value, file)
      } else {
        const kind = tag === 'link' && attr.name === 'href' && node.attrs.some(a => a.name === 'rel' && /\bstylesheet\b/i.test(a.value)) ? 'style'
          : tag === 'script' && attr.name === 'src' ? 'script'
          : (attr.name === 'src' && ['img', 'audio', 'video', 'source'].includes(tag)) || (tag === 'image' && attr.name === 'href') || (tag === 'video' && attr.name === 'poster') ? 'media' : null
        if (kind) attr.value = await resolve(path, value, kind) ?? value
      }
    }
    if (tag === 'style') {
      for (const child of node.childNodes) if ('value' in child) {
        child.value = await rewriteCss(child.value, false, (value, stylesheet) => resolve(path, value, stylesheet ? 'style' : 'media'))
      }
    }
  }
  return { path, source, html: embedded ? serialize(doc) : source, links, missing: [...missing] }
}
