/**
 * Browser asset contracts that can be verified without mounting the app.
 */
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'vitest'
import { fileURLToPath } from 'node:url'

const WEB_ROOT = fileURLToPath(new URL('..', import.meta.url))
const WEB_PUBLIC = join(WEB_ROOT, 'public')
const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

function readPngDimensions(filePath: string): { width: number; height: number } {
  const bytes = readFileSync(filePath)
  assert.ok(bytes.length >= 24 && bytes.subarray(0, 8).equals(PNG_SIG), `${filePath} 无效 PNG 头`)
  assert.equal(bytes.subarray(12, 16).toString('ascii'), 'IHDR', `${filePath} 首块必须为 IHDR`)
  return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) }
}

test('index.html 与 favicon.svg：移动端 viewport 安全区与明暗自适应图标契约', () => {
  const indexHtml = readFileSync(join(WEB_ROOT, 'index.html'), 'utf8')
  const faviconSvg = readFileSync(join(WEB_ROOT, 'public/favicon.svg'), 'utf8')
  for (const re of [
    /<meta\s+name=["']viewport["']\s+content=["'][^"']*viewport-fit=cover[^"']*["']\s*\/?>/i,
    /<meta\s+name=["']viewport["']\s+content=["'][^"']*maximum-scale=1\.0[^"']*["']\s*\/?>/i,
    /<meta\s+name=["']viewport["']\s+content=["'][^"']*interactive-widget=resizes-content[^"']*["']\s*\/?>/i,
    /<link\s+rel=["']icon["']\s+type=["']image\/svg\+xml["']\s+href=["']\/favicon\.svg["']\s*\/?>/i,
    /<meta\s+name=["']theme-color["'][^>]*prefers-color-scheme:\s*light/i,
    /<meta\s+name=["']theme-color["'][^>]*prefers-color-scheme:\s*dark/i,
  ]) assert.match(indexHtml, re)
  assert.doesNotMatch(indexHtml, /user-scalable=no/, 'viewport must not disable user scaling')
  assert.match(faviconSvg, /@media\s*\(\s*prefers-color-scheme:\s*dark\s*\)/)
})

test('PWA 清单与 HTML 元数据：manifest（桌面沉浸式标题栏）、apple-touch-icon 及移动宿主声明契约', () => {
  const indexHtml = readFileSync(join(WEB_ROOT, 'index.html'), 'utf8')
  for (const re of [
    /<link\s+rel=["']manifest["']\s+href=["']\/manifest\.webmanifest["']\s*\/?>/i,
    /<link\s+rel=["']apple-touch-icon["'][^>]*href=["']\/apple-touch-icon\.png["'][^>]*\/?>/i,
    /<meta\s+name=["']mobile-web-app-capable["']\s+content=["']yes["']\s*\/?>/i,
    /<meta\s+name=["']apple-mobile-web-app-capable["']\s+content=["']yes["']\s*\/?>/i,
    /<meta\s+name=["']apple-mobile-web-app-status-bar-style["']\s+content=["'][^"']+["']\s*\/?>/i,
    /<meta\s+name=["']apple-mobile-web-app-title["']\s+content=["']Helmx["']\s*\/?>/i,
  ]) assert.match(indexHtml, re)

  const manifest = JSON.parse(readFileSync(join(WEB_PUBLIC, 'manifest.webmanifest'), 'utf8')) as {
    icons: Array<{ src: string; sizes: string; type: string; purpose?: string }>
  } & Record<string, unknown>
  const { icons, ...meta } = manifest
  assert.deepEqual(meta, {
    id: '/', name: 'Helmx', short_name: 'Helmx', description: 'Helmx 主控台',
    start_url: '/', scope: '/', display: 'standalone', display_override: ['window-controls-overlay', 'standalone'], orientation: 'any',
    background_color: '#f4f4f6', theme_color: '#1a1a1e',
  })
  assert.deepEqual(
    icons.map(({ src, sizes, type, purpose }) => ({ src, sizes, type, purpose })),
    [
      { src: '/icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
      { src: '/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
      { src: '/icon-maskable-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
    ],
  )
  for (const icon of icons) {
    const absPath = join(WEB_PUBLIC, icon.src.slice(1))
    assert.ok(existsSync(absPath), `缺少 manifest 引用的图标文件: ${absPath}`)
    const [, w, h] = /^(\d+)x(\d+)$/.exec(icon.sizes)!
    assert.deepEqual(readPngDimensions(absPath), { width: Number(w), height: Number(h) }, icon.src)
  }
  assert.deepEqual(readPngDimensions(join(WEB_PUBLIC, 'apple-touch-icon.png')), { width: 180, height: 180 })
  assert.deepEqual(readPngDimensions(join(WEB_PUBLIC, 'notification-badge-96.png')), { width: 96, height: 96 })
})

test('public/sw.js 零缓存不变量：包含 notificationclick，绝无 fetch 监听与 caches/CacheStorage', () => {
  const swPath = join(WEB_PUBLIC, 'sw.js')
  assert.ok(existsSync(swPath), '缺少 packages/web/public/sw.js')
  const swSource = readFileSync(swPath, 'utf8')
  for (const re of [/skipWaiting/, /clients\.claim/, /notificationclick/, /helmx:notification-click/, /openWindow/]) {
    assert.match(swSource, re)
  }
  for (const re of [/\bfetch\b/, /\bcaches\b/, /CacheStorage/]) {
    assert.doesNotMatch(swSource, re, `public/sw.js 严禁触碰 ${re.source}`)
  }
})
