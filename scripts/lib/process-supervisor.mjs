/**
 * Cross-platform process-tree supervision primitives shared by `scripts/run-tests.mjs`,
 * `scripts/test-suites.mjs`, and `scripts/lib/spawn-checked.mjs`.
 *
 * Building blocks:
 * - Signal exit-code mapping (`SIGNAL_EXIT_CODES`, `signalToExitCode`) following the GNU
 *   `128 + signal` convention;
 * - POSIX detached process-group liveness probing (`groupAlive`, `anyGroupAlive`) and
 *   signaling (`killProcessGroup`);
 * - Cross-platform process-tree termination (`taskkillTree`, `terminateProcessTree`,
 *   `terminateProcessTrees`): `taskkill /PID <pid> /T /F` on Windows, detached PGID
 *   signal + grace-period `SIGKILL` escalation on POSIX;
 * - Drain polling with bounded last-resort backstop (`watchDrain`);
 * - POSIX parent-death watchdog (`createParentDeathWatchdog`) speaking the multi-PID
 *   `+pid` / `-pid` / `ok` stdin protocol so detached child process groups never leak as
 *   orphans if the supervisor itself is `SIGKILL`ed.
 */
import { spawn } from 'node:child_process';

/** GNU `128 + signal` exit-code mapping for forwarded termination signals. */
export const SIGNAL_EXIT_CODES = Object.freeze({
  SIGHUP: 129,
  SIGINT: 130,
  SIGQUIT: 131,
  SIGTERM: 143,
});

export const DEFAULT_GROUP_POLL_MS = 100;
export const DEFAULT_KILL_GRACE_MS = 5_000;
export const DEFAULT_WATCHDOG_ESCALATION_MS = 1_000;

/**
 * Map a terminating POSIX signal name to its GNU `128 + signal` exit code (1 if unknown).
 * @param {NodeJS.Signals | string | null | undefined} signal
 * @returns {number}
 */
export function signalToExitCode(signal) {
  if (!signal) return 1;
  return SIGNAL_EXIT_CODES[/** @type {keyof typeof SIGNAL_EXIT_CODES} */ (signal)] ?? 1;
}

/**
 * Probe whether a POSIX detached process group (`-pid`) still has live members.
 * Only `ESRCH` counts as drained (`EPERM` etc. conservatively count as alive).
 * On Windows, returns `false` (no POSIX process-group signals; use child exit state).
 * @param {number | null | undefined} pid
 * @param {NodeJS.Platform} [platform]
 * @returns {boolean}
 */
export function groupAlive(pid, platform = process.platform) {
  if (platform === 'win32') return false;
  if (pid == null || !Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(-pid, 0);
    return true;
  } catch (err) {
    return /** @type {NodeJS.ErrnoException} */ (err)?.code !== 'ESRCH';
  }
}

/**
 * Return `true` when at least one POSIX detached process group in `pids` still has live members.
 * @param {Iterable<number>} pids
 * @param {NodeJS.Platform} [platform]
 * @returns {boolean}
 */
export function anyGroupAlive(pids, platform = process.platform) {
  if (platform === 'win32') return false;
  for (const pid of pids) {
    if (groupAlive(pid, platform)) return true;
  }
  return false;
}

/**
 * Send a signal to a detached POSIX process group (`-pid`).
 * No-op on Windows or missing/invalid PID; ignores `ESRCH` / already-exited errors.
 * @param {number | null | undefined} pid
 * @param {NodeJS.Signals} [signal]
 * @param {NodeJS.Platform} [platform]
 * @returns {boolean}
 */
export function killProcessGroup(pid, signal = 'SIGTERM', platform = process.platform) {
  if (platform === 'win32' || pid == null || !Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(-pid, signal);
    return true;
  } catch {
    return false;
  }
}

/**
 * Terminate a Windows process tree via `taskkill /PID <pid> /T /F`.
 * @param {number | null | undefined} pid
 * @param {{
 *   label?: string,
 *   captureOutput?: boolean,
 *   onDiag?: (msg: string) => void,
 * }} [opts]
 * @returns {Promise<{ code: number | null, output: string, error: Error | null }>}
 */
export function taskkillTree(pid, opts = {}) {
  const { label, captureOutput = false, onDiag } = opts;
  if (pid == null || !Number.isInteger(pid) || pid <= 0) {
    return Promise.resolve({ code: null, output: '', error: null });
  }
  const report = (msg) => {
    if (onDiag) onDiag(msg);
    else console.error(label ? `[${label}] ${msg}` : msg);
  };
  return new Promise((resolve) => {
    const tk = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], {
      stdio: captureOutput ? ['ignore', 'pipe', 'pipe'] : 'ignore',
    });
    let output = '';
    if (captureOutput) {
      tk.stdout?.on('data', (d) => {
        output += String(d);
      });
      tk.stderr?.on('data', (d) => {
        output += String(d);
      });
    }
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    tk.on('error', (err) => {
      report(`taskkill failed to start: ${err.message}`);
      finish({ code: null, output, error: err });
    });
    tk.on('exit', (code) => {
      if (captureOutput && code !== 0) {
        report(`taskkill exit code ${code}: ${output.trim() || '(no output)'}`);
      }
      finish({ code, output, error: null });
    });
  });
}

/**
 * Terminate one or more owned process trees cross-platform:
 * - Windows: invokes `taskkill /PID <pid> /T /F` for every PID;
 * - POSIX: sends `signal` to each detached process group `-pid`, then escalates all of them
 *   to `SIGKILL` after `graceMs`.
 *
 * @param {Iterable<number | null | undefined>} pids
 * @param {{
 *   signal?: NodeJS.Signals,
 *   graceMs?: number,
 *   label?: string,
 *   captureTaskkillOutput?: boolean,
 *   onDiag?: (msg: string) => void,
 *   unrefGraceTimer?: boolean,
 *   platform?: NodeJS.Platform,
 * }} [opts]
 * @returns {{
 *   graceTimer: ReturnType<typeof setTimeout> | null,
 *   taskkillPromise: Promise<Array<{ code: number | null, output: string, error: Error | null }>> | null,
 *   cancel: () => void,
 * }}
 */
export function terminateProcessTrees(pids, opts = {}) {
  const {
    signal = 'SIGTERM',
    graceMs = DEFAULT_KILL_GRACE_MS,
    label,
    captureTaskkillOutput = false,
    onDiag,
    unrefGraceTimer = false,
    platform = process.platform,
  } = opts;

  /** @type {number[]} */
  const validPids = [];
  const seen = new Set();
  for (const pid of pids) {
    if (typeof pid === 'number' && Number.isInteger(pid) && pid > 0 && !seen.has(pid)) {
      seen.add(pid);
      validPids.push(pid);
    }
  }
  if (validPids.length === 0) {
    return { graceTimer: null, taskkillPromise: null, cancel: () => {} };
  }

  if (platform === 'win32') {
    const taskkillPromise = Promise.all(
      validPids.map((pid) =>
        taskkillTree(pid, { label, captureOutput: captureTaskkillOutput, onDiag }),
      ),
    );
    return { graceTimer: null, taskkillPromise, cancel: () => {} };
  }

  for (const pid of validPids) {
    killProcessGroup(pid, signal, platform);
  }

  /** @type {ReturnType<typeof setTimeout> | null} */
  let graceTimer = null;
  if (typeof graceMs === 'number' && Number.isFinite(graceMs) && graceMs >= 0) {
    graceTimer = setTimeout(() => {
      graceTimer = null;
      for (const pid of validPids) {
        killProcessGroup(pid, 'SIGKILL', platform);
      }
    }, graceMs);
    if (unrefGraceTimer) graceTimer.unref?.();
  }

  return {
    graceTimer,
    taskkillPromise: null,
    cancel: () => {
      if (graceTimer) {
        clearTimeout(graceTimer);
        graceTimer = null;
      }
    },
  };
}

/**
 * Convenience single-PID wrapper around `terminateProcessTrees`.
 * @param {number | null | undefined} pid
 * @param {{
 *   signal?: NodeJS.Signals,
 *   graceMs?: number,
 *   label?: string,
 *   captureTaskkillOutput?: boolean,
 *   onDiag?: (msg: string) => void,
 *   unrefGraceTimer?: boolean,
 *   platform?: NodeJS.Platform,
 * }} [opts]
 * @returns {{
 *   graceTimer: ReturnType<typeof setTimeout> | null,
 *   taskkillPromise: Promise<{ code: number | null, output: string, error: Error | null }> | null,
 *   cancel: () => void,
 * }}
 */
export function terminateProcessTree(pid, opts = {}) {
  const handle = terminateProcessTrees([pid], opts);
  return {
    graceTimer: handle.graceTimer,
    taskkillPromise: handle.taskkillPromise ? handle.taskkillPromise.then((items) => items[0]) : null,
    cancel: handle.cancel,
  };
}

/**
 * Poll `isDrained()` at `pollMs` intervals until it returns `true`, guarded by an optional
 * `lastResortMs` backstop so forced termination always settles deterministically.
 *
 * Guarantees at-most-once settlement: either `onDrained` or `onLastResort` runs, never both.
 *
 * @param {{
 *   isDrained: () => boolean,
 *   onDrained: () => void,
 *   pollMs?: number,
 *   lastResortMs?: number,
 *   unrefLastResort?: boolean,
 *   onLastResort?: () => void,
 *   checkImmediately?: boolean,
 * }} opts
 * @returns {{ cancel: () => void, checkNow: () => boolean }}
 */
export function watchDrain(opts) {
  const {
    isDrained,
    onDrained,
    pollMs = DEFAULT_GROUP_POLL_MS,
    lastResortMs,
    unrefLastResort = false,
    onLastResort,
    checkImmediately = false,
  } = opts;

  let settled = false;
  /** @type {ReturnType<typeof setInterval> | null} */
  let pollTimer = null;
  /** @type {ReturnType<typeof setTimeout> | null} */
  let lastResortTimer = null;

  const cancel = () => {
    settled = true;
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
    if (lastResortTimer) {
      clearTimeout(lastResortTimer);
      lastResortTimer = null;
    }
  };

  const checkNow = () => {
    if (settled) return true;
    if (!isDrained()) return false;
    cancel();
    onDrained();
    return true;
  };

  if (checkImmediately && checkNow()) {
    return { cancel, checkNow };
  }

  pollTimer = setInterval(() => {
    checkNow();
  }, pollMs);

  if (typeof lastResortMs === 'number' && Number.isFinite(lastResortMs) && lastResortMs >= 0) {
    lastResortTimer = setTimeout(() => {
      if (settled) return;
      cancel();
      onLastResort?.();
    }, lastResortMs);
    if (unrefLastResort) lastResortTimer.unref?.();
  }

  return { cancel, checkNow };
}

/**
 * The first stop request owns the exit code and the grace period. After it, leader exit
 * alone cannot settle a POSIX group. On Windows both the child and taskkill must exit.
 * @param {import('node:child_process').ChildProcess} child
 * @param {import('./process-supervisor.d.mts').ChildSupervision} opts
 * @returns {Promise<import('./process-supervisor.d.mts').ChildExit>}
 */
export function superviseChild(child, opts) {
  const { pid } = child;
  const { signal, signals, timeout, cleanupGraceMs, pollMs, lastResortMs, label } = opts;
  return new Promise((resolve, reject) => {
    let stopping = false;
    let done = false;
    let deadline, termination, drain;
    const cleanup = () => {
      done = true;
      clearTimeout(deadline);
      termination?.cancel();
      drain?.cancel();
      for (const name of signals) process.off(name, onSignal);
      signal?.removeEventListener('abort', onAbort);
    };
    const stop = (name, code, reason) => {
      if (stopping || done || pid == null) return;
      stopping = true;
      clearTimeout(deadline);
      if (reason) opts.onStop(reason);
      termination = terminateProcessTree(pid, { signal: name, graceMs: cleanupGraceMs, label, captureTaskkillOutput: true });
      let taskkillDone = !termination.taskkillPromise;
      termination.taskkillPromise?.then(() => { taskkillDone = true; drain.checkNow(); });
      drain = watchDrain({
        pollMs, lastResortMs,
        isDrained: () => process.platform === 'win32'
          ? taskkillDone && (child.exitCode !== null || child.signalCode !== null)
          : !groupAlive(pid),
        onDrained() {
          cleanup();
          resolve({ code, stop: 'drained' });
        },
        onLastResort() {
          console.error(`[${label}] owned group not drained within ${lastResortMs}ms after termination; forcing last-resort settlement.`);
          killProcessGroup(pid, 'SIGKILL');
          child.unref();
          cleanup();
          resolve({ code, stop: 'forced' });
        },
      });
    };
    const onSignal = (name) => stop(name, signalToExitCode(name), `received ${name}`);
    const onAbort = () => stop('SIGTERM', SIGNAL_EXIT_CODES.SIGTERM, null);
    for (const name of signals) process.on(name, onSignal);
    if (timeout) {
      deadline = setTimeout(() => stop('SIGTERM', 124, timeout.reason), timeout.ms);
      deadline.unref();
    }
    child.once('error', (err) => {
      if (done || stopping) return;
      cleanup();
      reject(err);
    });
    child.once('exit', (code, sig) => {
      if (done) return;
      if (stopping) return drain.checkNow();
      const status = code ?? signalToExitCode(sig);
      if (opts.drainOnFailure && status !== 0 && groupAlive(pid)) {
        return stop('SIGTERM', status, `leader exited (${status}) with live workers`);
      }
      cleanup();
      resolve({ code: status, signal: sig });
    });
    if (signal?.aborted) onAbort();
    else signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Build the inline Node script for the detached POSIX parent-death watchdog.
 * Speaks the line-delimited multi-PID protocol on stdin:
 *   `+<pid>\n` -> register detached child PGID
 *   `-<pid>\n` -> unregister detached child PGID
 *   `ok\n`     -> disarm and exit 0 cleanly
 * When stdin reaches EOF without `ok` (e.g. parent `SIGKILL`ed), sends `SIGTERM` to every
 * tracked PGID and escalates any surviving group to `SIGKILL` after `escalationMs`.
 * @param {number} [escalationMs]
 * @returns {string}
 */
export function buildParentDeathWatchdogScript(escalationMs = DEFAULT_WATCHDOG_ESCALATION_MS) {
  const safeEscalationMs =
    typeof escalationMs === 'number' && Number.isFinite(escalationMs) && escalationMs >= 0
      ? Math.floor(escalationMs)
      : DEFAULT_WATCHDOG_ESCALATION_MS;
  return `
    const pids = new Set();
    let ok = false;
    let buf = '';
    const handleLine = (raw) => {
      const line = raw.trim();
      if (!line) return;
      if (line === 'ok') {
        ok = true;
        process.exit(0);
      } else if (line.startsWith('+')) {
        const p = Number(line.slice(1));
        if (Number.isInteger(p) && p > 0) pids.add(p);
      } else if (line.startsWith('-')) {
        const p = Number(line.slice(1));
        pids.delete(p);
      }
    };
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => {
      buf += chunk;
      let nl;
      while ((nl = buf.indexOf('\\n')) !== -1) {
        handleLine(buf.slice(0, nl));
        buf = buf.slice(nl + 1);
      }
    });
    process.stdin.on('end', () => {
      if (buf) handleLine(buf);
      if (ok || pids.size === 0) process.exit(0);
      let anyAlive = false;
      for (const pid of pids) {
        try {
          process.kill(-pid, 'SIGTERM');
          anyAlive = true;
        } catch (err) {
          if (!err || err.code !== 'ESRCH') anyAlive = true;
        }
      }
      if (!anyAlive) process.exit(0);
      setTimeout(() => {
        for (const pid of pids) {
          try { process.kill(-pid, 'SIGKILL'); } catch {}
        }
        process.exit(0);
      }, ${safeEscalationMs});
    });
  `;
}

/**
 * Spawn a detached POSIX parent-death watchdog speaking the multi-PID `+pid`/`-pid`/`ok`
 * protocol. On Windows returns a safe no-op handle.
 * @param {{
 *   platform?: NodeJS.Platform,
 *   env?: NodeJS.ProcessEnv,
 *   escalationMs?: number,
 *   execPath?: string,
 * }} [opts]
 * @returns {{
 *   active: boolean,
 *   pid: number | null,
 *   track: (pid: number | null | undefined) => void,
 *   untrack: (pid: number | null | undefined) => void,
 *   disarm: () => void,
 * }}
 */
export function createParentDeathWatchdog(opts = {}) {
  const {
    platform = process.platform,
    env = process.env,
    escalationMs = DEFAULT_WATCHDOG_ESCALATION_MS,
    execPath = process.execPath,
  } = opts;

  if (platform === 'win32') {
    return {
      active: false,
      pid: null,
      track: () => {},
      untrack: () => {},
      disarm: () => {},
    };
  }

  const watchdogEnv = { ...env };
  delete watchdogEnv.NODE_OPTIONS;

  const watchdog = spawn(execPath, ['-e', buildParentDeathWatchdogScript(escalationMs)], {
    stdio: ['pipe', 'ignore', 'ignore'],
    env: watchdogEnv,
    detached: true,
  });
  watchdog.on('error', () => {});
  watchdog.stdin?.on('error', () => {});
  watchdog.unref();

  let disarmed = false;

  const writeLine = (line) => {
    if (disarmed || !watchdog.stdin || watchdog.stdin.destroyed) return;
    try {
      watchdog.stdin.write(`${line}\n`);
    } catch {
      // Ignore closed pipes
    }
  };

  return {
    active: true,
    pid: watchdog.pid ?? null,
    track(pid) {
      if (typeof pid === 'number' && Number.isInteger(pid) && pid > 0) {
        writeLine(`+${pid}`);
      }
    },
    untrack(pid) {
      if (typeof pid === 'number' && Number.isInteger(pid) && pid > 0) {
        writeLine(`-${pid}`);
      }
    },
    disarm() {
      if (disarmed) return;
      disarmed = true;
      if (!watchdog.stdin || watchdog.stdin.destroyed) return;
      try {
        watchdog.stdin.end('ok\n');
      } catch {
        // Ignore closed pipes
      }
    },
  };
}
