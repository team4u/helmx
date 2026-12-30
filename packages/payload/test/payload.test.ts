/**
 * @helmx/payload integration tests: assembly, npm pack, isolated installs, and launch entries
 * for Hub payload (dist/), CLI bundle (dist-cli/), and Node daemon (dist-node/).
 * Reuse the workspace build and verify the local fingerprint hit.
 */
import { test, type TestContext } from 'vitest';
import assert from 'node:assert/strict';
import { cpSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import { DatabaseSync } from 'node:sqlite';
import { deleteCurrentRelease, HUB_DATA_FORMATS, readCurrentRelease, readHubControlRecord, readHubGeneration, writeCurrentRelease } from '@helmx/env-io';
import { writeUpdateReady } from '@helmx/env-io/hub-payload';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { createMermaidPlugin } from '@helmx/plugins/mermaid';
import type { createNotesPlugin } from '@helmx/plugins/notes';
import * as H from './helpers/artifact-harness.js';

const BUILD_TARGETS = [
  ['protocol', 180_000], ['env-io', 180_000], ['platform', 180_000], ['envfabric', 180_000],
  ['node', 240_000, 'cli.js'], ['plugin-build', 240_000], ['kernel', 240_000], ['hub-http', 180_000],
  ['plugins', 240_000], ['hub', 240_000, 'main.js'], ['web', 300_000, 'index.html'], ['cli', 120_000],
] as const;

const EXCLUDED_SERVER_DEPS = [
  '@helmx/ui', '@helmx/plugin-client', 'lucide-react', 'react', 'react-dom', 'react-markdown', 'remark-gfm',
  'ajv', 'mermaid', 'highlight.js', '@xterm/xterm', '@xterm/addon-fit', '@xterm/addon-search', '@xterm/addon-web-links', '@xterm/addon-webgl',
];

const EXPECTED_MANIFEST_KEYS = [
  'cli', 'cliPackageJson', 'launcher', 'hubDataCheck', 'changelog', 'rootPackageJson', 'updateHandoff', 'webIndex',
  ...['envFabric', 'envIo', 'hub', 'hubHttp', 'kernel', 'platform', 'pluginBuild', 'plugins', 'protocol']
    .flatMap(key => [key, `${key}Archive`, `${key}PackageJson`]),
].sort();

test('payload assembly: missing build artifacts are rebuilt on demand, then build.mjs succeeds', { timeout: 600_000 }, async () => {
  for (const [pkg, timeoutMs, entry = 'index.js'] of BUILD_TARGETS) {
    if (!existsSync(path.join(H.repoRoot, 'packages', pkg, 'dist', entry))) {
      await H.runCommand('pnpm', ['--filter', `@helmx/${pkg}`, 'run', 'build'], H.repoRoot, timeoutMs);
    }
  }
  H.tgzCache.clear();
  const manifestPath = path.join(H.stagingDir, 'manifest.json');
  const build = () => H.runCommand(process.execPath, [path.join(H.payloadPkgRoot, 'build.mjs')], H.repoRoot, 120_000);
  const before = existsSync(manifestPath) ? readFileSync(manifestPath, 'utf8') : undefined;
  const first = await build();
  const builtAt = H.readJson<H.PayloadManifest>(manifestPath).builtAt;
  assert.ok(builtAt);
  const cacheHit = /inputs & outputs unchanged .*skipping re-assembly/;
  if (cacheHit.test(first.stdout)) {
    assert.equal(readFileSync(manifestPath, 'utf8'), before);
  } else {
    // A fresh assembly or shared-cache restore still needs a local cache probe.
    assert.match((await build()).stdout, cacheHit);
    assert.equal(H.readJson<H.PayloadManifest>(manifestPath).builtAt, builtAt);
  }
});

test('payload publish package contract: the dist root package.json is a standalone npm pack/publish package', () => {
  const distPkg = H.readJson(path.join(H.stagingDir, 'package.json'));
  assert.deepEqual(
    { name: distPkg.name, type: distPkg.type, private: distPkg.private, repo: distPkg.repository.url, license: distPkg.license },
    { name: '@helmx/hub', type: 'module', private: undefined, repo: 'git+https://github.com/team4u/helmx.git', license: 'MIT' },
  );
  assert.deepEqual(
    distPkg.files.slice().sort(),
    ['CHANGELOG.md', 'LICENSE', 'THIRD_PARTY_NOTICES.md', 'cli', 'manifest.json', 'start.mjs', 'update-handoff.mjs', 'web', ...H.ARCHIVED_PKGS.map((p) => `${p}.tgz`)].sort(),
  );
  for (const dir of H.ARCHIVED_PKGS) assert.equal(distPkg.dependencies[`@helmx/${dir}`], `file:./${dir}.tgz`);
  for (const excluded of EXCLUDED_SERVER_DEPS) assert.equal(distPkg.dependencies[excluded], undefined, `server payload leaked ${excluded}`);

  const pluginsStagedPkg = JSON.parse(H.tarMemberBytes(path.join(H.stagingDir, 'plugins.tgz'), 'package/package.json').toString('utf-8'));
  for (const banned of ['mermaid', '@helmx/ui', '@helmx/plugin-client']) assert.equal(pluginsStagedPkg.dependencies?.[banned], undefined);
  assert.ok(Object.keys(pluginsStagedPkg.dependencies ?? {}).every((n) => !n.startsWith('@milkdown/') && !n.startsWith('@xterm/')));
  assert.ok(Object.keys(distPkg.dependencies).every((n) => !n.startsWith('@radix-ui/') && !n.startsWith('@milkdown/') && !n.startsWith('@xterm/')));

  const runtimeDeps = Object.fromEntries(H.ARCHIVED_PKGS.map((dir) => {
    const pkg = H.readJson(path.join(H.repoRoot, 'packages', dir, 'package.json'));
    return [dir, { ...pkg.dependencies, ...pkg.peerDependencies }];
  }));
  for (const [name, spec] of Object.entries<string>(distPkg.dependencies)) {
    if (name.startsWith('@helmx/')) continue;
    const owner = Object.keys(runtimeDeps).find((dir) => runtimeDeps[dir]![name] !== undefined);
    assert.ok(owner !== undefined, `root dependency ${name} outside runtime closure`);
    assert.match(spec, /^\d/, `external dependency ${name} must be exact, got ${spec}`);
    assert.equal(H.readJson(path.join(realpathSync(path.join(H.repoRoot, 'packages', owner, 'node_modules', name)), 'package.json')).version, spec);
  }
  assert.equal(H.readJson(path.join(H.payloadPkgRoot, 'package.json')).private, true);
});

test('payload manifest contract: formatVersion/version/entries/checksums all hold', () => {
  const [manifest, distPkg] = [H.readJson<H.PayloadManifest>(path.join(H.stagingDir, 'manifest.json')), H.readJson(path.join(H.stagingDir, 'package.json'))];
  assert.deepEqual({ formatVersion: manifest.formatVersion, version: manifest.version, name: manifest.name }, { formatVersion: 1, version: distPkg.version, name: distPkg.name });
  assert.match(manifest.nodeEngines, /^>=/);
  assert.deepEqual(manifest.dataFormats, HUB_DATA_FORMATS);
  assert.deepEqual(manifest.stableActions.map(pin => `${pin.pluginId}.${pin.actionId}@${pin.version}`), ['builtin:notes.read_text@1', 'builtin:notes.save@1']);
  const keys = Object.keys(manifest.entries).sort();
  assert.deepEqual(Object.keys(manifest.entryChecksums).sort(), keys);
  for (const [key, rel] of Object.entries(manifest.entries)) {
    assert.equal(H.sha256(H.manifestEntryBytes(rel)), manifest.entryChecksums[key], `entries.${key} checksum mismatch`);
  }
  assert.deepEqual(keys, EXPECTED_MANIFEST_KEYS);
});

test('payload layout: nine tgz-only archives mirror the repo dist trees, assets packed, cli/web at root, no node_modules', () => {
  for (const dir of H.ARCHIVED_PKGS) {
    assert.ok(existsSync(path.join(H.stagingDir, `${dir}.tgz`)), `missing ${dir}.tgz`);
    assert.ok(!existsSync(path.join(H.stagingDir, dir)), `must not carry unpacked ${dir}/`);
    const memberList = H.tgzMembers(path.join(H.stagingDir, `${dir}.tgz`));
    const members = new Set(memberList);
    assert.ok(members.has('package/package.json'), `${dir}.tgz missing package/package.json`);
    for (const member of memberList) assert.ok(!H.isExcludedRuntimeDistFile(member), `${dir}.tgz packed excluded: ${member}`);
    for (const rel of H.walkFiles(path.join(H.repoRoot, 'packages', dir, 'dist'))) {
      if (H.isExcludedRuntimeDistFile(rel) || (dir === 'plugins' && /^[^/]+\/client\//.test(rel))) continue;
      assert.ok(members.has(`package/dist/${rel}`), `${dir}.tgz missing dist file: ${rel}`);
    }
  }
  for (const banned of ['ui', 'ui.tgz', 'plugin-client', 'plugin-client.tgz']) assert.equal(existsSync(path.join(H.stagingDir, banned)), false);
  assert.ok(H.tgzMembers(path.join(H.stagingDir, 'hub.tgz')).includes('package/dist/main.js'));
  assert.ok(H.tgzMembers(path.join(H.stagingDir, 'hub-http.tgz')).includes('package/dist/hub.js'));

  const pluginsMemberList = H.tgzMembers(path.join(H.stagingDir, 'plugins.tgz'));
  const pluginsMembers = new Set(pluginsMemberList);
  for (const rel of H.expectedPluginSubdirs(['skill', 'assets'])) {
    assert.ok(existsSync(path.join(H.repoRoot, 'packages/plugins/src', rel)));
    for (const file of H.walkFiles(path.join(H.repoRoot, 'packages/plugins/src', rel))) {
      assert.ok(pluginsMembers.has(`package/dist/${rel}/${file}`), `plugins.tgz missing asset: ${rel}/${file}`);
    }
  }
  const clientPlugins = [...H.expectedPluginSubdirs(['client']), 'follow-up'];
  assert.ok(clientPlugins.length >= 9, `unexpected client plugin count: ${clientPlugins.length}`);
  for (const pluginName of clientPlugins) {
    assert.ok(pluginsMembers.has(`package/dist/${pluginName}/dist-client/manifest.json`), `missing dist-client manifest for ${pluginName}`);
    assert.ok(!pluginsMemberList.some((m) => m.startsWith(`package/dist/${pluginName}/client/`)), `raw client TSX leaked for ${pluginName}`);
  }

  assert.deepEqual(H.walkFiles(path.join(H.stagingDir, 'cli/dist')), ['index.js']);
  for (const rel of H.walkFiles(path.join(H.repoRoot, 'packages/web/dist'))) assert.ok(existsSync(path.join(H.stagingDir, 'web/dist', rel)));
  assert.ok(existsSync(path.join(H.stagingDir, 'web/dist/index.html')));
  const webAssets = readdirSync(path.join(H.stagingDir, 'web/dist/assets'));
  assert.ok(webAssets.some((f) => /^vendor-milkdown-.*\.js$/.test(f)));
  assert.ok(webAssets.some((f) => /^vendor-markdown-.*\.js$/.test(f)));
  for (const stale of ['package/dist/main.js', 'package/dist/app.js', 'package/dist/builtin-plugins']) {
    assert.ok(!H.tgzMembers(path.join(H.stagingDir, 'kernel.tgz')).includes(stale), `stale in kernel.tgz: ${stale}`);
  }
  assert.ok(H.walkFiles(H.stagingDir).every((rel) => !rel.split('/').includes('node_modules')));
});

test.each([
  ['check: uninstalled payload exits 3 before checksum verification', ['check'], 3, [/runtime packages not installed yet/, /npm install/], [/layout validated/]],
  ['start: refuses launch when dependencies are missing', ['start'], 3, [], [/Helmx Hub:/]],
  ['without arguments: usage error exits 1', [], 1, [/Usage: node start\.mjs/], []],
] as const)('start.mjs %s', async (_label, args, expectedCode, stderrMatches, stdoutForbids) => {
  const res = await H.spawnNode([path.join(H.stagingDir, 'start.mjs'), ...args], { cwd: H.repoRoot, env: H.envWithoutNodePath() });
  assert.equal(res.status, expectedCode, `expected exit ${expectedCode}, got ${res.status}\nstdout: ${res.stdout}\nstderr: ${res.stderr}`);
  for (const re of stderrMatches) assert.match(res.stderr, re);
  for (const re of stdoutForbids) assert.doesNotMatch(res.stdout, re);
});

test('start.mjs check: tampered checksum or manifest path escape exits explicitly with code 1', async (t) => {
  const broken = H.makeTestTempDir(t, 'helmx-payload-broken-');
  const env = H.envWithoutNodePath();
  const manifestPath = path.join(broken, 'manifest.json');
  const manifest = H.readJson<H.PayloadManifest>(path.join(H.stagingDir, 'manifest.json'));
  // Preflight only reads manifest entries before rejecting a bad checksum.
  for (const rel of Object.values(manifest.entries)) {
    const dest = path.resolve(broken, rel);
    assert.ok(dest.startsWith(`${broken}${path.sep}`), `manifest entry outside fixture: ${rel}`);
    mkdirSync(path.dirname(dest), { recursive: true });
    writeFileSync(dest, H.manifestEntryBytes(rel));
  }
  const originalChecksum = manifest.entryChecksums.kernel!;
  for (const [checksum, entryPath, expectedStderr] of [
    ['0'.repeat(64), manifest.entries.kernel!, /checksum mismatch/],
    [originalChecksum, '../../../etc/passwd', /path check failed/],
  ] as const) {
    manifest.entryChecksums.kernel = checksum;
    manifest.entries.kernel = entryPath;
    writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
    const res = await H.spawnNode([path.join(broken, 'start.mjs'), 'check'], { cwd: broken, env });
    assert.equal(res.status, 1, `expected exit 1, got ${res.status}\nstderr: ${res.stderr}`);
    assert.match(res.stderr, expectedStderr);
    assert.doesNotMatch(res.stderr, /file missing or unreadable/);
  }
});

test('offline payload: real CLI, Hub, read-only WAL check, handoff and failure after a committed write', { timeout: 180_000 }, async t => {
  const outside = H.makeTestTempDir(t, 'hx-switch-');
  const root = path.join(outside, 'program');
  const dataDir = path.join(outside, 'data');
  const port = await H.freePort();
  const env = H.envWithoutNodePath({
    HELMX_HUB_INSTALL_ROOT: root, HELMX_DATA_DIR: dataDir, HELMX_CWD: outside, HELMX_HUB_UPDATE_INTERVAL_MS: '0',
    HELMX_HOST: '127.0.0.1', HELMX_PORT: String(port), HELMX_HUB_URL: `http://127.0.0.1:${port}`,
  });
  for (const name of ['HELMX_VERSION_OVERRIDE', 'HELMX_TOKEN', 'HELMX_ENCRYPTION_KEY_FILE']) delete env[name];
  const cli = (...args: string[]) => H.spawnNode([path.join(H.CLI.dir, H.CLI.entry), ...args], { cwd: outside, env });
  const phase = () => H.readJson<{ phase: string }>(path.join(root, 'hub-switch.json')).phase;
  const first = await H.cachePayload(root, '1.0.0');
  const second = await H.cachePayload(root, '1.0.1');
  const probe = () => H.spawnNode([second.entryPath, 'check-data'], { cwd: outside, env });
  assert.equal((await probe()).status, 0);
  assert.equal(existsSync(dataDir), false);
  try {
    await writeCurrentRelease(root, { version: first.version, entries: { entryPath: first.entryPath }, updatedAt: new Date().toISOString() });
    const unstamped = await H.spawnNode([first.entryPath, 'start'], { cwd: outside, env });
    assert.equal(unstamped.status, 1);
    assert.match(unstamped.stderr, /managed Hub requires a committed switch/);
    assert.equal(existsSync(path.join(dataDir, 'state.sqlite')), false);
    await deleteCurrentRelease(root);
    const installed = await cli('update', '--version', first.version);
    assert.equal(installed.status, 0, installed.stderr);
    const generation = await readHubGeneration(dataDir);
    assert.ok(generation);
    assert.equal(phase(), 'started');
    const handoff = async () => {
      const control = await readHubControlRecord(dataDir);
      assert.ok(control);
      await writeUpdateReady(root, { ...second, tag: 'latest', stagedAt: new Date().toISOString() });
      return H.spawnNode([path.join(first.releaseDir, 'update-handoff.mjs')], { cwd: outside, env: {
        ...env, HELMX_HANDOFF_ROOT: root, HELMX_HANDOFF_DATA_DIR: dataDir, HELMX_HANDOFF_TARGET: second.version,
        HELMX_HANDOFF_ENTRY: second.entryPath, HELMX_HANDOFF_RELEASE_DIR: second.releaseDir, HELMX_HANDOFF_GRACE_MS: '0',
        HELMX_HANDOFF_CONTROL_ENDPOINT: control.endpoint, HELMX_HANDOFF_CONTROL_INSTANCE_ID: control.instanceId,
      } });
    };
    const manifestPath = path.join(second.releaseDir, 'manifest.json');
    const manifest = H.readJson<H.PayloadManifest>(manifestPath);
    writeFileSync(manifestPath, JSON.stringify({ ...manifest, dataFormats: { ...manifest.dataFormats, ledger: { version: 2 } } }));
    const originalPid = (await readHubControlRecord(dataDir))!.pid;
    assert.match((await handoff()).stderr, /unsupported Hub data formats/);
    assert.equal((await readHubControlRecord(dataDir))?.pid, originalPid);
    writeFileSync(manifestPath, JSON.stringify({ ...manifest, entryChecksums: { ...manifest.entryChecksums, hubDataCheck: '0'.repeat(64) } }));
    const aborted = await handoff();
    assert.equal(aborted.status, 1);
    assert.match(aborted.stderr, /Previous Hub 1\.0\.0 restarted after verification/);
    assert.equal(phase(), 'aborted');
    assert.equal((await readCurrentRelease(root))?.version, first.version);
    assert.equal((await readHubControlRecord(dataDir))?.version, first.version);
    writeFileSync(manifestPath, JSON.stringify(manifest));
    const switched = await handoff();
    assert.equal(switched.status, 0, switched.stderr);
    assert.equal((await readHubControlRecord(dataDir))?.version, second.version);
    assert.equal(await readHubGeneration(dataDir), generation);
    const stopped = await cli('stop');
    assert.equal(stopped.status, 0, stopped.stderr);

    const snapshot = () => readdirSync(dataDir).sort().map(name => {
      const file = path.join(dataDir, name);
      return [name, lstatSync(file).isFile() ? H.sha256(file) : null];
    });
    const plugin = path.join(dataDir, 'installed-plugins', 'write-proof');
    mkdirSync(plugin);
    writeFileSync(path.join(plugin, 'plugin.json'), JSON.stringify({ id: 'write-proof', main: 'index.mjs', sdk: { min: 1, max: 1 } }));
    writeFileSync(path.join(plugin, 'index.mjs'), `import { readFileSync } from 'node:fs'
export default { id: 'write-proof', async definePlugin(ctx) {
  const journal = JSON.parse(readFileSync(${JSON.stringify(path.join(root, 'hub-switch.json'))}, 'utf8'))
  const proof = ctx.doc('proof', { attempts: [] })
  proof.update(({ attempts }) => ({ attempts: [...attempts, [journal.phase, journal.target.version]] }))
  await proof.flush()
} }`);
    const before = snapshot();
    const checked = await probe();
    assert.equal(checked.status, 0, checked.stderr);
    assert.deepEqual(snapshot(), before);
    const db = new DatabaseSync(path.join(dataDir, 'state.sqlite'));
    try {
      db.exec('PRAGMA wal_autocheckpoint = 0; PRAGMA user_version = 99');
      const withWal = snapshot();
      const invalid = await probe();
      assert.equal(invalid.status, 1);
      assert.match(invalid.stderr, /unsupported state.sqlite schema/);
      assert.deepEqual(snapshot(), withWal);
      db.exec('PRAGMA user_version = 0');
    } finally { db.close(); }

    const third = await H.cachePayload(root, '1.0.2');
    const occupied = createServer();
    await new Promise<void>((resolve, reject) => occupied.once('error', reject).listen(port, '127.0.0.1', resolve));
    try {
      const failed = await cli('update', '--version', third.version);
      assert.notEqual(failed.status, 0);
      assert.match(failed.stderr, /committed, startup failed/);
      assert.equal(H.readJson(path.join(dataDir, 'hub-version.json')).version, third.version);
      assert.equal(phase(), 'start_failed');
      assert.equal((await readCurrentRelease(root))?.version, third.version);
      assert.equal(await readHubControlRecord(dataDir), null);
      const stale = await H.spawnNode([second.entryPath, 'start'], { cwd: outside, env: { ...env, HELMX_HUB_INSTALL_ROOT: undefined } });
      assert.match(stale.stderr, /does not match the committed release/);
      assert.equal(H.readJson(path.join(dataDir, 'hub-version.json')).version, third.version);
      const stored = new DatabaseSync(path.join(dataDir, 'state.sqlite'), { readOnly: true });
      try {
        const proofs = stored.prepare("SELECT value FROM helmx_plugin_docs WHERE plugin_id = '__global' AND name = 'write-proof:proof'").all();
        assert.deepEqual(proofs.map(row => JSON.parse(String(row.value))), [{ attempts: [['committed', third.version]] }]);
      } finally { stored.close(); }
    } finally { occupied.close(); }
  } finally { await cli('stop'); }
});

// Stable CLI (dist-cli) and Node daemon (dist-node) publishable artifacts

test.for([H.CLI, H.NODE])('$kind artifact: publish metadata, exact dependency closure, shebang and single-file bin', artifact => {
  const pkg = H.assertSingleFileArtifactPkg(artifact);
  const source = H.readJson(path.join(H.repoRoot, 'packages', artifact.kind, 'package.json'));
  assert.deepEqual(Object.keys(source.bin ?? {}), [artifact.bin]);
  assert.deepEqual(pkg.bin, { [artifact.bin]: `./${artifact.entry}` });
  assert.equal(pkg.license, 'MIT');
  assert.equal(pkg.repository.url, 'git+https://github.com/team4u/helmx.git');
  assert.equal(pkg.repository.directory, 'packages/payload');
  assert.deepEqual(pkg.publishConfig, { access: 'public' });
  assert.equal(pkg.private, undefined);
  assert.equal(pkg.overrides, undefined);
  if (artifact.kind === 'cli') {
    assert.deepEqual(pkg.dependencies ?? {}, {});
    const embedded = path.join(H.stagingDir, 'cli/dist/index.js');
    assert.ok(existsSync(embedded));
    assert.equal(H.sha256(embedded), H.sha256(path.join(artifact.dir, artifact.entry)));
    return;
  }
  assert.deepEqual(source.bin, { 'helmx-node': './dist/cli.js' });
  assert.deepEqual(Object.keys(pkg.dependencies ?? {}).sort(), ['birpc', 'ws']);
  for (const name of ['@earendil-works/chord', '@earendil-works/pi-durable']) assert.equal(pkg.dependencies[name], undefined);
  for (const [name, spec] of Object.entries(pkg.dependencies)) {
    assert.match(spec, /^\d/);
    assert.equal(H.readJson(path.join(realpathSync(path.join(H.repoRoot, 'packages/node/node_modules', name)), 'package.json')).version, spec);
  }
});

test('cli bundle: help and honest error paths run for real from the single file', async (t) => {
  const dataDir = H.makeTestTempDir(t, 'helmx-cli-bundle-');
  const runCli = (...args: string[]) => H.spawnNode([path.join(H.CLI.dir, H.CLI.entry), ...args], {
    cwd: dataDir, env: { ...process.env, HELMX_DATA_DIR: dataDir, HELMX_HUB_URL: 'http://127.0.0.1:1' },
  });
  // POSIX exercises --help via the installed bin link below.
  if (process.platform === 'win32') {
    const help = await runCli('--help');
    assert.equal(help.status, 0, help.stderr);
    assert.match(help.stdout, /Usage: helmx <command>/);
  }
  const status = await runCli('status', '--json');
  assert.notEqual(status.status, 0);
  assert.match(status.stderr, /"error"/);
  const pluginDir = path.join(dataDir, 'offline-plugin');
  mkdirSync(pluginDir, { recursive: true });
  const typesRes = await runCli('plugins', 'types', pluginDir, '--json');
  assert.equal(typesRes.status, 0, typesRes.stderr);
  assert.ok((JSON.parse(typesRes.stdout) as { filesWritten: number }).filesWritten >= 10);
  for (const p of ['protocol', 'ui', 'plugin-client']) assert.ok(existsSync(path.join(pluginDir, '.helmx', 'types', p, 'index.d.ts')));
});

test('node bundle: help, honest error paths, and release delegation run for real from the single file', async (t) => {
  const dataDir = H.makeTestTempDir(t, 'helmx-node-bundle-');
  const nodeEntry = path.join(H.NODE.dir, H.NODE.entry);
  // Load the published JS directly so Vite never rewrites the bundle before we exercise it.
  const { runNodeCli } = createRequire(import.meta.url)(nodeEntry) as {
    runNodeCli(args: string[], io: { env: NodeJS.ProcessEnv; out(text: string): void; err(text: string): void }): Promise<number>;
  };
  assert.equal(typeof runNodeCli, 'function');
  const env = { ...process.env, HELMX_DATA_DIR: dataDir };
  const runNode = async (...args: string[]) => {
    let stdout = '', stderr = '';
    const status = await runNodeCli(args, { env, out: (s) => { stdout += s; }, err: (s) => { stderr += s; } });
    return { status, stdout, stderr };
  };

  const help = await runNode('--help');
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /Usage: helmx-node <command>/);
  const launcherEnv: NodeJS.ProcessEnv = { ...env };
  delete launcherEnv['HELMX_NODE_INSTANCE_ID'];
  delete launcherEnv['HELMX_NODE_CONTROL_ENDPOINT'];
  const restart = await H.spawnNode([nodeEntry, 'restart', '--json'], { cwd: dataDir, env: launcherEnv });
  assert.equal(restart.status, 1, restart.stderr);
  assert.equal(JSON.parse(restart.stderr).error.code, 'missing_identity');
  const status = await runNode('status', '--json');
  assert.equal(status.status, 0, status.stderr);
  const statusJson = JSON.parse(status.stdout) as { installMode?: string; version?: string };
  assert.equal(statusJson.installMode, 'release');
  assert.match(statusJson.version ?? '', /^\d+\.\d+\.\d+/);

  // Offline subprocess delegation to staged release in current.json
  const launcherPkg = H.readJson<{ version: string }>(path.join(H.NODE.dir, 'package.json'));
  const stagedRoot = path.join(dataDir, 'releases', '0.99.0', 'cand-1');
  const stagedPkgDir = path.join(stagedRoot, 'node_modules', '@helmx', 'node');
  mkdirSync(path.join(stagedPkgDir, 'dist'), { recursive: true });
  for (const dep of ['birpc', 'ws']) cpSync(realpathSync(path.join(H.repoRoot, 'packages/node/node_modules', dep)), path.join(stagedRoot, 'node_modules', dep), { recursive: true });
  const stagedEntry = path.join(stagedPkgDir, 'dist/cli.js');
  cpSync(nodeEntry, stagedEntry);
  writeFileSync(path.join(stagedPkgDir, 'package.json'), JSON.stringify({ name: '@helmx/node', version: '0.99.0', type: 'module', bin: { 'helmx-node': './dist/cli.js' } }), 'utf8');
  writeFileSync(path.join(dataDir, 'current.json'), JSON.stringify({ version: '0.99.0', updatedAt: new Date().toISOString(), entries: { entryPath: stagedEntry } }), 'utf8');
  const delegated = await H.spawnNode([nodeEntry, 'status', '--json'], { cwd: dataDir, env: launcherEnv });
  assert.equal(delegated.status, 0, delegated.stderr);
  const dj = JSON.parse(delegated.stdout) as { version?: string; launcherVersion?: string; launcherWarning?: string };
  assert.deepEqual({ version: dj.version, launcherVersion: dj.launcherVersion, launcherWarning: dj.launcherWarning }, { version: '0.99.0', launcherVersion: launcherPkg.version, launcherWarning: undefined });
});

function requireNetworkSmoke(t: TestContext) {
  if (process.env.PAYLOAD_NPM_SMOKE !== '1') t.skip('the real npm network acceptance runs as a dedicated CI step with PAYLOAD_NPM_SMOKE=1');
}

for (const bundle of [H.CLI, H.NODE]) {
  test(`${bundle.kind} tarball acceptance: npm pack → npm install -g into an isolated prefix → installed bin runs`, { timeout: 240_000 }, async (t) => {
    if (bundle.kind === 'node') requireNetworkSmoke(t);
    if (process.platform === 'win32') t.skip('bin link execution via shebang is verified on POSIX lanes');
    await H.verifyGlobalTarballInstall(H.makeTestTempDir(t, `helmx-${bundle.kind}-tgz-`), bundle);
  });
}

test('end-to-end: npm pack → isolated npm install → check → start really launches the Hub (outside the repository)', { timeout: 240_000 }, async (t) => {
  requireNetworkSmoke(t);
  const outsideRoot = H.makeTestTempDir(t, 'helmx-payload-e2e-');
  const tgz = await H.packArtifact(H.stagingDir, outsideRoot);
  await H.assertTarballLayout(
    tgz, outsideRoot,
    ['package/manifest.json', 'package/start.mjs', 'package/package.json', 'package/cli/dist/index.js', 'package/web/dist/index.html', ...H.ARCHIVED_PKGS.map((p) => `package/${p}.tgz`)],
    { checkNoDotDot: true, minMembers: 10 },
  );

  const extracted = path.join(outsideRoot, 'extracted');
  await H.extractTar(tgz, extracted, outsideRoot, 60_000);
  await H.runCommand('npm', ['install', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund'], extracted, 300_000);
  for (const pkg of H.ARCHIVED_PKGS) assert.equal(lstatSync(path.join(extracted, 'node_modules', '@helmx', pkg)).isSymbolicLink(), false);
  const extractDir = path.join(outsideRoot, 'release');
  renameSync(extracted, extractDir);
  for (const pkg of H.ARCHIVED_PKGS) assert.ok(existsSync(path.join(extractDir, 'node_modules', '@helmx', pkg, 'dist', pkg === 'hub' ? 'main.js' : 'index.js')));

  const env = H.envWithoutNodePath();
  const check = await H.spawnNode([path.join(extractDir, 'start.mjs'), 'check'], { cwd: extractDir, env, timeout: 120_000 });
  assert.equal(check.status, 0, `${check.stdout}\n${check.stderr}`);
  assert.match(check.stdout, /10 entry points/);
  assert.match(check.stdout, /node:sqlite \+ esbuild transform/);

  const dataDir = path.join(outsideRoot, 'data');
  await H.withSpawnedHub(extractDir, dataDir, env, async ({ port }) => {
    const base = `http://127.0.0.1:${port}`;
    const indexRes = await fetch(`${base}/`, { signal: AbortSignal.timeout(3_000) });
    assert.equal(indexRes.status, 200);
    assert.match(indexRes.headers.get('content-type') ?? '', /text\/html/);
    const indexHtml = await indexRes.text();
    assert.match(indexHtml, /<div[^>]*id="root"/);
    const assetMatch = /(?:src|href)="(\/?assets\/[^"]+\.(?:js|css))"/.exec(indexHtml);
    assert.ok(assetMatch !== null, `index.html missing static asset: ${indexHtml.slice(0, 300)}`);
    const assetRes = await fetch(`${base}${assetMatch[1]!.startsWith('/') ? assetMatch[1]! : `/${assetMatch[1]!}`}`, { signal: AbortSignal.timeout(3_000) });
    assert.equal(assetRes.status, 200);
    assert.ok((await assetRes.text()).length > 0);

    // Auth setup (retry only 503 hub_starting during two-phase boot) + dynamic plugin client.mjs check
    let setupStatus = 503;
    let setupBody: { token?: string; error?: { code?: string } } | undefined;
    for (const deadline = Date.now() + 30_000; Date.now() < deadline; ) {
      const res = await fetch(`${base}/api/auth/setup`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ password: `helmx-smoke-${process.pid}-${Date.now()}` }), signal: AbortSignal.timeout(5_000),
      });
      setupStatus = res.status;
      setupBody = (await res.json().catch(() => undefined)) as typeof setupBody;
      if (!(setupStatus === 503 && setupBody?.error?.code === 'hub_starting')) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.equal(setupStatus, 200, `auth/setup failed: ${JSON.stringify(setupBody)}`);
    const token = setupBody?.token ?? '';
    assert.ok(token.length > 0);
    for (const pluginId of ['builtin%3Amermaid', 'builtin%3Aworkflow']) {
      const modRes = await fetch(`${base}/api/plugins/${pluginId}/client.mjs?module=index.tsx`, {
        headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(30_000),
      });
      const modBody = await modRes.text();
      assert.equal(modRes.status, 200, `${decodeURIComponent(pluginId)}: ${modBody.slice(0, 200)}`);
      assert.match(modRes.headers.get('content-type') ?? '', /text\/javascript/);
      assert.ok((modRes.headers.get('x-helmx-client-hash') ?? '').length > 0 && modBody.length > 0);
    }
    const higRoot = path.join(H.repoRoot, '.helmx/skills/helmx-ui');
    const hig = readFileSync(path.join(higRoot, 'SKILL.md'), 'utf8').replace(/\r\n/g, '\n');
    const refs = path.join(dataDir, 'skills/plugin-dev/references');
    assert.equal(readFileSync(path.join(refs, 'ui-hig.md'), 'utf8'), hig.replace(/^---\n[\s\S]*?\n---\n+/, ''));
    assert.equal(readFileSync(path.join(refs, 'ui-patterns.md'), 'utf8'), readFileSync(path.join(higRoot, 'references/patterns.md'), 'utf8').replace(/\r\n/g, '\n'));

    const cliStatus = await H.runCommand(
      process.platform === 'win32' ? process.execPath : path.join(dataDir, 'bin', 'helmx'),
      process.platform === 'win32' ? [path.join(extractDir, 'cli', 'dist', 'index.js'), 'status', '--json'] : ['status', '--json'],
      extractDir, 50_000, { ...env, HELMX_HUB_URL: base, HELMX_TOKEN: token },
    );
    const cliBody = JSON.parse(cliStatus.stdout) as Record<string, unknown>;
    assert.deepEqual({ configured: cliBody['configured'], authenticated: cliBody['authenticated'] }, { configured: true, authenticated: true });
  });
});

test('payload prebuilt mermaid: unpacked plugins.tgz serves mermaid & chunks without node_modules/mermaid or buildProvider', async (t) => {
  const outsideRoot = H.makeTestTempDir(t, 'helmx-payload-mermaid-');
  const isoPlugins = path.join(outsideRoot, 'plugins');
  const dataDir = path.join(outsideRoot, 'data');
  mkdirSync(dataDir, { recursive: true });
  await H.extractTar(path.join(H.stagingDir, 'plugins.tgz'), isoPlugins, outsideRoot);
  for (const pkg of ['protocol', 'env-io']) {
    await H.extractTar(path.join(H.stagingDir, `${pkg}.tgz`), path.join(isoPlugins, 'node_modules/@helmx', pkg), outsideRoot);
  }
  assert.ok(existsSync(path.join(isoPlugins, 'dist/mermaid/dist-client/manifest.json')));
  assert.ok(existsSync(path.join(isoPlugins, 'dist/notes/dist-client/manifest.json')));
  for (const dep of ['typebox', 'fast-sha256']) cpSync(realpathSync(path.join(H.repoRoot, 'packages/protocol/node_modules', dep)), path.join(isoPlugins, 'node_modules', dep), { recursive: true });
  cpSync(realpathSync(path.join(H.repoRoot, 'packages/env-io/node_modules/diff')), path.join(isoPlugins, 'node_modules/diff'), { recursive: true });

  const [def, notesDef] = [
    ((await import(pathToFileURL(path.join(isoPlugins, 'dist/mermaid.js')).href)) as { createMermaidPlugin: typeof createMermaidPlugin }).createMermaidPlugin(),
    ((await import(pathToFileURL(path.join(isoPlugins, 'dist/notes.js')).href)) as { createNotesPlugin: typeof createNotesPlugin }).createNotesPlugin(),
  ];
  for (const d of [def, notesDef]) {
    assert.equal(d.npmDependencies, undefined);
    assert.ok(d.prebuiltClientDir?.endsWith('dist-client'));
  }
  const host = await H.createInMemoryPluginHost(dataDir); // Intentionally NO buildProvider
  try {
    await host.register(def, { enabled: true });
    const bundle = await host.getClientModule('builtin:mermaid', 'index.tsx');
    assert.match(bundle.code, /MermaidCodeBlock/);
    const renderer = await host.getClientModule('builtin:mermaid', 'mermaid-loader.ts');
    const flowChunkName = Object.keys(renderer.chunks ?? {}).find((k) => k.includes('flowDiagram'));
    assert.ok(flowChunkName, 'expected flowDiagram chunk');
    assert.ok((await host.getClientModule('builtin:mermaid', 'mermaid-loader.ts', { chunk: flowChunkName, hash: renderer.contentHash })).code.length > 0);

    await host.register(notesDef, { enabled: true });
    const notesBundle = await host.getClientModule('builtin:notes', 'client.tsx');
    assert.match((await host.getClientModule('builtin:notes', 'ConversationCaptureMenuItem.tsx')).code, /ConversationCaptureMenuItem/);
    for (const re of [/NotesLibraryScreen/, /__helmx_shared_ui/, /MarkdownEditor/]) assert.match(notesBundle.code, re);
    assert.equal(Object.keys(notesBundle.chunks ?? {}).length, 0);
    assert.doesNotMatch(notesBundle.code, /@milkdown\//);
  } finally {
    await host.dispose();
  }
});

test('cli golden sequence: installed helmx updates from a real payload tarball, health-gates, and stops', { timeout: 600_000 }, async (t) => {
  requireNetworkSmoke(t);
  if (process.platform === 'win32') t.skip('bin link execution via shebang is verified on POSIX lanes');
  const payloadPkg = H.readJson(path.join(H.stagingDir, 'package.json'));
  const outsideRoot = H.makeTestTempDir(t, 'helmx-cli-golden-');
  const installRoot = path.join(outsideRoot, 'install-root');
  const dataDir = path.join(outsideRoot, 'hub-data');
  const cliTgz = await H.packArtifact(H.CLI.dir, outsideRoot);
  const payloadTgz = await H.packArtifact(H.stagingDir, outsideRoot);
  const { binPath } = await H.installGlobalTarball(cliTgz, outsideRoot, H.CLI);
  const env = H.envWithoutNodePath({ HELMX_HUB_INSTALL_ROOT: installRoot, HELMX_DATA_DIR: dataDir });
  delete env.HELMX_TOKEN;
  try {
    const port = await H.freePort();
    const updateEnv = { ...env, HELMX_HUB_URL: `http://127.0.0.1:${port}`, HELMX_PORT: String(port), HELMX_HOST: '127.0.0.1' };
    const runCli = (args: string[], timeout = 50_000, expected = 0) =>
      H.runCommand(binPath, args, outsideRoot, timeout, updateEnv, expected);

    await runCli(['update', '--tarball', payloadTgz, '--version', payloadPkg.version], 420_000);
    const snapshot = JSON.parse((await runCli(['status', '--json'])).stdout).localHub;
    assert.ok(snapshot?.running);
    assert.deepEqual({ version: snapshot.current?.version, port: snapshot.running.port, alive: snapshot.running.alive, healthy: snapshot.running.healthy }, { version: payloadPkg.version, port, alive: true, healthy: true });
    assert.ok(existsSync(path.join(installRoot, 'releases', payloadPkg.version)) && existsSync(path.join(installRoot, 'logs', 'hub.log')));

    const pluginDir = path.join(outsideRoot, 'client-fixture');
    mkdirSync(pluginDir);
    writeFileSync(path.join(pluginDir, 'plugin.json'), JSON.stringify({ sdk: { min: 1, max: 1 }, id: 'client-fixture', clientRoot: '.' }));
    writeFileSync(path.join(pluginDir, 'client.tsx'), 'export function Panel() { return null }\n');
    const compiled = await runCli(['plugins', 'build', pluginDir, '--module', 'client.tsx', '--json']);
    assert.deepEqual(JSON.parse(compiled.stdout).manifest.modules['client.tsx'].exports, ['Panel']);

    await runCli(['stop'], 120_000);
    const afterEnvelope = JSON.parse((await runCli(['status', '--json'], 50_000, 1)).stderr);
    assert.equal(afterEnvelope.error?.code, 'hub_unreachable');
    assert.deepEqual({ running: afterEnvelope.error?.details?.localHub?.running, version: afterEnvelope.error?.details?.localHub?.current?.version }, { running: null, version: payloadPkg.version });
    assert.ok(readdirSync(path.join(installRoot, 'releases')).length >= 1);
  } finally {
    if (existsSync(binPath)) await H.capture(binPath, ['stop'], outsideRoot, 60_000, env);
  }
});
