import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const UI_HIG_SOURCES = ['.helmx/skills/helmx-ui/SKILL.md', '.helmx/skills/helmx-ui/references/patterns.md'];
const UI_HIG_ASSET_DIR = ['packages', 'kernel', 'src', 'runtime', 'core-skills', 'assets', 'plugin-dev', 'references'];

/**
 * Materialize the repository UI guide as a package asset used by the core `plugin-dev` skill.
 * The guide remains authored in `.helmx/skills/helmx-ui`, while the kernel reads a normal
 * Markdown file in source mode and ships the same file beside its compiled JavaScript.
 * @param {string} repoRoot
 */
export function generateUiHig(repoRoot) {
  const skill = readFileSync(path.join(repoRoot, UI_HIG_SOURCES[0]), 'utf8').replace(/\r\n/g, '\n');
  const patterns = readFileSync(path.join(repoRoot, UI_HIG_SOURCES[1]), 'utf8').replace(/\r\n/g, '\n');
  const frontmatter = /^---\n[\s\S]*?\n---\n+/.exec(skill);
  if (frontmatter === null) throw new Error(`${UI_HIG_SOURCES[0]} is missing its skill frontmatter`);

  const outputDir = path.join(repoRoot, ...UI_HIG_ASSET_DIR);
  mkdirSync(outputDir, { recursive: true });
  const writeIfChanged = (file, content) => {
    if (!existsSync(file) || readFileSync(file, 'utf8') !== content) writeFileSync(file, content, 'utf8');
  };
  writeIfChanged(path.join(outputDir, 'ui-hig.md'), skill.slice(frontmatter[0].length));
  writeIfChanged(path.join(outputDir, 'ui-patterns.md'), patterns);
}

const scriptPath = fileURLToPath(import.meta.url);
if (process.argv[1] && path.resolve(process.argv[1]) === scriptPath) {
  generateUiHig(path.resolve(path.dirname(scriptPath), '..'));
}
