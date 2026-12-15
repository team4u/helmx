/** Tarball security tests for `unpackPayloadTarball`. */
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { test } from 'vitest';
import { useTempDir } from '@helmx/test-kit/node';
import { unpackPayloadTarball } from '@helmx/env-io/hub-payload';
import { FAKE_PKG, fixtureTarballPacker, writeFakePayload } from './fixtures.js';

function ustarHeader(name: string, typeFlag: string, options?: { linkname?: string; size?: number }): Buffer {
  const b = Buffer.alloc(512, 0);
  b.write(name.slice(0, 100), 0, 'utf8'); b.write('0000644\0', 100, 8, 'utf8');
  b.write('0000000\0', 108, 8, 'utf8'); b.write('0000000\0', 116, 8, 'utf8');
  b.write(`${(options?.size ?? 0).toString(8).padStart(11, '0')}\0`, 124, 12, 'utf8');
  b.write('00000000000\0', 136, 12, 'utf8'); b.write('        ', 148, 8, 'utf8'); b.write(typeFlag, 156, 1, 'utf8');
  if (options?.linkname !== undefined) b.write(options.linkname.slice(0, 100), 157, 100, 'utf8');
  b.write('ustar\0', 257, 6, 'utf8'); b.write('00', 263, 2, 'utf8');
  let sum = 0; for (const byte of b) sum += byte;
  b.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'utf8');
  return b;
}

const rawTar = (members: Buffer[]) => Buffer.concat([...members, Buffer.alloc(1024, 0)]);
const fileMember = (name: string, content = 'x'): Buffer[] => [
  ustarHeader(name, '0', { size: 512 }),
  Buffer.concat([Buffer.from(content, 'utf8'), Buffer.alloc(512, 0)]).subarray(0, 512),
];

test('a well-formed package/ archive unpacks to the destination root with the prefix stripped', async (t) => {
  const root = useTempDir(t, 'helmx-launcher-untar-');
  const tgz = await fixtureTarballPacker()(await writeFakePayload({ dir: path.join(root, 'payload'), pkgName: FAKE_PKG, version: '1.0.0' }));
  const dest = path.join(root, 'dest');
  await fsp.mkdir(dest, { recursive: true });
  await unpackPayloadTarball(tgz, dest);
  for (const f of ['package.json', 'start.mjs', 'manifest.json']) assert.ok(existsSync(path.join(dest, f)));
  assert.equal(JSON.parse(readFileSync(path.join(dest, 'package.json'), 'utf8')).name, FAKE_PKG);
});

test('unpack rejects hostile members, empty/dir-only archives, and missing package.json', async (t) => {
  const root = useTempDir(t, 'helmx-launcher-untarevil-');
  const dest = path.join(root, 'dest');
  const good = fileMember('package/package.json', '{}');
  for (const [name, members, message] of [
    ['symlink.tar', [...good, ustarHeader('package/evil-link', '2', { linkname: '/etc/passwd' })], /type SymbolicLink; only regular files and directories are allowed/],
    ['hardlink.tar', [...good, ustarHeader('package/evil-hard', '1', { linkname: 'package.json' })], /type Link; only regular files and directories are allowed/],
    ['escape.tar', [...good, ...fileMember('../escape.txt')], /entry "..\/escape\.txt" is outside the package\/ root/],
    ['absolute.tar', [...good, ...fileMember('/abs/file.txt')], /entry "\/abs\/file\.txt" is outside the package\/ root/],
    ['foreign-root.tar', [...good, ...fileMember('notpackage/file.txt')], /entry "notpackage\/file\.txt" is outside the package\/ root/],
    ['backslash.tar', [...good, ...fileMember('package/back\\slash.txt')], /entry "package\/back\\slash\.txt" contains a backslash/],
    ['dotdot-inside.tar', [...good, ...fileMember('package/sub/../../evil.txt')], /contains a forbidden path segment/],
    ['empty.tar', [], /refused|contains no entries/],
    ['dirs-only.tar', [ustarHeader('package/', '5'), ustarHeader('package/sub/', '5')], /contains no regular files/],
    ['no-package-json.tar', [...fileMember('package/start.mjs')], /has no package\/package\.json member/],
  ] as Array<[string, Buffer[], RegExp]>) {
    await fsp.rm(dest, { recursive: true, force: true });
    await fsp.mkdir(dest, { recursive: true });
    const file = path.join(root, name);
    await fsp.writeFile(file, rawTar(members));
    await assert.rejects(unpackPayloadTarball(file, dest), message, name);
  }
});

test('unpack refuses corrupt archives instead of partial extraction', async (t) => {
  const root = useTempDir(t, 'helmx-launcher-untarcorrupt-');
  const dest = path.join(root, 'dest');
  await fsp.mkdir(dest, { recursive: true });

  const garbage = path.join(root, 'garbage.tgz');
  await fsp.writeFile(garbage, Buffer.from('this is not a tarball at all, not even gzip\n'));
  await assert.rejects(unpackPayloadTarball(garbage, dest), /refused|unreadable/);

  const tgz = await fixtureTarballPacker()(await writeFakePayload({ dir: path.join(root, 'payload'), pkgName: FAKE_PKG, version: '1.0.0' }));
  const bytes = Buffer.from(await fsp.readFile(tgz));
  bytes[bytes.length - 200] = (bytes[bytes.length - 200] ?? 0) ^ 0xff;
  const flipped = path.join(root, 'flipped.tgz');
  await fsp.writeFile(flipped, bytes);
  const before = await fsp.readdir(dest);
  await assert.rejects(unpackPayloadTarball(flipped, dest), /refused|unreadable|failed to extract/);
  assert.deepEqual(await fsp.readdir(dest), before);
});
