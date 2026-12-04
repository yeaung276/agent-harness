import type { FastifyPluginAsyncTypebox } from '@fastify/type-provider-typebox'

import packageJson from '../../../../package.json' with { type: 'json' }
import { HttpError, UhpError } from '../../../services/http-error.ts'
import { uhpHarnesses } from './uhp-harnesses.ts'
import { uhpResponses } from './uhp-responses.ts'

const VERSION = '2026-10-19'

const DISCOVERY = {
  object: 'uhp.discovery',
  protocol: 'uhp',
  versions: [VERSION],
  default_version: VERSION,
  conformance_class: 'core',
  capabilities: {
    streaming: true,
    sessions: true,
    cancellation: true,
    files_input: false,
    files_output: false,
    session_listing: false,
    harness_management: true,
    harness_retirement: false,
    input_history: false,
    input_requests: false,
    resume: false,
    session_sharing: false,
    session_branching: false,
    idempotency: true,
    harness_idempotency: false,
    plugins: false,
    environments: false,
    memories: false,
  },
  implementation: { name: 'Code-Harness', version: packageJson.version },
}

const errorBody = (
  status: number,
  code: string,
  message: string,
  param: string | null = null,
  detail: Record<string, unknown> | null = null
) => ({
  error: {
    type: status === 401 ? 'authentication_error' : status >= 500 ? 'server_error' : 'invalid_request_error',
    code,
    message,
    param,
    detail,
  },
})

type FastifyError = Error & {
  statusCode?: number
  validation?: { instancePath: string; params: Record<string, unknown> }[]
}

// the UHP routes: every answer carries UHP-Version, and every error is a UHP error body
export const uhp: FastifyPluginAsyncTypebox = async app => {
  app.addHook('onRequest', async (request, reply) => {
    reply.header('UHP-Version', VERSION)
    const asked = request.headers['uhp-version']
    if (asked !== undefined && asked !== VERSION)
      throw new UhpError(400, 'unsupported_protocol_version', `This server speaks UHP ${VERSION} only.`, null, {
        supported: [VERSION],
      })
  })

  app.setErrorHandler((err: FastifyError, request, reply) => {
    // the API's token check refuses a call before this plugin's onRequest sets UHP-Version
    reply.header('UHP-Version', VERSION)
    if (err instanceof HttpError && err.status === 401)
      return reply
        .status(401)
        .send(
          /^Bearer \S+$/i.test(request.headers.authorization ?? '')
            ? errorBody(401, 'invalid_credential', 'The API token is unknown, revoked or expired.')
            : errorBody(401, 'missing_credential', 'An API token is needed: Authorization: Bearer <token>.')
        )
    if (err instanceof UhpError)
      return reply.status(err.status).send(errorBody(err.status, err.code, err.message, err.param, err.detail))

    const [failed] = err.validation ?? []
    if (failed) {
      const path = failed.instancePath.split('/').filter(Boolean)
      if (typeof failed.params.missingProperty === 'string') path.push(failed.params.missingProperty)
      return reply.status(400).send(errorBody(400, 'invalid_input', err.message, path.join('.') || null))
    }

    const status = err instanceof HttpError ? err.status : err.statusCode
    if (status !== undefined && status < 500)
      return reply.status(status).send(errorBody(status, 'invalid_input', err.message))

    request.log.error({ err }, 'request failed')
    return reply.status(500).send(errorBody(500, 'ch_server_error', 'The server failed to answer.'))
  })

  app.get('/uhp', async () => DISCOVERY)
  await app.register(uhpHarnesses)
  await app.register(uhpResponses)
}
