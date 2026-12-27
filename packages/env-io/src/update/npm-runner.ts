/** Controlled npm process runner with hard timeout and bounded diagnostic tail. */
import { errorMessageOf } from '@helmx/protocol';
import { DEFAULT_CONTROLLED_OUTPUT_CAP, ensureNodeExecDirInPath, resolveNpmCommand, runControlledProcess } from './process-runner.js';

const NPM_OUTPUT_DIAG_LINES = 40;

export function tailOutputLines(text: string, count = NPM_OUTPUT_DIAG_LINES): string {
  const lines = text.replace(/\r?\n$/, '').split(/\r?\n/).filter((line, idx, arr) => !(idx === arr.length - 1 && line === ''));
  return lines.slice(-count).join('\n');
}

export async function runNpm(args: string[], cwd: string, timeoutMs: number): Promise<void> {
  const npm = resolveNpmCommand({ env: process.env });
  const displayCmd = `npm ${args[0]}`;
  let result;
  try {
    result = await runControlledProcess(npm.command, [...npm.args, ...args], {
      cwd, timeoutMs, env: ensureNodeExecDirInPath(process.env), maxOutputChars: DEFAULT_CONTROLLED_OUTPUT_CAP,
    });
  } catch (error) {
    throw new Error(`${displayCmd} failed to start: ${errorMessageOf(error)}`);
  }
  if (result.timedOut) {
    throw new Error(`${displayCmd} timed out (${timeoutMs}ms) and was terminated; last ${NPM_OUTPUT_DIAG_LINES} lines:\n${tailOutputLines(`${result.stdout}\n${result.stderr}`)}`);
  }
  if (result.code !== 0) {
    throw new Error(`${displayCmd} failed with exit code ${result.code}; last ${NPM_OUTPUT_DIAG_LINES} lines:\n${tailOutputLines(`${result.stdout}\n${result.stderr}`)}`);
  }
}
