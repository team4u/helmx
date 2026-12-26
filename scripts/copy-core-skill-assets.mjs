#!/usr/bin/env node
import { cpSync, existsSync, rmSync } from 'node:fs';
import path from 'node:path';

export function copyCoreSkillAssets(repoRoot) {
  const source = path.join(repoRoot, 'packages/kernel/src/runtime/core-skills/assets');
  const target = path.join(repoRoot, 'packages/kernel/dist/runtime/core-skills/assets');
  if (!existsSync(source)) throw new Error(`Kernel core skill assets are missing: ${source}`);
  rmSync(target, { recursive: true, force: true });
  cpSync(source, target, { recursive: true });
}

if (import.meta.main) {
  copyCoreSkillAssets(path.resolve(import.meta.dirname, '..'));
}
