import type { FastifyPluginAsyncTypebox } from '@fastify/type-provider-typebox'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import type { z } from 'zod'

import { WorkspaceParams } from '../api/schemas/workspaces.ts'
import { files } from './files.ts'
import { sandbox } from './sandbox.ts'

const API_TOKEN_PREFIX = 'pat_'
const SERVER_INFO = { name: 'code-harness-sandbox', version: '1.0.0' }
const METHOD_NOT_ALLOWED = { jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed.' }, id: null }

type Tool = { description: string; input: z.ZodObject; run: (id: string, args: never) => Promise<CallToolResult> }

export const mcp: FastifyPluginAsyncTypebox = async app => {
  const tools: Record<string, Tool> = { ...files(app), ...sandbox(app) }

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
    const server = new McpServer(SERVER_INFO)
    for (const [name, tool] of Object.entries(tools))
      server.registerTool(name, { description: tool.description, inputSchema: tool.input }, args =>
        tool.run(id, args as never)
      )
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true })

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
