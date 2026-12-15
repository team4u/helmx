/**
 * Production static asset hosting for `packages/web/dist`: path containment (lexical + realpath),
 * SPA `index.html` fallback for extensionless paths, HEAD parity, and fingerprint-cached gzip.
 */
import { constants as fsConstants } from 'node:fs'
import { access, readFile, realpath, stat } from 'node:fs/promises'
import { extname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { compressGzip } from './http-utils.js'

const CONTENT_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.htm': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8', '.svg': 'image/svg+xml',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.gif': 'image/gif', '.webp': 'image/webp', '.avif': 'image/avif',
  '.ico': 'image/x-icon', '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8', '.xml': 'application/xml; charset=utf-8',
  '.pdf': 'application/pdf', '.wasm': 'application/wasm',
  '.woff': 'font/woff', '.woff2': 'font/woff2', '.ttf': 'font/ttf',
  '.otf': 'font/otf', '.webmanifest': 'application/manifest+json; charset=utf-8',
}

const INDEX_HTML = 'index.html'
const STATIC_GZIP_MIN_BYTES = 1024
const STATIC_GZIP_CACHE_MAX = 32
const COMPRESSIBLE_EXTENSIONS = new Set([
  '.js', '.mjs', '.css', '.html', '.htm', '.svg', '.json', '.map', '.txt', '.md', '.xml', '.webmanifest',
])

type FileFingerprint = { mtimeMs: number; size: number }
type FileResolution = { kind: 'file'; real: string; stat: FileFingerprint } | { kind: 'missing' } | { kind: 'rejected' }

const isMissing = (err: unknown): boolean => {
  const code = (err as NodeJS.ErrnoException)?.code
  return code === 'ENOENT' || code === 'ENOTDIR'
}

const isOutside = (rel: string): boolean => rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)

export async function createStaticServe(webDistDir: string): Promise<StaticServe> {
  const root = await realpath(webDistDir)
  if (!(await stat(root)).isDirectory()) {
    throw new Error(`static hosting path is not a directory: ${webDistDir}`)
  }
  return new StaticServe(root)
}

export class StaticServe {
  private readonly gzipCache = new Map<string, { mtimeMs: number; size: number; gz: Uint8Array }>()

  constructor(private readonly root: string) {}

  async serve(method: string, pathname: string, options?: { acceptGzip?: boolean }): Promise<Response> {
    const acceptGzip = options?.acceptGzip === true
    let decoded: string
    try { decoded = decodeURIComponent(pathname) } catch { return new Response('Bad Request', { status: 400 }) }
    if (decoded.includes('\0')) return new Response('Bad Request', { status: 400 })

    const target = resolve(this.root, `.${decoded.startsWith('/') ? decoded : `/${decoded}`}`)
    if (isOutside(relative(this.root, target))) return new Response('Not Found', { status: 404 })

    const hit = await this.resolveFile(target)
    if (hit.kind === 'file') return this.respondFile(method, hit.real, hit.stat, { acceptGzip })
    if (hit.kind === 'rejected') return new Response('Not Found', { status: 404 })

    if (extname(decoded) === '') {
      const index = await this.resolveFile(join(this.root, INDEX_HTML))
      if (index.kind === 'file') return this.respondFile(method, index.real, index.stat, { acceptGzip, spaFallback: true })
    }
    return new Response('Not Found', { status: 404 })
  }

  async hasSpaEntry(): Promise<boolean> {
    return (await this.resolveFile(join(this.root, INDEX_HTML))).kind === 'file'
  }

  private async resolveFile(target: string): Promise<FileResolution> {
    let real: string
    try { real = await realpath(target) } catch (err) { if (isMissing(err)) return { kind: 'missing' }; throw err }
    const rel = relative(this.root, real)
    if (rel.length === 0) return { kind: 'missing' }
    if (isOutside(rel) || rel.split(sep).includes('..')) return { kind: 'rejected' }
    let info: { isFile(): boolean; mtimeMs: number; size: number }
    try { info = await stat(real) } catch (err) { if (isMissing(err)) return { kind: 'missing' }; throw err }
    return info.isFile() ? { kind: 'file', real, stat: { mtimeMs: info.mtimeMs, size: info.size } } : { kind: 'rejected' }
  }

  private getCachedGzip(fileReal: string, fp: FileFingerprint): Uint8Array | undefined {
    const cached = this.gzipCache.get(fileReal)
    if (cached && cached.mtimeMs === fp.mtimeMs && cached.size === fp.size) {
      this.gzipCache.delete(fileReal)
      this.gzipCache.set(fileReal, cached)
      return cached.gz
    }
    return undefined
  }

  private async gzipMaybe(fileReal: string, fp: FileFingerprint, body: Buffer): Promise<Uint8Array | undefined> {
    if (!COMPRESSIBLE_EXTENSIONS.has(extname(fileReal).toLowerCase()) || body.byteLength < STATIC_GZIP_MIN_BYTES) {
      return undefined
    }
    const key = { mtimeMs: fp.mtimeMs, size: body.byteLength }
    const hit = this.getCachedGzip(fileReal, key)
    if (hit !== undefined) return hit
    const gz = new Uint8Array(await compressGzip(body))
    this.gzipCache.delete(fileReal)
    this.gzipCache.set(fileReal, { ...key, gz })
    if (this.gzipCache.size > STATIC_GZIP_CACHE_MAX) {
      const oldest = this.gzipCache.keys().next().value
      if (oldest !== undefined) this.gzipCache.delete(oldest)
    }
    return gz
  }

  private async respondFile(
    method: string,
    fileReal: string,
    fp: FileFingerprint,
    opts: { acceptGzip?: boolean; spaFallback?: boolean } = {},
  ): Promise<Response> {
    const ext = extname(fileReal).toLowerCase()
    const compressible = COMPRESSIBLE_EXTENSIONS.has(ext)
    const baseHeaders = (size: number, gzipped: boolean): Record<string, string> => ({
      'content-type': CONTENT_TYPES[ext] ?? 'application/octet-stream',
      'cache-control': relative(this.root, fileReal).split(sep)[0] === 'assets' ? 'public, max-age=31536000, immutable' : 'no-cache',
      'content-length': String(size),
      ...(compressible ? { vary: 'Accept-Encoding' } : {}),
      ...(gzipped ? { 'content-encoding': 'gzip' } : {}),
      ...(opts.spaFallback ? { 'x-helmx-spa-fallback': '1' } : {}),
    })

    const wantGzip = opts.acceptGzip === true && compressible && fp.size >= STATIC_GZIP_MIN_BYTES
    if (wantGzip) {
      const cachedGz = this.getCachedGzip(fileReal, fp)
      if (cachedGz !== undefined) {
        const headers = baseHeaders(cachedGz.byteLength, true)
        return new Response(method === 'HEAD' ? null : new Uint8Array(cachedGz), { status: 200, headers })
      }
    } else if (method === 'HEAD') {
      try { await access(fileReal, fsConstants.R_OK) } catch (err) {
        if (isMissing(err)) return new Response('Not Found', { status: 404 })
        throw err
      }
      return new Response(null, { status: 200, headers: baseHeaders(fp.size, false) })
    }

    let body: Buffer
    try { body = await readFile(fileReal) } catch (err) {
      if (isMissing(err)) return new Response('Not Found', { status: 404 })
      throw err
    }
    const gz = opts.acceptGzip === true ? await this.gzipMaybe(fileReal, fp, body) : undefined
    const payload = gz ?? body
    const headers = baseHeaders(payload.byteLength, gz !== undefined)
    return new Response(method === 'HEAD' ? null : new Uint8Array(payload), { status: 200, headers })
  }
}
