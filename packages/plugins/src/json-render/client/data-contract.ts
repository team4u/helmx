/**
 * Client-side re-export of the plugin-level shared data contract (single source lives at `../data-contract.ts`,
 * compiled to `../data-contract.js` in the dist layout; both resolve under the plugin-level shared-contract
 * containment rule). Client modules import `./data-contract.ts` so source and dist layouts share one truth.
 */
export * from '../data-contract.js'
