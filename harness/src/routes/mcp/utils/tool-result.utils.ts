import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'

import { logger } from '../../../logger.ts'
import { HttpError } from '../../../services/http-error.ts'

const log = logger('mcp')

// a tool's run as an MCP tool call: its text is the result. An HttpError goes on to McpServer, which answers it
// as isError with its message; any other error is logged and answered as isError without its details.
export const toolResult =
  <Args>(run: (id: string, args: Args) => Promise<string>) =>
  async (id: string, args: Args): Promise<CallToolResult> => {
    try {
      return { content: [{ type: 'text', text: await run(id, args) }] }
    } catch (err) {
      if (err instanceof HttpError) throw err
      log.error({ err, workspaceId: id }, 'mcp tool failed')
      return { content: [{ type: 'text', text: 'The tool failed.' }], isError: true }
    }
  }
