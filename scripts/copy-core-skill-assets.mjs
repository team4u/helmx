#!/usr/bin/env node
import { cpSync, existsSync, rmSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export function copyCoreSkillAssets(repoRoot) {
  const source = path.join(repoRoot, 'packages/kernel/src/runtime/core-skills/assets');
  const target = path.join(repoRoot, 'packages/kernel/dist/runtime/core-skills/assets');
  if (!existsSync(source)) throw new Error(`Kernel core skill assets are missing: ${source}`);
  rmSync(target, { recursive: true, force: true });
  cpSync(source, target, { recursive: true });
}

const scriptPath = fileURLToPath(import.meta.url);
if (process.argv[1] && path.resolve(process.argv[1]) === scriptPath) {
  copyCoreSkillAssets(path.resolve(path.dirname(scriptPath), '..'));
}
