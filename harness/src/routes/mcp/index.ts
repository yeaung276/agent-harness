import { randomUUID } from 'node:crypto'

import type { FastifyPluginAsyncTypebox } from '@fastify/type-provider-typebox'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { type CallToolResult, isInitializeRequest } from '@modelcontextprotocol/sdk/types.js'
import type { z } from 'zod'

import { WorkspaceParams } from '../api/schemas/workspaces.ts'
import { browser } from './browser.ts'
import { files } from './files.ts'
import { sandbox } from './sandbox.ts'
import { createSessionStore } from './utils/session.utils.ts'
import type { Extra } from './utils/tool-result.utils.ts'

const API_TOKEN_PREFIX = 'pat_'
const SERVER_INFO = { name: 'code-harness-sandbox', version: '1.0.0' }
const METHOD_NOT_ALLOWED = { jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed.' }, id: null }
const SESSION_REQUIRED = {
  jsonrpc: '2.0',
  error: { code: -32000, message: 'Bad Request: Mcp-Session-Id header is required' },
  id: null,
}

type Tool = {
  description: string
  input: z.ZodObject
  run: (id: string, args: never, extra: Extra) => Promise<CallToolResult>
}

export const mcp: FastifyPluginAsyncTypebox = async app => {
  const tools: Record<string, Tool> = { ...files(app), ...sandbox(app), ...browser(app) }

  app.addHook('onRequest', async (request, reply) => {
    const token = request.headers.authorization?.match(/^Bearer (\S+)$/i)?.[1]
    const { id } = request.params as { id?: string }
    const allowed =
      token &&
      id &&
      (token.startsWith(API_TOKEN_PREFIX)
        ? await app.services.tokens.verify(token)
        : await app.services.tokens.verifyTemporaryToken(token, id))
    if (!allowed) {
      request.log.warn(
        { ip: request.ip, workspaceId: id, tokenStart: token?.slice(0, 8) ?? null },
        'mcp token rejected'
      )
      return reply.status(401).header('WWW-Authenticate', 'Bearer').send({ error: 'Unauthorized' })
    }
  })

  app.post('/sandboxes/:id', { schema: { params: WorkspaceParams } }, async (request, reply) => {
    const { id } = request.params
    const initialize = isInitializeRequest(request.body)
    const sessionId = request.headers['mcp-session-id']
    if (!initialize && typeof sessionId !== 'string') return reply.status(400).send(SESSION_REQUIRED)

    const session = createSessionStore(app.redis, sessionId as string)
    const server = new McpServer(SERVER_INFO)
    for (const [name, tool] of Object.entries(tools))
      server.registerTool(name, { description: tool.description, inputSchema: tool.input }, (args, extra) =>
        tool.run(id, args as never, { ...extra, session })
      )
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: initialize ? randomUUID : undefined,
      enableJsonResponse: true,
    })

    reply.hijack()
    reply.raw.on('close', () => {
      transport.close()
      server.close()
    })
    await server.connect(transport)
    await transport.handleRequest(request.raw, reply.raw, request.body)
  })

  app.get('/sandboxes/:id', { schema: { params: WorkspaceParams } }, (_request, reply) =>
    reply.status(405).send(METHOD_NOT_ALLOWED)
  )

  app.delete('/sandboxes/:id', { schema: { params: WorkspaceParams } }, (_request, reply) =>
    reply.status(405).send(METHOD_NOT_ALLOWED)
  )
}
