---
name: helmx-troubleshooting
description: Use when running long test suites, merging worktrees, debugging UI/production discrepancies, or hitting happy-dom/Radix/TypeScript/worktree gotchas in the helmx repository.
---

# Helmx Engineering & Troubleshooting Playbook

Gate commands, foreground / CI-waiting discipline, worktree ownership, and test-hygiene red lines live in `AGENTS.md` §1 / §5 / §6 and are backed by deterministic guards: types, regression tests, `scripts/lib/test-hygiene.mjs` (`pnpm check:hygiene`), and contract tests such as `packages/kernel/test/package-boundaries.test.ts`. This skill keeps only the judgment-dependent residue. When a fix removes a gotcha's design cause or a deterministic guard starts covering it, delete the entry or shrink it to a pointer; never append one rule per fix (defect-sedimentation ladder, AGENTS §5).

## 1. Timing Baselines & Merge Shortcuts

- `pnpm test:all` fits the 1800s bash cap (`pnpm verify` ≈ 70s for ~700 test files on an otherwise idle dev host, measured 2026-12), so full gates run in the foreground as one run.
- Suspected flake: rerun the single file with `node scripts/run-tests.mjs <file>` first to pin down the reproduction condition. A standalone pass does not clear it: suite-only regressions (shared worker state, concurrency, resource cleanup) also pass standalone. Reproduce the original failing combination — same suite tier, `TEST_CONCURRENCY`, shard / worker order, Node / platform — before calling it an ordering / load flake; a failure that passes only with `--force-process-isolation` points to state leaked between files, and one that recurs under the original conditions is a regression to chase.
- After `git merge --no-ff <branch>` into `main`, if `git rev-parse HEAD^{tree}` matches the verified branch tree byte-for-byte, no redundant full rerun is needed.
- If `main` advanced concurrently during worktree verification, confirm the two sides' changed files do not intersect, then run `pnpm build` + affected tests on the merged tree before pushing.
- Parallel slices integrate cleanly via same-origin `cherry-pick`, letting git deduplicate shared commits.

## 2. UI & Production Debugging

- **Two UI surfaces disagree**: compare the ruling function against the facts fed into it first (same vocabulary over different inputs is the most common split).
- **UI appears unresponsive**: inspect server-side facts (timestamps, batching, state transitions) before blaming projection or rendering.
- **User reports "still unchanged"**: verify `docker inspect helmx-hub` image build/start time and the container's `dist` against `git log` before assuming a semantic bug.
- **Read-only production inspection**: `HELMX_TOKEN` and `HELMX_HUB_URL` work directly with `curl` against production HTTP/SSE; inspect SQLite with `python3` (`sqlite3` CLI is not installed; tokens are stored as digests only).

## 3. Test, Happy-DOM, Radix & TypeScript Gotchas

- Radix `Dialog` in happy-dom tests: pass `inline: true` to assert inside the test container instead of chasing portals.
- Happy-dom interactive Radix overlays (`Select`, `DropdownMenu`, `HostStoreProviders`): `await import(...)` modules that pull in `@helmx/plugin-client` **after** `ensureHappyDom()`, and open menus with `new PointerEvent('pointerdown', { button: 0, bubbles: true, cancelable: true })`.
- Web server-clock offset (`src/lib/server-clock.ts`, observed from SSE `live.updatedAt` / handshake `serverTime`) is module-level state that survives across files in a shared DOM worker. The DOM-pool setup (`scripts/vitest-dom-setup.mjs`) resets it before every test — setup files re-run per file, whereas hooks registered in the cached `register-happy-dom.ts` side-effect module never reach later files — so fixture timestamps no longer leak between files; tests that assert elapsed text must still read `serverNow()`, not `Date.now()`, so both sides share one clock.
- `GET /api/auth/status` is exempt from the `503 hub_starting` gate (two-phase boot): a 200 there proves only that the listener is up. Smoke tests wait out `503 hub_starting` on gated routes — retry only that code, fail on any other non-200.
- TypeScript `Array.prototype.find()` narrowing does not persist inside nested callbacks — bind to a `const` or assert before the closure.
- TypeScript TS7022 (`implicitly has type 'any'`) reported on an unrelated later symbol: a `const` inferred as `string | undefined` and narrowed through `assert.ok(...)` hits control-flow circularity when next referenced inside an `await fetch` template literal. Converge to a non-nullable type first (`const token = body?.token ?? ''` + `assert.ok(token.length > 0)`). The error position does not point at the cause — bisect by substituting the identifier with a literal.
- Node 24.x (reproduced on 24.12.0 and 24.22.3; upstream nodejs/node#65667, v24 backport #67703) swallows an exception thrown by a `process.nextTick` callback drained right after an `fs.mkdtemp` / `fs.mkdir({ recursive: true })` completion and leaves the async-context stack unbalanced. Symptom: `InternalCallbackScope::Close: Assertion failed: (env_->execution_async_id()) == (0)`, exit 134, the whole shard worker dies with no failing-test output (observed under the former `node:test` runner; the mechanism is in Node itself). Hunt the swallowed throw, not the transport: typical sources are `server.listen(path)` / `net.connect(...)` without an `'error'` listener — on Windows a non-`\\.\pipe\` socket path fails with `EACCES` — so attach `'error'` before every `listen` / `connect`. Triage with `windows-triage.yml` (`-f node_version=` to switch Node).
- Package-local scripts: run `pnpm exec tsx` from inside the owning package directory (workspace deps do not resolve from the repo root); lint via repo-root `pnpm lint`.

## 4. Web Extensions & Forked Worktrees

- `timelineRenderer` is global with no scope isolation and returning `null` does not fall back to default rendering: claim entries strictly via `meta.renderer` + `kinds`, never by loose text sniffing.
- Route-driven details follow the owning screen target. Navigate with `store.openTarget` to update the target and dismiss its detail dialog together.
- Spawning a `fork` subagent with a custom `cwd` can pin the parent session's bash `cwd` to that path; if a removed worktree causes bash `spawn_error`, recreating the directory (e.g. writing and then deleting a placeholder file) restores bash execution.
