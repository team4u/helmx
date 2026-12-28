#!/usr/bin/env node
/**
 * Dev-time Hub launcher: runs the packages/hub/src/main.ts sources directly via tsx.
 *
 * Resolve workspace imports through tsconfig.dev.json so Hub and its dependencies use
 * one copy of each backend module. Mixing source and compiled copies breaks runtime
 * identity checks such as instanceof. Set the tsx config in Node for cross-platform use.
 */
import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { generateUiHig } from './generate-ui-hig.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const require = createRequire(path.join(repoRoot, 'package.json'));
const pkgPath = require.resolve('tsx/package.json');
const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
const bin = typeof pkg.bin === 'string' ? pkg.bin : pkg.bin?.tsx;
const tsxCli = path.resolve(path.dirname(pkgPath), bin ?? 'dist/cli.mjs');
if (!existsSync(tsxCli)) {
  console.error(`[run-hub] local tsx CLI not found: ${tsxCli} (run pnpm install first)`);
  process.exit(1);
}

const childEnv = { ...process.env };
if (childEnv.TSX_TSCONFIG_PATH === undefined) {
  childEnv.TSX_TSCONFIG_PATH = path.join(repoRoot, 'tsconfig.dev.json');
}

generateUiHig(repoRoot);

const child = spawn(process.execPath, [tsxCli, path.join(repoRoot, 'packages/hub/src/main.ts'), ...process.argv.slice(2)], {
  stdio: 'inherit',
  env: childEnv,
  cwd: process.cwd(),
});

for (const signal of /** @type {const} */ (['SIGINT', 'SIGTERM'])) {
  process.on(signal, () => {
    if (child.exitCode === null && child.signalCode === null) child.kill(signal);
  });
}
child.on('error', (err) => {
  console.error(`[run-hub] failed to start: ${err.message}`);
  process.exitCode = 1;
});
child.on('exit', (code, signal) => {
  process.exitCode = code ?? (signal === 'SIGINT' ? 130 : signal === 'SIGTERM' ? 143 : 1);
});
