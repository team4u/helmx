/**
 * Test-only internal exports (`@helmx/envfabric/testing`).
 *
 * Exposes diagnostic hooks over internal mechanism state required by sibling package test suites
 * (`kernel`) so tests never reach across package boundaries into `../../envfabric/src/`.
 * Production sources (`packages/<pkg>/src/**`) must never import `@helmx/envfabric/testing`.
 */

export { TunnelTable } from './tunnel-table.js'
export { fileMutationQueueSize, onFileMutationEnqueue } from './file-mutation-queue.js'
