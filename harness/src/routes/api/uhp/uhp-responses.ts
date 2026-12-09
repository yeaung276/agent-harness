import type { OutgoingHttpHeaders } from 'node:http'

import type { FastifyPluginAsyncTypebox } from '@fastify/type-provider-typebox'

import {
  IdempotencyHeaders,
  ResponseBody,
  ResponseHeaders,
  ResponseParams,
  ResponseQuery,
  SessionParams,
} from './schemas/uhp-responses.ts'

export const uhpResponses: FastifyPluginAsyncTypebox = async app => {
  app.post('/responses', { schema: { body: ResponseBody, headers: IdempotencyHeaders } }, async (request, reply) => {
    const id = await app.uhp.responses.create(request.userId, request.body, request.headers['idempotency-key'])
    const { stream, background } = request.body
    if (!stream && background) return app.uhp.responses.get(id)
    const events = app.uhp.responses.follow(id)

    if (stream) {
      reply.hijack()
      reply.raw.writeHead(200, {
        ...(reply.getHeaders() as OutgoingHttpHeaders),
        'content-type': 'text/event-stream',
        'cache-control': 'no-cache',
        'x-accel-buffering': 'no',
      })
    }

    let last = null
    for await (const event of events) {
      if (reply.raw.destroyed) break
      if (stream)
        reply.raw.write(event ? `id: ${event.sequence_number}\ndata: ${JSON.stringify(event)}\n\n` : ': keep-alive\n\n')
      last = event ?? last
    }

    if (!stream) return last?.response
    reply.raw.end()
  })

  app.get(
    '/responses/:id',
    { schema: { params: ResponseParams, querystring: ResponseQuery, headers: ResponseHeaders } },
    async (request, reply) => {
      const { stream } = request.query
      const response = await app.uhp.responses.get(request.params.id)
      if (!stream) return response

      const after = request.query.starting_after ?? request.headers['last-event-id']
      const events = app.uhp.responses.follow(response.id, after)
      reply.hijack()
      reply.raw.writeHead(200, {
        ...(reply.getHeaders() as OutgoingHttpHeaders),
        'content-type': 'text/event-stream',
        'cache-control': 'no-cache',
        'x-accel-buffering': 'no',
      })
      for await (const event of events) {
        if (reply.raw.destroyed) break
        reply.raw.write(event ? `id: ${event.sequence_number}\ndata: ${JSON.stringify(event)}\n\n` : ': keep-alive\n\n')
      }
      reply.raw.end()
    }
  )

  app.delete('/responses/:id', { schema: { params: ResponseParams } }, async request => {
    await app.uhp.responses.delete(request.params.id)

    return { id: request.params.id, object: 'response', deleted: true }
  })

  app.get('/responses/:id/input_items', { schema: { params: ResponseParams } }, async request =>
    app.uhp.responses.inputItems(request.params.id)
  )

  app.post('/responses/:id/cancel', { schema: { params: ResponseParams } }, async request =>
    app.uhp.responses.cancel(request.params.id)
  )

  app.post('/sessions/:id/cancel', { schema: { params: SessionParams } }, async request =>
    app.uhp.responses.cancelSession(request.params.id)
  )
}
