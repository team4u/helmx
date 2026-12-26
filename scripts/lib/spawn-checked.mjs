/**
 * Managed child-process executor: the single process channel through which check-changed runs
 * typecheck / test commands sequentially.
 *
 * Why not bare spawn + child.kill: this repo's test discipline requires "no script process
 * ever leaves orphans". It shares the mechanism of scripts/run-tests.mjs to guarantee the
 * whole process tree can be terminated, but with stricter semantics:
 *   - leader exit ≠ whole group stopped: on POSIX the liveness of the owned process group
 *     (detached PGID) is polled continuously; while any member remains (e.g. a grandchild
 *     ignoring SIGTERM) it never settles early;
 *   - the child may itself be a supervisor (e.g. run-tests.mjs creates its own detached child
 *     group G2 and drains G2 before exiting after a signal): the outer layer only supervises
 *     its own owned group G1, which stays non-empty until the child finishes draining G2
 *     (leader exit does not settle); the outer layer grants a generous self-cleanup window
 *     (default 25s, covering the child's internal 5s grace + 15s last-resort) before
 *     escalating to SIGKILL on G1; if it is still non-empty, a bounded last-resort applies:
 *     final SIGKILL + unref, then settle by signal code (never just resolve while keeping a
 *     live child handle pinning the process);
 *   - Windows: no process-group signals; taskkill /PID <pid> /T /F kills the whole tree of
 *     the owned ChildProcess, waits for taskkill to finish and honestly reports its exit code
 *     and output (failure diagnostics are never swallowed);
 *   - repeated SIGINT/SIGTERM are idempotent: only one round of timers is ever created.
 * Exit codes pass through honestly: a child exiting by code returns it verbatim; termination
 * by signal settles as 128+signal (the GNU timeout convention).
 *
 * Package-manager invoke resolution (resolvePackageManagerInvoke): on Windows spawn('pnpm')
 * is unusable with shell:false due to .cmd resolution (EINVAL); prefer constructing argv from
 * the npm_execpath injected by pnpm and never concatenate shell strings: .js/.cjs/.mjs entries
 * run under the current Node after suffix validation; pnpm.exe (the executable launcher
 * injected by the official standalone install) is a real executable and is spawned directly;
 * everything else falls back.
 */
import { spawn } from 'node:child_process';
import { DEFAULT_GROUP_POLL_MS, superviseChild } from './process-supervisor.mjs';

/** Default termination timeline (milliseconds); tests may inject shorter values via the timings parameter. */
export const DEFAULT_KILL_TIMINGS = {
  pollMs: DEFAULT_GROUP_POLL_MS, // poll interval for owned-group liveness
  cleanupGraceMs: 25_000, // window for the child supervisor to self-clean (run-tests: 5s grace + 15s last-resort) before SIGKILL escalation
  lastResortMs: 45_000, // overall fallback: settle forcibly when due; never wait forever
};

/**
 * @typedef {{ cmd: string, args: string[], label: string }} ManagedCommand
 * @typedef {{ pollMs?: number, cleanupGraceMs?: number, lastResortMs?: number }} KillTimings
 */

/**
 * Resolve the package-manager invoke argv usable in this repo (cross-platform, no shell involved).
 * @param {NodeJS.ProcessEnv} env
 * @returns {{ cmd: string, args: string[] }}
 */
export function resolvePackageManagerInvoke(env = process.env) {
  const execPath = env.npm_execpath;
  // A pnpm run child process always carries npm_execpath pointing at the package-manager JS
  // entry; run it under the current Node after suffix validation, avoiding the Windows .cmd
  // resolution problem and the shell-string injection surface. Abnormal values fall back to
  // pnpm on PATH (POSIX shebangs spawn directly; for direct node invocations of scripts on
  // Windows, enter through a pnpm script).
  if (typeof execPath === 'string' && /\.(cjs|mjs|js)$/.test(execPath)) {
    return { cmd: process.execPath, args: [execPath] };
  }
  // The npm_execpath injected by the official pnpm standalone install (common on Windows)
  // points at the pnpm.exe executable launcher: an .exe is a real executable, not a .cmd
  // script — no shell, no injection surface, the same trust level as the .cjs branch, so
  // spawn it directly; falling back to bare 'pnpm' would resolve to pnpm.cmd on Windows and
  // hit EINVAL. basename splits on both separators: POSIX path.basename does not recognize
  // backslashes and cannot parse Windows paths.
  if (typeof execPath === 'string' && execPath.split(/[\\/]/).pop()?.toLowerCase() === 'pnpm.exe') {
    return { cmd: execPath, args: [] };
  }
  return { cmd: 'pnpm', args: [] };
}

/**
 * Run a single command and return detailed exit + optional captured output.
 * @param {ManagedCommand} command
 * @param {{ cwd?: string, env?: NodeJS.ProcessEnv, timings?: KillTimings, capture?: boolean, signal?: AbortSignal, handleSignals?: boolean }} [opts]
 * @returns {Promise<{ code: number, stdout: string, stderr: string, output: string }>}
 */
export async function runManagedCommandDetailed(command, opts = {}) {
  const { cwd = process.cwd(), env = process.env, timings, capture, signal, handleSignals = true } = opts;
  if (signal?.aborted) return { code: 143, stdout: '', stderr: '', output: '' };
  const child = spawn(command.cmd, command.args, {
    cwd, env, stdio: capture ? ['ignore', 'pipe', 'pipe'] : 'inherit', detached: process.platform !== 'win32',
  });
  const chunks = { stdout: [], stderr: [], output: [] };
  if (capture) {
    for (const key of ['stdout', 'stderr']) {
      child[key].on('data', buf => {
        chunks[key].push(buf);
        chunks.output.push(buf);
      });
    }
  }
  let code;
  try {
    const exit = await superviseChild(child, {
      ...DEFAULT_KILL_TIMINGS, ...timings, label: command.label, signal,
      signals: handleSignals ? ['SIGINT', 'SIGTERM'] : [],
      onStop: reason => console.error(`[${command.label}] ${reason}, terminating the child process tree (pid ${child.pid}) and waiting for its own cleanup to finish`),
    });
    code = exit.code;
  } catch (err) {
    console.error(`[${command.label}] failed to start: ${err.message}`);
    code = 127;
  }
  const text = parts => Buffer.concat(parts).toString('utf8');
  return { code, stdout: text(chunks.stdout), stderr: text(chunks.stderr), output: text(chunks.output) };
}

/**
 * Run a single command and return its real exit code (0 means success).
 * @param {ManagedCommand} command
 * @param {{ cwd?: string, env?: NodeJS.ProcessEnv, timings?: KillTimings, signal?: AbortSignal, handleSignals?: boolean }} [opts]
 * @returns {Promise<number>}
 */
export async function runManagedCommand(command, opts = {}) {
  const res = await runManagedCommandDetailed(command, opts);
  return res.code;
}

/** Format a millisecond duration compactly for gate stage diagnostics. */
export function formatDurationMs(ms) {
  if (!Number.isFinite(ms) || ms < 0) return '0ms';
  return ms < 1000 ? `${Math.round(ms)}ms` : `${(ms / 1000).toFixed(1)}s`;
}

/**
 * Run the command list sequentially with per-stage timing: stop at the first failure and return
 * its exit code verbatim along with every executed stage's result; return code 0 when all pass.
 * @param {ManagedCommand[]} commands
 * @param {{ cwd: string, env?: NodeJS.ProcessEnv, timings?: KillTimings }} opts
 * @returns {Promise<{ code: number, totalMs: number, stages: Array<{ label: string, code: number, durationMs: number }> }>}
 */
export async function runSequentiallyDetailed(commands, opts) {
  const startAll = performance.now();
  /** @type {Array<{ label: string, code: number, durationMs: number }>} */
  const stages = [];
  for (const cmd of commands) {
    console.error(`\n[check-changed] ▶ ${cmd.label}`);
    const t0 = performance.now();
    const code = await runManagedCommand(cmd, opts);
    const durationMs = performance.now() - t0;
    stages.push({ label: cmd.label, code, durationMs });
    if (code !== 0) {
      console.error(
        `[check-changed] ✗ ${cmd.label} failed with exit code ${code} (${formatDurationMs(durationMs)}; remaining commands skipped)`,
      );
      return { code, totalMs: performance.now() - startAll, stages };
    }
    console.error(`[check-changed] ✓ ${cmd.label} passed (${formatDurationMs(durationMs)})`);
  }
  return { code: 0, totalMs: performance.now() - startAll, stages };
}
