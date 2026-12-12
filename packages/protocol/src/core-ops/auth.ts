/**
 * Declarative Core Operation specifications for the `auth` domain.
 *
 * SECURITY RED LINE: `auth.*` endpoints stay public pre-auth HTTP/CLI operations with `action: false`
 * so models and plugins can never initialize passwords or mint authentication tokens.
 */
import { REQUEST_SCHEMAS } from '../request-schemas.js'
import { cloneProtocolJsonSchema, defineCoreOp, type CoreOperationSpec } from './types.js'

export const AUTH_CORE_OPERATIONS = [
  defineCoreOp('auth.status', {
    description: 'View authentication status plus the local Hub lifecycle snapshot',
    cli: {
      command: ['status'],
      description: 'View authentication status (GET /api/auth/status) plus the local Hub lifecycle snapshot',
    },
    action: false,
  }),
  defineCoreOp('auth.setup', {
    description: 'Initialize the admin password and log in (POST /api/auth/setup)',
    inputSchema: cloneProtocolJsonSchema(REQUEST_SCHEMAS.authPassword),
    cli: { command: ['setup'] },
    action: false,
  }),
  defineCoreOp('auth.login', {
    description: 'Log in and save credentials (POST /api/auth/login)',
    inputSchema: cloneProtocolJsonSchema(REQUEST_SCHEMAS.authPassword),
    cli: { command: ['login'] },
    action: false,
  }),
] as const satisfies readonly CoreOperationSpec[]

export type AuthCoreOperation = (typeof AUTH_CORE_OPERATIONS)[number]
export type AuthCoreOperationKey = AuthCoreOperation['key']
