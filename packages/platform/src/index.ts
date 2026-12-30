/**
 * `@helmx/platform`: default platform services (profiles, prompt templates, skills, model gateway catalog,
 * credentials, single-user account, resource authorization, node join-token credentials) consumed by `@helmx/kernel` through its
 * consumer-side platform ports (the structural fit is checked at the Hub composition root). Assembled by the
 * composition root (`@helmx/hub`) via `createPlatform`.
 */
export * from './platform.js'
