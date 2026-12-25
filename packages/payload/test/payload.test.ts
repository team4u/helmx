/**
 * @helmx/payload integration tests: assembly, npm pack, isolated installs, and launch entries
 * for Hub payload (dist/), CLI bundle (dist-cli/), and Node daemon (dist-node/).
 * Reuse the workspace build and verify the local fingerprint hit.
 */
import { test } from 'vitest';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { createMermaidPlugin } from '@helmx/plugins/mermaid';
import type { createNotesPlugin } from '@helmx/plugins/notes';
import * as H from './helpers/artifact-harness.js';

const BUILD_TARGETS: ReadonlyArray<readonly [string, string, number]> = [
  ['packages/protocol/dist/index.js', '@helmx/protocol', 180_000], ['packages/env-io/dist/index.js', '@helmx/env-io', 180_000],
  ['packages/platform/dist/index.js', '@helmx/platform', 180_000], ['packages/envfabric/dist/index.js', '@helmx/envfabric', 180_000],
  ['packages/node/dist/cli.js', '@helmx/node', 240_000], ['packages/plugin-build/dist/index.js', '@helmx/plugin-build', 240_000],
  ['packages/kernel/dist/index.js', '@helmx/kernel', 240_000], ['packages/hub-http/dist/index.js', '@helmx/hub-http', 180_000],
  ['packages/plugins/dist/index.js', '@helmx/plugins', 240_000], ['packages/hub/dist/main.js', '@helmx/hub', 240_000],
  ['packages/web/dist/index.html', '@helmx/web', 300_000], ['packages/cli/dist/index.js', '@helmx/cli', 120_000],
];

const EXCLUDED_SERVER_DEPS = [
  '@helmx/ui', '@helmx/plugin-client', 'lucide-react', 'react', 'react-dom', 'react-markdown', 'remark-gfm',
  'ajv', 'mermaid', 'highlight.js', '@xterm/xterm', '@xterm/addon-fit', '@xterm/addon-search', '@xterm/addon-web-links', '@xterm/addon-webgl',
];

const EXPECTED_MANIFEST_KEYS = [
  'cli', 'cliPackageJson', 'envFabric', 'envFabricArchive', 'envFabricPackageJson', 'envIo', 'envIoArchive',
  'envIoPackageJson', 'hub', 'hubArchive', 'hubHttp', 'hubHttpArchive', 'hubHttpPackageJson', 'hubPackageJson',
  'kernel', 'kernelArchive', 'kernelPackageJson', 'launcher', 'platform', 'platformArchive', 'platformPackageJson',
  'pluginBuild', 'pluginBuildArchive', 'pluginBuildPackageJson', 'plugins', 'pluginsArchive', 'pluginsPackageJson',
  'protocol', 'changelog', 'protocolArchive', 'protocolPackageJson', 'rootPackageJson', 'updateHandoff', 'webIndex',
].sort();

test('payload assembly: missing build artifacts are rebuilt on demand, then build.mjs succeeds', { timeout: 600_000 }, () => {
  for (const [distCheck, filter, timeoutMs] of BUILD_TARGETS) {
    if (!existsSync(path.join(H.repoRoot, distCheck))) H.runCommand('pnpm', ['--filter', filter, 'run', 'build'], H.repoRoot, timeoutMs);
  }
  H.tgzCache.clear();
  const manifestPath = path.join(H.stagingDir, 'manifest.json');
  const build = () => H.runCommand(process.execPath, [path.join(H.payloadPkgRoot, 'build.mjs')], H.repoRoot, 120_000);
  const before = existsSync(manifestPath) ? readFileSync(manifestPath, 'utf8') : undefined;
  const first = build();
  const builtAt = H.readJson<H.PayloadManifest>(manifestPath).builtAt;
  assert.ok(builtAt);
  const cacheHit = /inputs & outputs unchanged .*skipping re-assembly/;
  if (cacheHit.test(first.stdout)) {
    assert.equal(readFileSync(manifestPath, 'utf8'), before);
  } else {
    // A fresh assembly or shared-cache restore still needs a local cache probe.
    assert.match(build().stdout, cacheHit);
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
    (distPkg.files as string[]).slice().sort(),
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
  const clientPlugins = H.expectedPluginSubdirs(['client']);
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
] as const)('start.mjs %s', (_label, args, expectedCode, stderrMatches, stdoutForbids) => {
  const res = H.spawnNode([path.join(H.stagingDir, 'start.mjs'), ...args], { cwd: H.repoRoot, env: H.envWithoutNodePath() });
  assert.equal(res.status, expectedCode, `expected exit ${expectedCode}, got ${res.status}\nstdout: ${res.stdout}\nstderr: ${res.stderr}`);
  for (const re of stderrMatches) assert.match(res.stderr, re);
  for (const re of stdoutForbids) assert.doesNotMatch(res.stdout, re);
});

test('start.mjs check: tampered checksum or manifest path escape exits explicitly with code 1', async () => {
  await H.withTempOutsideRepo('helmx-payload-broken-', (broken) => {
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
      const res = H.spawnNode([path.join(broken, 'start.mjs'), 'check'], { cwd: broken, env });
      assert.equal(res.status, 1, `expected exit 1, got ${res.status}\nstderr: ${res.stderr}`);
      assert.match(res.stderr, expectedStderr);
      assert.doesNotMatch(res.stderr, /file missing or unreadable/);
    }
  });
});

// Stable CLI (dist-cli) and Node daemon (dist-node) publishable artifacts

test('cli artifact assembly contract: dist-cli is a zero-dependency publish package with a shebang single-file bundle', () => {
  const pkg = H.assertSingleFileArtifactPkg(H.cliStagingDir, H.cliPackageName, 'index.js', ['LICENSE', 'THIRD_PARTY_NOTICES.md', 'index.js']);
  const cliPkg = H.readJson(path.join(H.repoRoot, 'packages/cli/package.json'));
  assert.deepEqual(pkg.dependencies ?? {}, {});
  assert.deepEqual(Object.keys(cliPkg.bin ?? {}), ['helmx']);
  assert.deepEqual(Object.keys(pkg.bin), ['helmx']);
  const payloadCliEntry = path.join(H.stagingDir, 'cli', 'dist', 'index.js');
  assert.ok(existsSync(payloadCliEntry));
  assert.equal(H.sha256(payloadCliEntry), H.sha256(path.join(H.cliStagingDir, 'index.js')));
});

test('cli bundle: help and honest error paths run for real from the single file', async () => {
  await H.withTempOutsideRepo('helmx-cli-bundle-', (dataDir) => {
    const runCli = (...args: string[]) => H.spawnNode([path.join(H.cliStagingDir, 'index.js'), ...args], {
      cwd: dataDir, env: { ...process.env, HELMX_DATA_DIR: dataDir, HELMX_HUB_URL: 'http://127.0.0.1:1' },
    });
    // POSIX exercises --help via the installed bin link below.
    if (process.platform === 'win32') {
      const help = runCli('--help');
      assert.equal(help.status, 0, help.stderr);
      assert.match(help.stdout, /Usage: helmx <command>/);
    }
    const status = runCli('status', '--json');
    assert.notEqual(status.status, 0);
    assert.match(status.stderr, /"error"/);
    const pluginDir = path.join(dataDir, 'offline-plugin');
    mkdirSync(pluginDir, { recursive: true });
    const typesRes = runCli('plugins', 'types', pluginDir, '--json');
    assert.equal(typesRes.status, 0, typesRes.stderr);
    assert.ok((JSON.parse(typesRes.stdout) as { filesWritten: number }).filesWritten >= 10);
    for (const p of ['protocol', 'ui', 'plugin-client']) assert.ok(existsSync(path.join(pluginDir, '.helmx', 'types', p, 'index.d.ts')));
  });
});

test('cli tarball acceptance: npm pack → npm install -g into an isolated prefix → installed bin runs', { timeout: 240_000 }, async (t) => {
  if (process.platform === 'win32') t.skip('bin link execution via shebang is verified on POSIX lanes');
  await H.verifyGlobalTarballInstall({
    tempPrefix: 'helmx-cli-tgz-', srcDir: H.cliStagingDir, pkgName: H.cliPackageName, binName: 'helmx',
    entryRel: 'index.js', usageRe: /Usage: helmx <command>/, extraEnv: { HELMX_HUB_URL: 'http://127.0.0.1:1' },
    checkInstalled: (dir) => assert.ok(!existsSync(path.join(dir, 'node_modules')), 'zero-dep CLI must not create node_modules'),
  });
});

test('node artifact assembly contract: dist-node is a two-external-dependency publish package with a shebang single-file bundle', () => {
  const pkg = H.assertSingleFileArtifactPkg(H.nodeStagingDir, H.nodePackageName, 'dist/cli.js', ['LICENSE', 'THIRD_PARTY_NOTICES.md', 'dist/cli.js']);
  const nodePkg = H.readJson(path.join(H.repoRoot, 'packages/node/package.json'));
  assert.deepEqual(
    { license: pkg.license, repoUrl: pkg.repository.url, repoDir: pkg.repository.directory, publishConfig: pkg.publishConfig, private: pkg.private, overrides: pkg.overrides, bin: pkg.bin, srcBin: nodePkg.bin },
    { license: 'MIT', repoUrl: 'git+https://github.com/team4u/helmx.git', repoDir: 'packages/payload', publishConfig: { access: 'public' }, private: undefined, overrides: undefined, bin: { 'helmx-node': './dist/cli.js' }, srcBin: { 'helmx-node': './dist/cli.js' } },
  );
  const EXTERNAL_DEPS = ['birpc', 'ws'];
  assert.deepEqual(Object.keys(pkg.dependencies ?? {}).sort(), EXTERNAL_DEPS);
  assert.equal(pkg.dependencies?.['@earendil-works/chord'], undefined);
  assert.equal(pkg.dependencies?.['@earendil-works/pi-durable'], undefined);
  for (const name of EXTERNAL_DEPS) {
    const spec = pkg.dependencies[name];
    assert.match(spec, /^\d/);
    assert.equal(H.readJson(path.join(realpathSync(path.join(H.repoRoot, 'packages/node/node_modules', name)), 'package.json')).version, spec);
  }
});

test('node bundle: help, honest error paths, and release delegation run for real from the single file', async () => {
  await H.withTempOutsideRepo('helmx-node-bundle-', async (dataDir) => {
    const nodeEntry = path.join(H.nodeStagingDir, 'dist/cli.js');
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
    const restart = H.spawnNode([nodeEntry, 'restart', '--json'], { cwd: dataDir, env: launcherEnv });
    assert.equal(restart.status, 1, restart.stderr);
    assert.equal(JSON.parse(restart.stderr).error.code, 'missing_identity');
    const status = await runNode('status', '--json');
    assert.equal(status.status, 0, status.stderr);
    const statusJson = JSON.parse(status.stdout) as { installMode?: string; version?: string };
    assert.equal(statusJson.installMode, 'release');
    assert.match(statusJson.version ?? '', /^\d+\.\d+\.\d+/);

    // Offline subprocess delegation to staged release in current.json
    const launcherPkg = H.readJson<{ version: string }>(path.join(H.nodeStagingDir, 'package.json'));
    const stagedRoot = path.join(dataDir, 'releases', '0.99.0', 'cand-1');
    const stagedPkgDir = path.join(stagedRoot, 'node_modules', '@helmx', 'node');
    mkdirSync(path.join(stagedPkgDir, 'dist'), { recursive: true });
    for (const dep of ['birpc', 'ws']) cpSync(realpathSync(path.join(H.repoRoot, 'packages/node/node_modules', dep)), path.join(stagedRoot, 'node_modules', dep), { recursive: true });
    const stagedEntry = path.join(stagedPkgDir, 'dist/cli.js');
    cpSync(nodeEntry, stagedEntry);
    writeFileSync(path.join(stagedPkgDir, 'package.json'), JSON.stringify({ name: '@helmx/node', version: '0.99.0', type: 'module', bin: { 'helmx-node': './dist/cli.js' } }), 'utf8');
    writeFileSync(path.join(dataDir, 'current.json'), JSON.stringify({ version: '0.99.0', updatedAt: new Date().toISOString(), entries: { entryPath: stagedEntry } }), 'utf8');
    const delegated = H.spawnNode([nodeEntry, 'status', '--json'], { cwd: dataDir, env: launcherEnv });
    assert.equal(delegated.status, 0, delegated.stderr);
    const dj = JSON.parse(delegated.stdout) as { version?: string; launcherVersion?: string; launcherWarning?: string };
    assert.deepEqual({ version: dj.version, launcherVersion: dj.launcherVersion, launcherWarning: dj.launcherWarning }, { version: '0.99.0', launcherVersion: launcherPkg.version, launcherWarning: undefined });
  });
});

test('node tarball acceptance: npm pack → npm install -g into an isolated prefix → installed bin runs with its two dependencies', { timeout: 240_000 }, async (t) => {
  if (process.env.PAYLOAD_NPM_SMOKE !== '1') t.skip('the real npm network acceptance runs as a dedicated CI step with PAYLOAD_NPM_SMOKE=1');
  if (process.platform === 'win32') t.skip('bin link execution via shebang is verified on POSIX lanes');
  const distPkg = H.readJson(path.join(H.nodeStagingDir, 'package.json'));
  await H.verifyGlobalTarballInstall({
    tempPrefix: 'helmx-node-tgz-', srcDir: H.nodeStagingDir, pkgName: H.nodePackageName, binName: 'helmx-node',
    entryRel: 'dist/cli.js', usageRe: /Usage: helmx-node <command>/, installTimeout: 180_000,
    checkInstalled: (dir) => {
      for (const [name, spec] of Object.entries<string>(distPkg.dependencies)) {
        assert.equal(H.readJson(path.join(dir, 'node_modules', name, 'package.json')).version, spec);
      }
    },
  });
});

test('end-to-end: npm pack → isolated npm install → check → start really launches the Hub (outside the repository)', { timeout: 240_000 }, async (t) => {
  if (process.env.PAYLOAD_NPM_SMOKE !== '1') t.skip('the real npm network acceptance runs as a dedicated CI step with PAYLOAD_NPM_SMOKE=1');
  await H.withTempOutsideRepo('helmx-payload-e2e-', async (outsideRoot) => {
    const tgz = H.packArtifact(H.stagingDir, path.join(outsideRoot, 'pack'));
    H.assertTarballLayout(
      tgz, outsideRoot,
      ['package/manifest.json', 'package/start.mjs', 'package/package.json', 'package/cli/dist/index.js', 'package/web/dist/index.html', ...H.ARCHIVED_PKGS.map((p) => `package/${p}.tgz`)],
      { checkNoDotDot: true, minMembers: 10 },
    );

    const extracted = path.join(outsideRoot, 'extracted');
    H.extractTar(tgz, extracted, outsideRoot, 60_000);
    H.runCommand('npm', ['install', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund'], extracted, 300_000);
    for (const pkg of H.ARCHIVED_PKGS) assert.equal(lstatSync(path.join(extracted, 'node_modules', '@helmx', pkg)).isSymbolicLink(), false);
    const extractDir = path.join(outsideRoot, 'release');
    renameSync(extracted, extractDir);
    for (const pkg of H.ARCHIVED_PKGS) assert.ok(existsSync(path.join(extractDir, 'node_modules', '@helmx', pkg, 'dist', pkg === 'hub' ? 'main.js' : 'index.js')));

    const env = H.envWithoutNodePath();
    const check = H.spawnNode([path.join(extractDir, 'start.mjs'), 'check'], { cwd: extractDir, env, timeout: 120_000 });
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

      const cliStatus = spawnSync(
        process.platform === 'win32' ? process.execPath : path.join(dataDir, 'bin', 'helmx'),
        process.platform === 'win32' ? [path.join(extractDir, 'cli', 'dist', 'index.js'), 'status', '--json'] : ['status', '--json'],
        { cwd: extractDir, encoding: 'utf8', timeout: 50_000, env: { ...env, HELMX_HUB_URL: base, HELMX_TOKEN: token } },
      );
      assert.equal(cliStatus.status, 0, cliStatus.stderr);
      const cliBody = JSON.parse(cliStatus.stdout) as Record<string, unknown>;
      assert.deepEqual({ configured: cliBody['configured'], authenticated: cliBody['authenticated'] }, { configured: true, authenticated: true });
    });
  });
});

test('payload prebuilt mermaid: unpacked plugins.tgz serves mermaid & chunks without node_modules/mermaid or buildProvider', async () => {
  await H.withTempOutsideRepo('helmx-payload-mermaid-', async (outsideRoot) => {
    const isoPlugins = path.join(outsideRoot, 'plugins');
    const dataDir = path.join(outsideRoot, 'data');
    mkdirSync(dataDir, { recursive: true });
    H.extractTar(path.join(H.stagingDir, 'plugins.tgz'), isoPlugins, outsideRoot);
    for (const pkg of ['protocol', 'env-io']) {
      H.extractTar(path.join(H.stagingDir, `${pkg}.tgz`), path.join(isoPlugins, 'node_modules/@helmx', pkg), outsideRoot);
    }
    assert.ok(existsSync(path.join(isoPlugins, 'dist/mermaid/dist-client/manifest.json')));
    assert.ok(existsSync(path.join(isoPlugins, 'dist/notes/dist-client/manifest.json')));
    cpSync(realpathSync(path.join(H.repoRoot, 'packages/protocol/node_modules/typebox')), path.join(isoPlugins, 'node_modules/typebox'), { recursive: true });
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
      for (const re of [/NotesLibraryScreen/, /ComposerCaptureMenuItem/, /__helmx_shared_ui/, /MarkdownEditor/]) assert.match(notesBundle.code, re);
      assert.equal(Object.keys(notesBundle.chunks ?? {}).length, 0);
      assert.doesNotMatch(notesBundle.code, /@milkdown\//);
    } finally {
      await host.dispose();
    }
  });
});

test('cli golden sequence: installed helmx updates from a real payload tarball, health-gates, and stops', { timeout: 600_000 }, async (t) => {
  if (process.env.PAYLOAD_NPM_SMOKE !== '1') t.skip('the real npm network acceptance runs as a dedicated CI step with PAYLOAD_NPM_SMOKE=1');
  if (process.platform === 'win32') t.skip('bin link execution via shebang is verified on POSIX lanes');
  const payloadPkg = H.readJson(path.join(H.stagingDir, 'package.json'));
  await H.withTempOutsideRepo('helmx-cli-golden-', async (outsideRoot) => {
    const installRoot = path.join(outsideRoot, 'install-root');
    const dataDir = path.join(outsideRoot, 'hub-data');
    let binPath = '';
    try {
      const packDir = path.join(outsideRoot, 'pack');
      const [cliTgz, payloadTgz] = [H.packArtifact(H.cliStagingDir, packDir), H.packArtifact(H.stagingDir, packDir)];
      binPath = H.installGlobalTarball(cliTgz, outsideRoot, 'helmx').binPath;
      const port = await H.freePort();
      const updateEnv = H.envWithoutNodePath({
        HELMX_HUB_INSTALL_ROOT: installRoot, HELMX_HUB_URL: `http://127.0.0.1:${port}`,
        HELMX_PORT: String(port), HELMX_HOST: '127.0.0.1', HELMX_DATA_DIR: dataDir,
      });
      delete updateEnv.HELMX_TOKEN;
      const runCli = (args: string[], timeout = 50_000) => spawnSync(binPath, args, { cwd: outsideRoot, encoding: 'utf8', timeout, env: updateEnv });

      assert.equal(runCli(['update', '--tarball', payloadTgz, '--version', payloadPkg.version], 420_000).status, 0);
      const status = runCli(['status', '--json']);
      assert.equal(status.status, 0, status.stderr);
      const snapshot = JSON.parse(status.stdout).localHub;
      assert.ok(snapshot?.running);
      assert.deepEqual({ version: snapshot.current?.version, port: snapshot.running.port, alive: snapshot.running.alive, healthy: snapshot.running.healthy }, { version: payloadPkg.version, port, alive: true, healthy: true });
      assert.ok(existsSync(path.join(installRoot, 'releases', payloadPkg.version)) && existsSync(path.join(installRoot, 'logs', 'hub.log')));

      const pluginDir = path.join(outsideRoot, 'client-fixture');
      mkdirSync(pluginDir);
      writeFileSync(path.join(pluginDir, 'plugin.json'), JSON.stringify({ id: 'client-fixture', clientRoot: '.' }));
      writeFileSync(path.join(pluginDir, 'client.tsx'), 'export function Panel() { return null }\n');
      const compiled = runCli(['plugins', 'build', pluginDir, '--module', 'client.tsx', '--json']);
      assert.equal(compiled.status, 0, compiled.stderr);
      assert.deepEqual(JSON.parse(compiled.stdout).manifest.modules['client.tsx'].exports, ['Panel']);

      assert.equal(runCli(['stop'], 120_000).status, 0);
      const after = runCli(['status', '--json']);
      assert.equal(after.status, 1, after.stdout);
      const afterEnvelope = JSON.parse(after.stderr);
      assert.equal(afterEnvelope.error?.code, 'hub_unreachable');
      assert.deepEqual({ running: afterEnvelope.error?.details?.localHub?.running, version: afterEnvelope.error?.details?.localHub?.current?.version }, { running: null, version: payloadPkg.version });
      assert.ok(readdirSync(path.join(installRoot, 'releases')).length >= 1);
    } finally {
      if (binPath !== '' && existsSync(binPath)) {
        const cleanupEnv = H.envWithoutNodePath({ HELMX_HUB_INSTALL_ROOT: installRoot, HELMX_DATA_DIR: dataDir });
        delete cleanupEnv.HELMX_TOKEN;
        spawnSync(binPath, ['stop'], { cwd: outsideRoot, timeout: 60_000, env: cleanupEnv });
      }
    }
  });
});
