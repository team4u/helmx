/**
 * Conversation status contract: `CONVERSATION_STATUSES` is the single source for the
 * `ConversationStatus` union, the exact-membership guard used at untrusted boundaries (kernel
 * list-filter guard, hook payload validation, CLI) and the HTTP list-query TypeBox enum — all
 * three must agree, and the browser entry must carry the same runtime constants as the root.
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import * as browserExports from '../src/browser.js'
import * as rootExports from '../src/index.js'
import { CONVERSATION_DTO_SCHEMAS, CONVERSATION_STATUSES, HelmxError, REQUEST_SCHEMAS, isConversationStatus, validateOrThrow } from '../src/index.js'

const CANONICAL = ['working', 'blocked', 'done', 'idle', 'error'] as const

describe('CONVERSATION_STATUSES / isConversationStatus', () => {
  it('locks the five-state machine in canonical order without duplicates', { timeout: 60_000 }, () => {
    assert.deepEqual([...CONVERSATION_STATUSES], CANONICAL)
    assert.equal(new Set(CONVERSATION_STATUSES).size, CANONICAL.length)
  })

  it('accepts exactly the five statuses and never coerces non-members', { timeout: 60_000 }, () => {
    for (const status of CANONICAL) assert.equal(isConversationStatus(status), true, status)
    for (const bad of ['paused', 'Working', 'done ', '', ['working'], null, undefined, 1, { status: 'idle' }]) {
      assert.equal(isConversationStatus(bad), false, String(bad))
    }
  })

  it('is exported identically by the root and browser entries', { timeout: 60_000 }, () => {
    assert.equal(browserExports.CONVERSATION_STATUSES, rootExports.CONVERSATION_STATUSES)
    assert.equal(browserExports.isConversationStatus, rootExports.isConversationStatus)
  })
})

describe('conversationListQuery status enum', () => {
  it('is derived from CONVERSATION_STATUSES: every status passes while unknown or non-string values are rejected', { timeout: 60_000 }, () => {
    assert.deepEqual(REQUEST_SCHEMAS.conversationListQuery.properties.status.enum, [...CANONICAL])
    for (const status of CANONICAL) {
      assert.doesNotThrow(() => validateOrThrow(REQUEST_SCHEMAS.conversationListQuery, { status }, 'list query'))
    }
    for (const bad of ['paused', 'WORKING', '1.0', 1, ['idle'], null]) {
      assert.throws(
        () => validateOrThrow(REQUEST_SCHEMAS.conversationListQuery, { status: bad }, 'list query'),
        (err: unknown) => err instanceof HelmxError && err.code === 'validation_error',
        `status=${JSON.stringify(bad)}`,
      )
    }
  })

  it('documents mutual exclusivity on parentConversationId, topLevelOnly, and all without JSON Schema not/allOf', { timeout: 60_000 }, () => {
    const schema = REQUEST_SCHEMAS.conversationListQuery
    assert.equal('not' in schema, false)
    assert.equal('allOf' in schema, false)
    const props = schema.properties as Record<string, { description?: string }>
    assert.match(props.parentConversationId?.description ?? '', /mutually exclusive.*topLevelOnly.*all/i)
    assert.match(props.topLevelOnly?.description ?? '', /mutually exclusive.*parentConversationId.*all/i)
    assert.match(props.all?.description ?? '', /mutually exclusive.*parentConversationId.*topLevelOnly/i)
  })
})

describe('CONVERSATION_DTO_SCHEMAS.summary status enum', () => {
  it('is derived from CONVERSATION_STATUSES: every status passes while unknown or non-string values are rejected', { timeout: 60_000 }, () => {
    assert.deepEqual(CONVERSATION_DTO_SCHEMAS.summary.properties.status.enum, [...CANONICAL])
    const base = {
      id: 1,
      title: 't',
      profileId: 'assistant',
      tags: [],
      cwd: '/tmp',
      model: 'm',
      thinkingLevel: '',
      stateChangeSeq: 1,
      completionSeq: 0,
      unread: false,
      pinned: false,
      pendingAskCount: 0,
      createdAt: 1,
      updatedAt: 1,
    }
    for (const status of CANONICAL) {
      assert.doesNotThrow(() => validateOrThrow(CONVERSATION_DTO_SCHEMAS.summary, { ...base, status }, 'summary'))
    }
    for (const bad of ['paused', 'WORKING', 1, ['idle'], null]) {
      assert.throws(
        () => validateOrThrow(CONVERSATION_DTO_SCHEMAS.summary, { ...base, status: bad }, 'summary'),
        (err: unknown) => err instanceof HelmxError && err.code === 'validation_error',
        `status=${JSON.stringify(bad)}`,
      )
    }
  })
})
