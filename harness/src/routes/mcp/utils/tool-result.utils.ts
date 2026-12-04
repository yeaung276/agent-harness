import type { RequestHandlerExtra } from '@modelcontextprotocol/sdk/shared/protocol.js'
import type { CallToolResult, ServerNotification, ServerRequest } from '@modelcontextprotocol/sdk/types.js'

import { logger } from '../../../logger.ts'
import { HttpError } from '../../../services/http-error.ts'

const log = logger('mcp')

export type Session = {
  get: () => Promise<Record<string, unknown>>
  update: (patch: Record<string, unknown>) => Promise<void>
}
export type Extra = RequestHandlerExtra<ServerRequest, ServerNotification> & { session: Session }

// a tool's run as an MCP tool call: its text, or its content, is the result. An HttpError goes on to McpServer, which
// answers it as isError with its message; any other error is logged and answered as isError without its details.
export const toolResult =
  <Args>(run: (id: string, args: Args, extra: Extra) => Promise<string | CallToolResult['content']>) =>
  async (id: string, args: Args, extra: Extra): Promise<CallToolResult> => {
    try {
      const result = await run(id, args, extra)
      return { content: typeof result === 'string' ? [{ type: 'text', text: result }] : result }
    } catch (err) {
      if (err instanceof HttpError) throw err
      log.error({ err, workspaceId: id }, 'mcp tool failed')
      return { content: [{ type: 'text', text: 'The tool failed.' }], isError: true }
    }
  }
