/**
 * `LateBound` contract: the kernel's only forward-reference mechanism for the cyclic service core
 * (see `runtime-services.ts`). These tests lock the two properties the assembly relies on —
 * bind-once and fail-loud — so a regression cannot reintroduce silent `undefined` fallbacks.
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { HelmxError } from '@helmx/protocol'
import { LateBound } from '../src/runtime/late-bound.js'

interface Probe {
  readonly id: string
}

function isInternalError(error: unknown, slotName: string): boolean {
  return (
    error instanceof HelmxError &&
    error.code === 'internal_error' &&
    error.status === 500 &&
    error.message.includes(`'${slotName}'`)
  )
}

test('LateBound reads before bind fail loudly with the slot name (never a silent undefined)', { timeout: 60_000 }, () => {
  const slot = new LateBound<Probe>('nodes')
  assert.throws(
    () => slot.get(),
    (error: unknown) => isInternalError(error, 'nodes') && /read before bind/.test((error as HelmxError).message),
  )
})

test('LateBound bind returns the instance so assembly keeps plain const references and later reads resolve it', { timeout: 60_000 }, () => {
  const slot = new LateBound<Probe>('conversations')
  const instance: Probe = { id: 'svc' }
  const bound = slot.bind(instance)
  assert.ok(bound === instance, 'bind hands back the very instance for use as a const reference')
  assert.ok(slot.get() === instance)
  assert.ok(slot.get() === instance, 'reads are stable across calls')
})

test('LateBound is bind-once: a second binding is rejected and never replaces the live service', { timeout: 60_000 }, () => {
  const slot = new LateBound<Probe>('tracker')
  const first: Probe = { id: 'first' }
  slot.bind(first)
  assert.throws(
    () => slot.bind({ id: 'second' }),
    (error: unknown) => isInternalError(error, 'tracker') && /already bound/.test((error as HelmxError).message),
  )
  assert.ok(slot.get() === first, 'original binding survives the rejected second bind')
})

test('LateBound closures declared before bind resolve the bound instance once assembly fills the slot', { timeout: 60_000 }, () => {
  // Mirrors `events.snapshot` -> core services: a closure created early, invoked only after binding.
  const slot = new LateBound<Probe>('asks')
  const forwardRead = (): string => slot.get().id
  slot.bind({ id: 'bound-later' })
  assert.equal(forwardRead(), 'bound-later')
})
