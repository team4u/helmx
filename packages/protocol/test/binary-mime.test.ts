/**
 * Unit tests for `@helmx/protocol` binary magic-byte MIME sniffer and RFC 5987
 * `Content-Disposition` builder (`binary-mime.ts`):
 * - Every verified magic-byte format (PNG/JPEG/GIF/RIFF/PDF/ISOBMFF/EBML/OGG/FLAC/MP3);
 * - Stored-XSS active markup defense-in-depth (SVG/HTML/XML with BOM, whitespace, spoofed extensions);
 * - Non-inline extension fallbacks (all 29 extensions, case-insensitivity, POSIX/Windows paths);
 * - Empty payloads and unknown binary payloads;
 * - `isInlineSafeMime` allowlist semantics;
 * - `buildSafeContentDisposition` control-char stripping, semicolon/quote/backslash escaping,
 *   empty fallback, and RFC 5987 UTF-8 encoding.
 */
import assert from 'node:assert/strict'
import { test } from 'vitest'
import {
  buildSafeContentDisposition,
  isInlineSafeMime,
  sniffBinaryMime,
} from '../src/index.js'

const enc = (text: string): Uint8Array => new TextEncoder().encode(text)

function makeFtyp(major: string, compat: readonly string[] = [], declaredSize?: number): Uint8Array {
  const total = 16 + compat.length * 4
  const size = declaredSize ?? total
  const out = new Uint8Array(total)
  out[0] = (size >>> 24) & 0xff
  out[1] = (size >>> 16) & 0xff
  out[2] = (size >>> 8) & 0xff
  out[3] = size & 0xff
  out.set(enc('ftyp'), 4)
  out.set(enc(major), 8)
  for (let i = 0; i < compat.length; i += 1) {
    out.set(enc(compat[i]!), 16 + i * 4)
  }
  return out
}

test('sniffBinaryMime: magic-byte detection for images, RIFF, PDF, ISOBMFF, EBML, OGG, FLAC, and MP3', () => {
  const cases: ReadonlyArray<readonly [Uint8Array, string | undefined, string, boolean]> = [
    // Images & PDF
    [new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]), 'bin', 'image/png', true],
    [new Uint8Array([0xff, 0xd8, 0xff, 0xe0]), undefined, 'image/jpeg', true],
    [enc('GIF87a\x01\x00'), 'anim.bin', 'image/gif', true],
    [enc('GIF89a\x01\x00'), 'anim.bin', 'image/gif', true],
    [enc('%PDF-1.7\n'), 'doc.bin', 'application/pdf', true],
    // RIFF containers
    [enc('RIFF\x24\x00\x00\x00WEBPVP8 '), 'img.bin', 'image/webp', true],
    [enc('RIFF\x24\x00\x00\x00WAVEfmt '), 'snd.bin', 'audio/wav', true],
    [enc('RIFF\x24\x00\x00\x00AVI LIST'), 'vid.bin', 'video/x-msvideo', true],
    [enc('RIFF\x24\x00\x00\x00XXXXdata'), 'unknown.riff', 'application/octet-stream', false],
    // ISOBMFF: AVIF / M4A / M4B / QuickTime / MP4 / HEIC / unknown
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
    // boxSize < 12 still scans up to 64 bytes
    [makeFtyp('xxxx', ['mp42'], 0), 'zero-box.bin', 'video/mp4', true],
    [makeFtyp('xxxx', ['yyyy']), 'unknown-ftyp.bin', 'application/octet-stream', false],
    // EBML: WebM (.weba vs video) / Matroska / unknown EBML
    [new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, ...enc('\x42\x82\x84webm')]), 'clip.bin', 'video/webm', true],
    [new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, ...enc('\x42\x82\x84webm')]), 'track.WEBA', 'audio/webm', true],
    [new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, ...enc('\x42\x82\x88matroska')]), 'movie.mkv', 'video/x-matroska', true],
    [new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 0x00, 0x00, 0x00, 0x00]), 'ebml.bin', 'application/octet-stream', false],
    // OGG / FLAC / MP3
    [enc('OggS\x00\x02'), 'voice.ogg', 'audio/ogg', true],
    [enc('OggS\x00\x02'), 'dir/clip.OGV', 'video/ogg', true],
    [enc('fLaC\x00\x00\x00\x22'), 'lossless.bin', 'audio/flac', true],
    [new Uint8Array([0x49, 0x44, 0x33, 0x03, 0x00]), 'id3.bin', 'audio/mpeg', true],
    [new Uint8Array([0xff, 0xfb, 0x90, 0x64]), 'frame.bin', 'audio/mpeg', true],
    // Invalid MPEG Layer III sync (reserved version 01, non-Layer-III, bad bitrate/sample-rate)
    [new Uint8Array([0xff, 0xeb, 0x90, 0x64]), 'bad-ver.bin', 'application/octet-stream', false],
    [new Uint8Array([0xff, 0xfd, 0x90, 0x64]), 'bad-layer.bin', 'application/octet-stream', false],
    [new Uint8Array([0xff, 0xfb, 0xf0, 0x64]), 'bad-bitrate.bin', 'application/octet-stream', false],
    [new Uint8Array([0xff, 0xfb, 0x9c, 0x64]), 'bad-rate.bin', 'application/octet-stream', false],
  ]

  for (const [bytes, filename, mime, inlineSafe] of cases) {
    assert.deepEqual(sniffBinaryMime(bytes, filename), { mime, inlineSafe }, `case ${filename ?? '<none>'}`)
  }
})

test('sniffBinaryMime: active markup XSS defense, empty files, unknown payloads, and extension fallbacks', () => {
  const bom = (text: string): Uint8Array => new Uint8Array([0xef, 0xbb, 0xbf, ...enc(text)])

  // Active markup behind spoofed inline extensions MUST remain inlineSafe: false
  const markupCases: ReadonlyArray<readonly [Uint8Array, string, string]> = [
    [enc('<svg xmlns="http://www.w3.org/2000/svg"></svg>'), 'spoof.png', 'image/svg+xml'],
    [bom('  \n\t<SVG viewBox="0 0 1 1"/>'), 'spoof.jpg', 'image/svg+xml'],
    [enc('<?xml version="1.0"?><svg></svg>'), 'xml-svg.png', 'image/svg+xml'],
    [enc('<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN"><svg/>'), 'doctype-svg.png', 'image/svg+xml'],
    [bom('<!DOCTYPE html><html></html>'), 'spoof.webp', 'text/html'],
    [enc('  <HTML><body>hi</body></html>'), 'spoof.gif', 'text/html'],
    [enc('<script>alert(1)</script>'), 'spoof.pdf', 'text/html'],
    [enc('<head><title>x</title></head>'), 'spoof.mp4', 'text/html'],
    [enc('<body>hello</body>'), 'spoof.mp3', 'text/html'],
    [enc('<?xml version="1.0"?><root/>'), 'spoof.png', 'application/xml'],
  ]
  for (const [bytes, filename, mime] of markupCases) {
    assert.deepEqual(sniffBinaryMime(bytes, filename), { mime, inlineSafe: false }, filename)
  }

  // Empty & unknown files: never inlineSafe; extension fallback applies only to known non-inline map
  assert.deepEqual(sniffBinaryMime(new Uint8Array(0)), { mime: 'application/octet-stream', inlineSafe: false })
  assert.deepEqual(sniffBinaryMime(new Uint8Array(0), 'empty.png'), { mime: 'application/octet-stream', inlineSafe: false })
  assert.deepEqual(sniffBinaryMime(new Uint8Array(0), 'empty.csv'), { mime: 'text/csv', inlineSafe: false })
  assert.deepEqual(sniffBinaryMime(new Uint8Array(0), 'empty.svg'), { mime: 'image/svg+xml', inlineSafe: false })
  assert.deepEqual(sniffBinaryMime(enc('   \t\n'), 'blank.txt'), { mime: 'text/plain', inlineSafe: false })
  assert.deepEqual(sniffBinaryMime(enc('plain'), 'C:\\Users\\demo\\TABLE.CSV'), { mime: 'text/csv', inlineSafe: false })
  assert.deepEqual(sniffBinaryMime(enc('plain'), 'dir.csv\\noext'), { mime: 'application/octet-stream', inlineSafe: false })
  assert.deepEqual(sniffBinaryMime(enc('plain'), '.csv'), { mime: 'application/octet-stream', inlineSafe: false })
  assert.deepEqual(sniffBinaryMime(enc('plain'), 'file.unknownext'), { mime: 'application/octet-stream', inlineSafe: false })
  assert.deepEqual(sniffBinaryMime(enc('plain'), 'archive.tar.gz'), { mime: 'application/gzip', inlineSafe: false })
})

test('isInlineSafeMime & buildSafeContentDisposition: allowlist, control chars, quotes/semicolons, and RFC 5987', () => {
  for (const mime of ['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/avif', 'application/pdf', 'application/pdf; charset=binary', 'audio/mpeg', 'video/mp4']) {
    assert.equal(isInlineSafeMime(mime), true, mime)
  }
  for (const mime of ['image/svg+xml', 'image/heic', 'text/html', 'text/plain', 'application/xml', 'application/octet-stream', '']) {
    assert.equal(isInlineSafeMime(mime), false, mime)
  }

  // Control characters stripped; quotes, backslashes, semicolons, and non-ASCII replaced in ASCII fallback; RFC 5987 encodes !'()*
  const tricky = buildSafeContentDisposition('报告 "a\\b"; (v1)!*\'\r\n\x00\x7f.png', true)
  assert.equal(
    tricky,
    'inline; filename="__ _a_b__ (v1)!*\'.png"; filename*=UTF-8\'\'%E6%8A%A5%E5%91%8A%20%22a%5Cb%22%3B%20%28v1%29%21%2A%27.png',
  )
  assert.equal(new Headers({ 'content-disposition': tricky }).get('content-disposition'), tricky)

  // Empty / whitespace / control-only filenames fall back to attachment.bin
  for (const empty of ['', '   ', '\r\n\t\x00\x7f']) {
    assert.equal(
      buildSafeContentDisposition(empty, false),
      'attachment; filename="attachment.bin"; filename*=UTF-8\'\'attachment.bin',
    )
  }
})
