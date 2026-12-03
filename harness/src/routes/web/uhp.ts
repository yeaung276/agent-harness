import type { OutgoingHttpHeaders } from 'node:http'

import type { FastifyPluginAsyncTypebox } from '@fastify/type-provider-typebox'
import type { FastifyReply } from 'fastify'
import type { Static } from 'typebox'
import { Value } from 'typebox/value'

import { HttpError, UhpError } from '../../services/http-error.ts'
import { HarnessBody } from '../api/uhp/schemas/uhp-harnesses.ts'
import { ResponseBody } from '../api/uhp/schemas/uhp-responses.ts'
import { HarnessesQuery, HarnessForm, HarnessParams, ResponseParams, ResponsesQuery } from './schemas/uhp.ts'

const PAGE_SIZE = 20
const HARNESS_OPTIONS = 100

const date = new Intl.DateTimeFormat('en', { dateStyle: 'medium', timeStyle: 'short' })

type Form = Static<typeof HarnessForm>

// the harness a form describes, as POST and PUT /api/v1/harnesses take it; a field of the wrong type answers 400
const harnessOf = (form: Form, base: string) => {
  const body = {
    name: form.name.trim(),
    base,
    runnerGroup: form.runnerGroup.trim(),
    defaultModel: form.defaultModel?.trim() || null,
    systemPrompt: form.systemPrompt ?? '',
    mcpServers: JSON.parse(form.mcpServers?.trim() || '[]'),
    skills: JSON.parse(form.skills?.trim() || '[]'),
    disabledTools: (form.disabledTools ?? '')
      .split(',')
      .map(tool => tool.trim())
      .filter(Boolean),
    maxStep: form.maxStep ? Number(form.maxStep) : null,
    timeoutSeconds: form.timeoutSeconds ? Number(form.timeoutSeconds) : null,
  }
  const [wrong] = Value.Errors(HarnessBody, body)
  if (wrong) throw new HttpError(400, `${wrong.instancePath.slice(1).replaceAll('/', '.')}: ${wrong.message}`)
  return body
}

export const uhp: FastifyPluginAsyncTypebox = async app => {
  const view = async (
    page: number,
    {
      form = null,
      editId = null,
      error = null,
    }: { form?: Form | null; editId?: string | null; error?: string | null } = {}
  ) => {
    const offset = (page - 1) * PAGE_SIZE
    const { items, total } = await app.uhp.harnesses.list({ limit: PAGE_SIZE, offset })

    return {
      title: 'UHP',
      active: 'uhp',
      tab: 'harnesses',
      form,
      editId,
      error,
      harnesses: items.map(item => ({
        id: item.id,
        name: item.name,
        base: item.base,
        runnerGroup: item.runnerGroup,
        defaultModel: item.defaultModel ?? '—',
        mcpServers: item.mcpServerNames.join(', ') || '—',
        skills: item.skillNames.join(', ') || '—',
        disabledTools: item.disabledTools.join(', ') || '—',
        createdBy: item.createdBy,
        createdAt: date.format(item.createdAt),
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

  // the Responses tab: a page of responses, and the harnesses the create dialog offers
  const responsesView = async (page: number) => {
    const offset = (page - 1) * PAGE_SIZE
    const [{ items, total }, harnesses] = await Promise.all([
      app.uhp.responses.list({ limit: PAGE_SIZE, offset }),
      app.uhp.harnesses.list({ limit: HARNESS_OPTIONS, offset: 0 }),
    ])

    return {
      title: 'UHP',
      active: 'uhp',
      tab: 'responses',
      harnessOptions: harnesses.items.map(harness => ({ id: harness.id, name: harness.name })),
      responses: items.map(item => ({
        ...item,
        model: item.model || '—',
        previousResponseId: item.previousResponseId ?? '—',
        createdAt: date.format(item.createdAt),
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

  // a refused create or edit comes back with the dialog open, its fields as sent and the reason
  const refused = async (reply: FastifyReply, err: unknown, form: Form, editId: string | null) => {
    if (err instanceof SyntaxError)
      return reply
        .status(400)
        .viewAsync('uhp', await view(1, { form, editId, error: 'MCP servers and skills are JSON arrays.' }))
    if (!(err instanceof HttpError)) throw err

    const error = err instanceof UhpError && err.param ? `${err.param}: ${err.message}` : err.message
    return reply.status(err.status).viewAsync('uhp', await view(1, { form, editId, error }))
  }

  app.get('/uhp', async (_request, reply) => reply.redirect('/uhp/harnesses'))

  app.get('/uhp/harnesses', { schema: { querystring: HarnessesQuery } }, async (request, reply) =>
    reply.viewAsync('uhp', await view(request.query.page))
  )

  // the harness object, as GET /api/v1/harnesses/{id} answers it: what the edit dialog is filled with
  app.get('/uhp/harnesses/:id', { schema: { params: HarnessParams } }, async request =>
    app.uhp.harnesses.get(request.params.id)
  )

  // the harness's models, as GET /api/v1/harnesses/{id}/models answers them: what the model select offers
  app.get('/uhp/harnesses/:id/models', { schema: { params: HarnessParams } }, async request =>
    app.uhp.harnesses.models(request.params.id)
  )

  // the same create as POST /api/v1/harnesses
  app.post('/uhp/harnesses', { schema: { body: HarnessForm } }, async (request, reply) => {
    try {
      await app.uhp.harnesses.create(request.userId, harnessOf(request.body, request.body.base ?? ''))
      return reply.redirect('/uhp/harnesses')
    } catch (err) {
      return refused(reply, err, request.body, null)
    }
  })

  // the same change as PUT /api/v1/harnesses/{id}; the base stays the harness's own
  app.post(
    '/uhp/harnesses/:id/edit',
    { schema: { params: HarnessParams, body: HarnessForm } },
    async (request, reply) => {
      const { id } = request.params
      const { base } = await app.uhp.harnesses.get(id)
      try {
        await app.uhp.harnesses.replace(id, harnessOf(request.body, base))
        return reply.redirect('/uhp/harnesses')
      } catch (err) {
        return refused(reply, err, { ...request.body, base }, id)
      }
    }
  )

  // retires the harness as DELETE /api/v1/harnesses/{id} does: its sessions and responses are kept
  app.post('/uhp/harnesses/:id/retire', { schema: { params: HarnessParams } }, async (request, reply) => {
    await app.uhp.harnesses.retire(request.params.id)

    return reply.redirect('/uhp/harnesses')
  })

  app.get('/uhp/responses', { schema: { querystring: ResponsesQuery } }, async (request, reply) =>
    reply.viewAsync('uhp', await responsesView(request.query.page))
  )

  // the response, as GET /api/v1/responses/{id} answers it, and its input items: what the detail dialog shows
  app.get('/uhp/responses/:id', { schema: { params: ResponseParams } }, async request => {
    const { id } = request.params
    const [response, inputItems] = await Promise.all([app.uhp.responses.get(id), app.uhp.responses.inputItems(id)])
    return { response, input_items: inputItems }
  })

  // the same task as POST /api/v1/responses: the terminal response as JSON, or every event as SSE when stream is true
  app.post('/uhp/responses', { schema: { body: ResponseBody } }, async (request, reply) => {
    const id = await app.uhp.responses.create(request.userId, request.body)
    const events = app.uhp.responses.follow(id)
    const stream = request.body.stream === true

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
}
