import fp from 'fastify-plugin'

import { HttpError } from '../../services/http-error.ts'

declare module 'fastify' {
  interface FastifyRequest {
    userId: string
  }
}

// Routes registered alongside this need `Authorization: Bearer <token>`; without a valid one they answer 401.
export const requireToken = fp(
  async app => {
    app.decorateRequest('userId', '')
    app.addHook('onRequest', async (request, reply) => {
      const token = request.headers.authorization?.match(/^Bearer (\S+)$/i)?.[1]
      const userId = token ? await app.services.tokens.verify(token) : null
      if (!userId) {
        request.log.warn({ ip: request.ip, tokenStart: token?.slice(0, 8) ?? null }, 'api token rejected')
        reply.header('WWW-Authenticate', 'Bearer')
        throw new HttpError(401, 'Unauthorized')
      }

      request.userId = userId
    })
  },
  { name: 'require-token' }
)
