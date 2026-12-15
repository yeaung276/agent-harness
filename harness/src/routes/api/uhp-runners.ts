import type { FastifyPluginAsyncTypebox } from '@fastify/type-provider-typebox'
import { Type } from 'typebox'

import { HttpError } from '../../services/http-error.ts'
import { CreatedRunner, CreateRunnerBody, Runner, RunnerParams } from './schemas/uhp-runners.ts'

export const uhpRunners: FastifyPluginAsyncTypebox = async app => {
  app.post(
    '/uhp-runners',
    { schema: { body: CreateRunnerBody, response: { 201: CreatedRunner } } },
    async (request, reply) => {
      const created = await app.runnerRegistry.create(
        request.userId,
        request.body.group.trim(),
        request.body.name.trim()
      )

      return reply.status(201).send(created)
    }
  )

  app.get('/uhp-runners/:id', { schema: { params: RunnerParams, response: { 200: Runner } } }, async request =>
    app.runnerRegistry.get(request.params.id)
  )

  app.delete(
    '/uhp-runners/:id',
    { schema: { params: RunnerParams, response: { 204: Type.Null() } } },
    async (request, reply) => {
      if (!(await app.runnerRegistry.delete(request.params.id))) throw new HttpError(404, 'No runner has this id')

      return reply.status(204).send(null)
    }
  )
}
