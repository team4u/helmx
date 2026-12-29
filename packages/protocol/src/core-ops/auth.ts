/**
 * Declarative Core Operation specifications for the `auth` domain.
 *
 * Only setup and login mint authentication tokens and stay outside the Action catalog.
 */
import { REQUEST_SCHEMAS } from '../request-schemas.js'
import { defineCoreOp, type CoreOperationSpec } from './types.js'

export const AUTH_CORE_OPERATIONS = [
  defineCoreOp('auth.status', {
    description: 'Check whether the Hub account is configured and whether this request has a verified bearer token',
    cli: {
      command: ['status'],
      description: 'View authentication status (GET /api/auth/status) plus the local Hub lifecycle snapshot',
    },
    action: { idempotent: true, readOnly: true },
  }),
  defineCoreOp('auth.setup', {
    description: 'Initialize the admin password and log in (POST /api/auth/setup)',
    inputSchema: REQUEST_SCHEMAS.authPassword,
    cli: { command: ['setup'] },
    action: false,
  }),
  defineCoreOp('auth.login', {
    description: 'Log in and save credentials (POST /api/auth/login)',
    inputSchema: REQUEST_SCHEMAS.authPassword,
    cli: { command: ['login'] },
    action: false,
  }),
] as const satisfies readonly CoreOperationSpec[]

export type AuthCoreOperation = (typeof AUTH_CORE_OPERATIONS)[number]
export type AuthCoreOperationKey = AuthCoreOperation['key']
