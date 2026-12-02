import type { FastifyPluginAsyncTypebox } from '@fastify/type-provider-typebox'

import { HarnessBody, HarnessParams } from './schemas/uhp-harnesses.ts'

// a harness carries its skills' files inline
const BODY_LIMIT = 10 * 1024 * 1024

export const uhpHarnesses: FastifyPluginAsyncTypebox = async app => {
  app.post('/harnesses', { bodyLimit: BODY_LIMIT, schema: { body: HarnessBody } }, async request =>
    app.services.uhpHarnesses.create(request.userId, request.body)
  )

  app.get('/harnesses/:id', { schema: { params: HarnessParams } }, async request =>
    app.services.uhpHarnesses.get(request.params.id)
  )

  app.put(
    '/harnesses/:id',
    { bodyLimit: BODY_LIMIT, schema: { params: HarnessParams, body: HarnessBody } },
    async request => app.services.uhpHarnesses.replace(request.params.id, request.body)
  )

  app.delete('/harnesses/:id', { schema: { params: HarnessParams } }, async request => {
    await app.services.uhpHarnesses.retire(request.params.id)

    return { id: request.params.id, object: 'harness', deleted: true, sessions: 'kept' }
  })

  app.get('/harnesses/:id/models', { schema: { params: HarnessParams } }, async request =>
    app.services.uhpHarnesses.models(request.params.id)
  )
}
