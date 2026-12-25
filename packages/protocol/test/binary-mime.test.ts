import assert from 'node:assert/strict'
import { test } from 'vitest'
import { buildSafeContentDisposition, isInlineSafeMime, sniffBinaryMime } from '../src/index.js'

const enc = (text: string): Uint8Array => new TextEncoder().encode(text)
const bom = (text: string): Uint8Array => new Uint8Array([0xef, 0xbb, 0xbf, ...enc(text)])
const u8 = (...bytes: number[]): Uint8Array => new Uint8Array(bytes)

function makeFtyp(major: string, compat: readonly string[] = [], declaredSize?: number): Uint8Array {
  const total = 16 + compat.length * 4
  const size = declaredSize ?? total
  const out = new Uint8Array(total)
  out.set([(size >>> 24) & 0xff, (size >>> 16) & 0xff, (size >>> 8) & 0xff, size & 0xff], 0)
  out.set(enc('ftyp'), 4)
  out.set(enc(major), 8)
  compat.forEach((c, i) => out.set(enc(c), 16 + i * 4))
  return out
}

test('sniffBinaryMime: magic-byte detection across images, RIFF, PDF, ISOBMFF, EBML, OGG, FLAC, and MP3', () => {
  const ebml = (tail: Uint8Array | string) => new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, ...(typeof tail === 'string' ? enc(tail) : tail)])
  const cases: ReadonlyArray<readonly [Uint8Array, string | undefined, string, boolean]> = [
    [u8(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00), 'bin', 'image/png', true],
    [u8(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00), 'pic.bin', 'image/png', true],
    [u8(0xff, 0xd8, 0xff, 0xe0), undefined, 'image/jpeg', true],
    [u8(0xff, 0xd8, 0xff, 0xe0), 'photo.jpg', 'image/jpeg', true],
    [enc('GIF89a...'), 'anim.gif', 'image/gif', true],
    [enc('RIFF1234WEBP....'), 'img.webp', 'image/webp', true],
    [enc('%PDF-1.7\n'), 'doc.pdf', 'application/pdf', true],
    [enc('GIF87a\x01\x00'), 'anim.bin', 'image/gif', true],
    [enc('GIF89a\x01\x00'), 'anim.bin', 'image/gif', true],
    [enc('%PDF-1.7\n'), 'doc.bin', 'application/pdf', true],
    [enc('RIFF\x24\x00\x00\x00WEBPVP8 '), 'img.bin', 'image/webp', true],
    [enc('RIFF\x24\x00\x00\x00WAVEfmt '), 'snd.bin', 'audio/wav', true],
    [enc('RIFF\x24\x00\x00\x00AVI LIST'), 'vid.bin', 'video/x-msvideo', true],
    [enc('RIFF\x24\x00\x00\x00XXXXdata'), 'unknown.riff', 'application/octet-stream', false],
    [makeFtyp('avif'), 'a.bin', 'image/avif', true],
    [makeFtyp('mif1', ['avis']), 'b.bin', 'image/avif', true],
    [makeFtyp('M4A '), 'a.bin', 'audio/mp4', true],
    [makeFtyp('M4B '), 'b.bin', 'audio/mp4', true],
    [makeFtyp('qt  '), 'mov.bin', 'video/quicktime', true],
    [makeFtyp('isom', ['iso2', 'mp41']), 'v.bin', 'video/mp4', true],
    [makeFtyp('mp42'), 'v2.bin', 'video/mp4', true],
    [makeFtyp('3gp5'), 'v3.bin', 'video/mp4', true],
    [makeFtyp('heic'), 'h1.bin', 'image/heic', false],
    [makeFtyp('heix'), 'h2.bin', 'image/heic', false],
    [makeFtyp('mif1', ['heic']), 'h3.bin', 'image/heic', false],
    [makeFtyp('xxxx', ['mp42'], 0), 'zero-box.bin', 'video/mp4', true],
    [makeFtyp('xxxx', ['yyyy']), 'unknown-ftyp.bin', 'application/octet-stream', false],
    [ebml('\x42\x82\x84webm'), 'clip.bin', 'video/webm', true],
    [ebml('\x42\x82\x84webm'), 'track.WEBA', 'audio/webm', true],
    [ebml('\x42\x82\x88matroska'), 'movie.mkv', 'video/x-matroska', true],
    [ebml(u8(0, 0, 0, 0)), 'ebml.bin', 'application/octet-stream', false],
    [enc('OggS\x00\x02'), 'voice.ogg', 'audio/ogg', true],
    [enc('OggS\x00\x02'), 'dir/clip.OGV', 'video/ogg', true],
    [enc('fLaC\x00\x00\x00\x22'), 'lossless.bin', 'audio/flac', true],
    [u8(0x49, 0x44, 0x33, 0x03, 0x00), 'id3.bin', 'audio/mpeg', true],
    [u8(0xff, 0xfb, 0x90, 0x64), 'frame.bin', 'audio/mpeg', true],
    [u8(0xff, 0xeb, 0x90, 0x64), 'bad-ver.bin', 'application/octet-stream', false],
    [u8(0xff, 0xfd, 0x90, 0x64), 'bad-layer.bin', 'application/octet-stream', false],
    [u8(0xff, 0xfb, 0xf0, 0x64), 'bad-bitrate.bin', 'application/octet-stream', false],
    [u8(0xff, 0xfb, 0x9c, 0x64), 'bad-rate.bin', 'application/octet-stream', false],
  ]
  for (const [bytes, filename, mime, inlineSafe] of cases) {
    assert.deepEqual(sniffBinaryMime(bytes, filename), { mime, inlineSafe }, filename ?? '<none>')
  }
})

test('sniffBinaryMime: active markup XSS defense, empty/unknown payloads, and extension fallbacks', () => {
  const nonInlineCases: ReadonlyArray<readonly [Uint8Array, string | undefined, string]> = [
    [enc('<svg xmlns="http://www.w3.org/2000/svg"></svg>'), 'spoof.png', 'image/svg+xml'],
    [bom('  \n\t<SVG viewBox="0 0 1 1"/>'), 'spoof.jpg', 'image/svg+xml'],
    [enc('<?xml version="1.0"?><svg></svg>'), 'xml-svg.png', 'image/svg+xml'],
    [enc('<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN"><svg/>'), 'doctype-svg.png', 'image/svg+xml'],
    [bom('<!DOCTYPE html><script>alert(1)</script>'), 'disguised.jpg', 'text/html'],
    [enc('not-a-png'), 'fake.png', 'application/octet-stream'],
    [enc('a,b\n1,2'), 'table.csv', 'text/csv'],
    [bom('<!DOCTYPE html><html></html>'), 'spoof.webp', 'text/html'],
    [enc('  <HTML><body>hi</body></html>'), 'spoof.gif', 'text/html'],
    [enc('<script>alert(1)</script>'), 'spoof.pdf', 'text/html'],
    [enc('<head><title>x</title></head>'), 'spoof.mp4', 'text/html'],
    [enc('<body>hello</body>'), 'spoof.mp3', 'text/html'],
    [enc('<?xml version="1.0"?><root/>'), 'spoof.png', 'application/xml'],
    [new Uint8Array(0), undefined, 'application/octet-stream'],
    [new Uint8Array(0), 'empty.png', 'application/octet-stream'],
    [new Uint8Array(0), 'empty.csv', 'text/csv'],
    [new Uint8Array(0), 'empty.svg', 'image/svg+xml'],
    [enc('   \t\n'), 'blank.txt', 'text/plain'],
    [enc('plain'), 'C:\\Users\\demo\\TABLE.CSV', 'text/csv'],
    [enc('plain'), 'dir.csv\\noext', 'application/octet-stream'],
    [enc('plain'), '.csv', 'application/octet-stream'],
    [enc('plain'), 'file.unknownext', 'application/octet-stream'],
    [enc('plain'), 'archive.tar.gz', 'application/gzip'],
  ]
  for (const [bytes, filename, mime] of nonInlineCases) {
    assert.deepEqual(sniffBinaryMime(bytes, filename), { mime, inlineSafe: false }, filename ?? '<none>')
  }
})

test('isInlineSafeMime & buildSafeContentDisposition: allowlist, escaping, fallbacks, and RFC 5987', () => {
  for (const mime of ['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/avif', 'application/pdf', 'application/pdf; charset=binary', 'audio/mpeg', 'video/mp4']) assert.equal(isInlineSafeMime(mime), true, mime)
  for (const mime of ['image/svg+xml', 'image/heic', 'text/html', 'text/plain', 'application/xml', 'application/octet-stream', '']) assert.equal(isInlineSafeMime(mime), false, mime)

  const header = buildSafeContentDisposition('报告 "final";\n.png', true)
  assert.ok(header.startsWith('inline; filename=') && header.includes("filename*=UTF-8''"))
  assert.equal(new Headers({ 'content-disposition': header }).get('content-disposition'), header)
  assert.ok(buildSafeContentDisposition('evil.svg', false).startsWith('attachment; filename="evil.svg"'))
  const tricky = buildSafeContentDisposition('报告 "a\\b"; (v1)!*\'\r\n\x00\x7f.png', true)
  assert.equal(tricky, 'inline; filename="__ _a_b__ (v1)!*\'.png"; filename*=UTF-8\'\'%E6%8A%A5%E5%91%8A%20%22a%5Cb%22%3B%20%28v1%29%21%2A%27.png')
  assert.equal(new Headers({ 'content-disposition': tricky }).get('content-disposition'), tricky)
  for (const empty of ['', '   ', '\r\n\t\x00\x7f']) {
    assert.equal(buildSafeContentDisposition(empty, false), 'attachment; filename="attachment.bin"; filename*=UTF-8\'\'attachment.bin')
  }
})
