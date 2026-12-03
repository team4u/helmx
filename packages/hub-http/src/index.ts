/**
 * `@helmx/hub-http`: Hub HTTP transport adapter and production static asset hosting.
 *
 * - `startHub(options)`: node:http listener (defaults to 3202 / 127.0.0.1; tests should pass `port: 0`)
 *   wrapping the kernel's Web Standard `createHubHandler`; attaches the `/ws/node` and node tunnel
 *   gateways (`@helmx/envfabric`) when the kernel exposes an EnvFabric, and hosts `webDistDir` static
 *   assets when configured.
 * - `createStaticServe(dir)`: path-contained static file server (SPA fallback + on-demand cached gzip).
 *
 * API routing, authentication, CORS and JSON gzip stay in `@helmx/kernel` (`createHubHandler`); this
 * package only converts between node:http and Web Request/Response and serves files (zero business logic).
 */
export {
  startHub,
  writeWebResponse,
  type StartHubOptions,
  type HubHandle,
  type NodeServerKernelTarget,
} from './node-server.js'
export { createStaticServe, StaticServe } from './static.js'
