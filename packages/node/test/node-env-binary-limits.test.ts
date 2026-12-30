import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { test } from 'vitest';
import { waitFor } from '@helmx/test-kit';
import { assertRpcErr, openEnvRpcServer, rpcValue } from './helpers/node-cli-helpers.js';

const LIMIT = 64 * 1024 * 1024;

test('binary reader, write/append (base64 & UTF-8), and read enforce 64 MiB transfer limit & exact boundary write', async (t) => {
  const { dir, server } = openEnvRpcServer(t, 'b64-limit-');
  await fs.writeFile(path.join(dir, 'small.bin'), Buffer.from([1, 2, 3]));
  const handle = await rpcValue(server.envOpenBinaryReader({ path: 'small.bin' }));
  const read = (length: number) => server.envBinaryReaderRead({ ...handle, offset: 0, length });
  assertRpcErr(await read(LIMIT + 1), 'invalid', /no greater than/);
  assert.equal((await read(LIMIT)).ok, true);
  assertRpcErr(await read(Number.NaN), 'invalid');

  const hugeB64 = 'A'.repeat(Math.ceil(LIMIT / 3) * 4 + 4);
  assertRpcErr(await server.envWriteFile({ path: 'big.bin', content: hugeB64, encoding: 'base64' }), 'invalid', /exceeds/);
  assert.equal(await fs.stat(path.join(dir, 'big.bin')).then(() => true, () => false), false);

  const bigUtf8 = '中'.repeat(Math.floor(LIMIT / 3) + 1);
  for (const method of ['envWriteFile', 'envAppendFile'] as const) {
    assertRpcErr(await server[method]({ path: 'big.txt', content: bigUtf8 }), 'invalid');
  }
  assert.equal(await fs.stat(path.join(dir, 'big.txt')).then(() => true, () => false), false);

  await fs.writeFile(path.join(dir, 'huge.bin'), Buffer.from([0]));
  await fs.truncate(path.join(dir, 'huge.bin'), LIMIT + 1);
  assertRpcErr(await server.envReadBinaryFile({ path: 'huge.bin' }), 'invalid', /transfer limit/);

  const encodedLen = Math.ceil(LIMIT / 3) * 4;
  const edge = await server.envWriteFile({ path: 'edge.bin', content: `${'A'.repeat(encodedLen - 2)}==`, encoding: 'base64' });
  assert.equal(edge.ok, true, edge.ok ? undefined : edge.error.message);
  assert.equal((await fs.stat(path.join(dir, 'edge.bin'))).size, LIMIT);
});

test('conditional binary writes check revision before payload and never replace a conflicting file', async (t) => {
  const { dir, server } = openEnvRpcServer(t, 'cas-wire-');
  const file = path.join(dir, 'data.bin');
  await fs.writeFile(file, '');
  const request = { path: 'data.bin', encoding: 'base64' as const, content: 'not base64', expectedSha256: 'bad' };
  assertRpcErr(await server.envWriteFileCas(request), 'invalid', /expectedSha256/);
  request.expectedSha256 = '0'.repeat(64);
  assertRpcErr(await server.envWriteFileCas(request), 'invalid', /base64/);
  request.content = 'AP8=';
  const conflict = await server.envWriteFileCas(request);
  assert.ok(conflict.ok && !conflict.value.written && conflict.value.actualSha256);
  assert.equal((await fs.stat(file)).size, 0);
  request.expectedSha256 = conflict.value.actualSha256;
  assert.deepEqual(await server.envWriteFileCas(request), { ok: true, value: { written: true } });
  assert.deepEqual(await fs.readFile(file), Buffer.from([0, 255]));
});

test('envReadTextFile enforces 64MiB cap; LRU envs, maxOpenReaders, and readerIdleTtlMs bounds hold', async (t) => {
  // A long idle TTL keeps the slot limit independent of scheduler latency on loaded runners; expiry is exercised separately.
  const { dir, server } = openEnvRpcServer(t, 'helmx-text-readers-bounds-', {
    maxCachedEnvs: 2,
    maxOpenReaders: 2,
    readerIdleTtlMs: 60_000,
  });

  await fs.writeFile(path.join(dir, 'huge.txt'), 'x');
  await fs.truncate(path.join(dir, 'huge.txt'), LIMIT + 1);
  assertRpcErr(await server.envReadTextFile({ path: 'huge.txt' }), 'invalid', /transfer limit/);

  for (const sub of ['c1', 'c2', 'c3', 'c4']) {
    const subDir = path.join(dir, sub);
    await fs.mkdir(subDir, { recursive: true });
    await fs.writeFile(path.join(subDir, 'f.txt'), sub);
    const read = await server.envReadTextFile({ path: 'f.txt', cwd: subDir });
    assert.equal(read.ok && read.value, sub);
  }

  await fs.writeFile(path.join(dir, 'lines.txt'), 'l1\nl2\n');
  const open = () => server.envOpenTextLineReader({ path: 'lines.txt' });
  await Promise.all([rpcValue(open()), rpcValue(open())]);
  assertRpcErr(await open(), 'invalid', /Too many open readers/);

  const { dir: idleDir, server: idleServer } = openEnvRpcServer(t, 'helmx-text-readers-idle-', { readerIdleTtlMs: 30 });
  await fs.writeFile(path.join(idleDir, 'lines.txt'), 'l1\nl2\n');
  const openIdle = () => idleServer.envOpenTextLineReader({ path: 'lines.txt' });
  await rpcValue(openIdle());
  await waitFor(() => idleServer.getOpenReaderCount() === 0, { message: 'idle readers expired' });
  const next = await rpcValue(openIdle());
  await rpcValue(idleServer.envTextReaderClose(next));
});


test('scoped reads resolve in-directory links, enforce an unchanged root, and apply the byte and binary limits on the node', async (t) => {
  const { dir, server } = openEnvRpcServer(t, 'scoped-read-');
  const root = path.join(await fs.realpath(dir), 'scope');
  const inside = path.join(root, 'content');
  const outside = path.join(path.dirname(root), 'outside');
  const withinLink = path.join(root, 'within');
  const outsideLink = path.join(root, 'external');
  const rootLink = path.join(path.dirname(root), 'scope-alias');
  await fs.mkdir(inside, { recursive: true });
  await fs.mkdir(outside);
  await fs.symlink(inside, withinLink, 'junction');
  await fs.symlink(outside, outsideLink, 'junction');
  await fs.symlink(root, rootLink, 'junction');
  await fs.writeFile(path.join(inside, 'file'), '﻿body');
  await fs.writeFile(path.join(inside, 'binary'), Buffer.from([0, 1, 2]));
  await fs.writeFile(path.join(outside, 'file'), 'outside');
  const options = { withinDir: root, requireCanonicalRoot: true, maxBytes: 32 };
  const read = (file: string, extra: Partial<typeof options> & { rejectSymlinks?: boolean; rejectBinary?: boolean } = {}) =>
    server.envReadScopedFile({ path: file, ...options, ...extra });
  const refused = { ok: true, value: { kind: 'refused', failure: { stage: 'outside_dir' } } };
  assert.deepEqual(await read(path.join(withinLink, 'file')), { ok: true, value: { kind: 'content', text: 'body' } });
  assert.deepEqual(await read(path.join(withinLink, 'file'), { rejectSymlinks: true }), refused);
  assert.deepEqual(await read(path.join(outsideLink, 'file')), refused);
  assert.deepEqual(await read(path.join(rootLink, 'content', 'file'), { withinDir: rootLink }), refused);
  assert.deepEqual(await read(path.join(inside, 'file'), { maxBytes: 4 }), { ok: true, value: { kind: 'refused', failure: { stage: 'size_exceeded', size: 7, maxBytes: 4 } } });
  assert.deepEqual(await read(path.join(inside, 'binary'), { rejectBinary: true }), { ok: true, value: { kind: 'refused', failure: { stage: 'binary_file', size: 3 } } });
  assertRpcErr(await read(path.join(inside, 'file'), { maxBytes: LIMIT + 1 }), 'invalid');
});
