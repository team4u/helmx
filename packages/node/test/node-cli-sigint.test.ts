// @test-isolation: process
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { test } from 'vitest';
import { sanitizedHostEnv, useTempDir } from '@helmx/test-kit/node';
import { bindIdentityFromJoinToken } from '../src/daemon/index.js';
import { runNodeCli } from '../src/cli.js';
import { startFixtureControl } from './helpers/fixture-control.js';
import { openTokenHub, waitFor } from './helpers/node-cli-helpers.js';

test('connect foreground prints connecting before registration, ready state after, and exits cleanly on Ctrl+C', async (t) => {
  if (process.platform === 'win32') t.skip('Windows self-SIGINT terminates the process (no SIGINT event); Ctrl+C handler needs a real console signal');
  const dir = useTempDir(t, 'helmx-review-connect-');
  const hub = await openTokenHub(t, { expectedToken: 'rev-conn:s' });
  const outputs: string[] = [];
  let out = '', err = '';
  const code = await runNodeCli(['connect', hub.url, '--token', 'rev-conn:s', '--data-dir', dir], {
    env: sanitizedHostEnv(),
    out: (text) => {
      out += text;
      outputs.push(text);
      if (text.includes('registered')) setTimeout(() => process.kill(process.pid, 'SIGINT'), 50);
    },
    err: (text) => { err += text; },
  });
  assert.equal(code, 0, `${err}\n${out}`);
  assert.match(outputs[0] ?? '', /connecting/, 'first line must say connecting rather than connected');
  assert.ok(outputs.some((text) => text.includes('registered and ready')));
  assert.ok(!outputs.some((text) => text.includes('connected ')), 'must not print bogus connected status');
});

test('launcher shutdown awaits slow stop replies (>200ms) before returning', async (t) => {
  if (process.platform === 'win32') t.skip('POSIX self-SIGTERM delivery; Windows kill() terminates the process without a signal event');
  const dir = useTempDir(t, 'helmx-handoff-slowstop-');
  await bindIdentityFromJoinToken(dir, 'slow-stop:s', 'http://127.0.0.1:1');
  const SLOW_MS = 700;
  let control: Awaited<ReturnType<typeof startFixtureControl>> | undefined;
  t.onTestFinished(() => control?.close());

  let stdout = '';
  const launcherPromise = runNodeCli(['start', '--data-dir', dir], {
    env: sanitizedHostEnv(),
    launcherPollMs: 50,
    out: (text) => (stdout += text),
    isAlive: (pid) => pid === process.pid && !(control?.stopped() ?? false),
    spawnDaemon: async (options) => {
      control = await startFixtureControl({
        dataDir: dir,
        instanceId: options.instanceId,
        endpointOverride: options.endpoint,
        slowStopMs: SLOW_MS,
      });
      return { pid: process.pid, readyState: 'registered', logPath: path.join(dir, 'node.log') };
    },
  });

  await waitFor(() => stdout.includes('launcher'), 15_000, 'launcher startup message', 50);
  await new Promise((resolve) => setTimeout(resolve, 50));
  const sigtermAt = Date.now();
  process.kill(process.pid, 'SIGTERM');
  const code = await launcherPromise;
  const elapsed = Date.now() - sigtermAt;

  assert.ok(control?.stopped(), 'fixture must have replied to stop');
  assert.ok(elapsed >= SLOW_MS - 200, `launcher exited before slow stop settled (${elapsed}ms < ${SLOW_MS - 200}ms)`);
  assert.equal(code, 0);
  assert.equal(await fs.stat(path.join(dir, 'node.pid')).then(() => true, () => false), false, 'pid file should be CAS-cleaned');
});
