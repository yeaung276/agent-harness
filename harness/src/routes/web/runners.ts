import type { FastifyPluginAsyncTypebox } from '@fastify/type-provider-typebox'

import { HttpError } from '../../services/http-error.ts'
import { CreateRunnerBody, RunnerParams, RunnersQuery } from './schemas/runners.ts'

const PAGE_SIZE = 20

const date = new Intl.DateTimeFormat('en', { dateStyle: 'medium', timeStyle: 'short' })

export const runners: FastifyPluginAsyncTypebox = async app => {
  const view = async (
    page: number,
    { created = null, error = null }: { created?: { name: string; token: string } | null; error?: string | null } = {}
  ) => {
    const offset = (page - 1) * PAGE_SIZE
    const { items, total } = await app.runnerRegistry.list({ limit: PAGE_SIZE, offset })
    const live = await app.runnerRegistry.live(items.map(item => item.id))

    return {
      title: 'Runners',
      active: 'runners',
      created,
      error,
      runners: items.map(item => ({
        id: item.id,
        group: item.group,
        name: item.name,
        tokenStart: item.tokenStart,
        live: live.has(item.id),
        hostname: item.hostname ?? '—',
        bases:
          item.bases
            .filter(base => base.ready)
            .map(base => `${base.base} ${base.version}`)
            .join(', ') || '—',
        slots: item.slots ?? '—',
        lastSeen: item.lastSeenAt ? date.format(item.lastSeenAt) : 'Never',
        createdBy: item.createdBy,
      })),
      pagination: {
        from: offset + 1,
        to: offset + items.length,
        total,
        prev: page > 1 ? page - 1 : null,
        next: offset + items.length < total ? page + 1 : null,
      },
    }
  }

  app.get('/runners', { schema: { querystring: RunnersQuery } }, async (request, reply) =>
    reply.viewAsync('runners', await view(request.query.page))
  )

  // the new token is in this response only, with the command that runs the runner; it is not stored and can't be shown again
  app.post('/runners', { schema: { body: CreateRunnerBody } }, async (request, reply) => {
    const group = request.body.group.trim()
    const name = request.body.name.trim()
    try {
      const { token } = await app.runnerRegistry.create(request.userId, group, name)
      return reply.viewAsync('runners', await view(1, { created: { name, token } }))
    } catch (err) {
      if (!(err instanceof HttpError)) throw err
      return reply.status(err.status).viewAsync('runners', await view(1, { error: err.message }))
    }
  })

  app.post('/runners/:id/delete', { schema: { params: RunnerParams } }, async (request, reply) => {
    await app.runnerRegistry.delete(request.params.id)

    return reply.redirect('/runners')
  })
}
