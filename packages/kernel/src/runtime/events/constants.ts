/** Frame-count cap shared by `EventHub` and `SessionDocEventHub` (transport byte budgets and heartbeats live in `@helmx/hub-http`). */

/** Max pending frames buffered between subscription setup and goLive (overflow flags a slow consumer and closes the stream to reconnect). */
export const MAX_PENDING_EVENTS = 512
