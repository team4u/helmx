---
name: helmx-troubleshooting
description: Use when running long test suites, merging worktrees, debugging UI/production discrepancies, or hitting happy-dom/Radix/TypeScript/worktree gotchas in the helmx repository.
---

# Helmx Engineering & Troubleshooting Playbook

## 1. Verification Gates & Worktrees

- `pnpm test:all` fits the 1800s bash cap (unit ~25–30s + integration ~40–45s on this machine, measured 2026-11-29): run it in the foreground with an explicit `timeoutMs` and read the exit code; never detach with `nohup`/`setsid`/`&` and poll with `sleep`/`tail` across tool calls, and never split suites into parallel background batches.
- Parallel branches / subagents should run `pnpm check:changed` (~10–25s) or package-scoped tests during iteration and reserve full `pnpm verify` for the single integration merge worktree so concurrent worktrees do not thrash host CPU past the 1800s cap.
- Waiting on GitHub Actions CI: first confirm the new `runId` matching the pushed `headSha` (avoid grabbing the previous run right after `git push`), then run a single foreground `gh run watch <id> --exit-status` with `timeoutMs: 600000` (if still `in_progress` at 600s, re-run `gh run watch <id> --exit-status` on the same ID; if the top-level conversation has parallel work, delegate the watch to a background `subagent`). Never poll `gh run view`/`list` in `sleep` loops.
- Fast day-to-day feedback: `pnpm test:unit` (~25–30s) and `pnpm check:changed`.
- First run in a fresh worktree: `pnpm install --prefer-offline && pnpm build`.
- Before killing any `test-suites` / `node` process found by inspection, check full `ps` argv for the worktree path — another agent's worktree may be running its own gate.

## 2. Merge Verification Shortcuts

- After `git merge --no-ff <branch>` into `main`, if `git rev-parse HEAD^{tree}` matches the verified branch tree byte-for-byte, no redundant full rerun is needed.
- If `main` advanced concurrently during worktree verification, check that both sides' changed files do not intersect, then run `pnpm build` + affected tests on the merged tree before pushing.
- Parallel slices can be integrated cleanly via same-origin `cherry-pick` so git deduplicates shared commits.

## 3. UI & Production Debugging

- **Two UI surfaces disagree**: compare the ruling function vs the fed facts first (same vocabulary over different inputs is the most common split).
- **UI appears unresponsive**: inspect server-side facts first (timestamps, batching, state transitions) before blaming projection or rendering.
- **User reports "still unchanged"**: verify `docker inspect helmx-hub` image build/start time and container `dist` against `git log` before assuming a semantic bug.
- **Read-only production inspection**: `HELMX_TOKEN` and `HELMX_HUB_URL` work directly with `curl` against production HTTP/SSE; for SQLite inspection use `python3` (`sqlite3` CLI is not installed; tokens are stored as digests only).

## 4. Test, Happy-DOM, Radix & TypeScript Gotchas

- `node:assert/strict`'s `assert.equal` carries `asserts` narrowing: for DOM null assertions use `assert.ok(x === null)` to avoid `never` narrowing traps.
- Radix Dialog in happy-dom tests: pass `inline: true` to assert inside the test container without portal chasing.
- Happy-dom interactive Radix overlays (`Select`, `DropdownMenu`, `HostStoreProviders`): dynamically `await import(...)` modules that pull in `@helmx/plugin-client` **after** `ensureHappyDom()`, and open menus with `new PointerEvent('pointerdown', { button: 0, bubbles: true, cancelable: true })`.
- TypeScript `Array.prototype.find()` narrowing does not persist inside nested callbacks — bind to a `const` or assert before the closure.
- TypeScript TS7022 (`implicitly has type 'any'`) reported on an unrelated later symbol: a `const` inferred as `string | undefined` and narrowed through `assert.ok(...)` hits control-flow circularity when next referenced inside an `await fetch` template literal. Converge to a non-nullable type first (`const token = body?.token ?? ''` + `assert.ok(token.length > 0)`). The error position does not point at the cause — bisect by substituting the referenced identifier with a literal.
- `GET /api/auth/status` is exempt from the `503 hub_starting` gate (two-phase boot): it only proves the HTTP listener is up, not that `kernel.start()` finished. Smoke tests and scripts must wait out `503 hub_starting` on gated routes — retry only that code, fail on any other non-200.
- Deterministic timing-window tests: widen the window with injectable seams (e.g. deferred `fetchFn`) rather than betting on fixed `sleep`.
- Web server-clock offset (`src/lib/server-clock.ts`, observed from SSE `live.updatedAt` / handshake `serverTime`) is module-level state that survives across files in a shared DOM worker: fixture timestamps such as `updatedAt: 2` push the offset to ≈ local time, so a later file's `serverNow()` returns a tiny number and hook-driven elapsed readouts (waiting stopwatch, run timer) silently vanish — order-dependent, invisible standalone, and reproduced on every CI run once vitest's duration cache pins the file order. The DOM-pool setup (`scripts/vitest-dom-setup.mjs`) resets it before every test because setup files re-run per file; side-effect modules such as `register-happy-dom.ts` are cached per worker, so hooks registered there never reach later files. In tests that assert elapsed text keep `serverNow()` rather than `Date.now()` so both sides read the same clock.
- Test process aborts with `InternalCallbackScope::Close: Assertion failed: (env_->execution_async_id()) == (0)` (exit 134, the whole shard worker dies, no failing-test output): Node 24.x (through 24.22.3; upstream nodejs/node#65667, v24 backport #67703 pending) swallows any exception thrown by a `process.nextTick` callback drained right after an `fs.mkdtemp` / `fs.mkdir({ recursive: true })` completion and leaves the async-context stack unbalanced under `node:test` (cross-platform; a 5-line repro is `await fs.mkdtemp(...)` + `process.nextTick(() => { throw ... })`). Hunt the swallowed throw, not the transport: typical sources are `server.listen(path)` / `net.connect(...)` without an `'error'` listener — on Windows a non-`\\.\pipe\` socket path fails with `EACCES`, so attach `'error'` before every `listen`/`connect`. Triage with `windows-triage.yml` (`-f node_version=` to switch Node).
- Package-local scripts: run `pnpm exec tsx` from inside the owning package directory (workspace deps do not resolve from repo root); run lint via repo root `pnpm lint` (or inside package dir) rather than `pnpm --filter <pkg> exec oxlint`.
- Known non-regression `main` flakes (re-run standalone before chasing): `url-hash-screen-params` bare run ("React is not defined", passes under `test:unit`/`test:all`), `packages/cli/test/check-changed.test.ts` SIGKILL PID marker race under heavy load (passes standalone).

## 5. Web Extensions & Forked Worktrees

- `timelineRenderer` is global with no scope isolation and returning `null` does not fall back to default rendering: claim entries strictly via `meta.renderer` + `kinds`, never by loose text sniffing.
- Navigation triggered from inside a drawer must close the drawer first (`store.openTarget` handles this uniformly).
- Fast Refresh: `.tsx` files may only export React components and TS types — move pure functions/constants to sibling `.ts` modules.
- Spawning a `fork` subagent with a custom `cwd` can pin the parent session's bash `cwd` to that path; if a removed worktree causes bash `spawn_error`, recreating the directory (e.g. writing and then deleting a placeholder file) restores bash execution.
