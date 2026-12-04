import type { RunnerEvent, RunnerItem, TurnEnd, TurnStart } from './frames.ts'

const DELTA_KINDS: Record<string, 'text.delta' | 'reasoning.delta' | 'arguments.delta'> = {
  text_delta: 'text.delta',
  thinking_delta: 'reasoning.delta',
  input_json_delta: 'arguments.delta',
}
// claude names an MCP server's tool mcp__<server>__<tool>
const MCP_PREFIX = /^mcp__.+?__/

type Line = Record<string, any>
type Block = { index: number; item: RunnerItem; text: string }

// the claude command line of a turn: a first turn starts the native session sessionId, a later one resumes it.
// mcpConfig is the turn's mcp.json, the only MCP servers claude loads
export const claudeArgs = (turn: TurnStart, sessionId: string, mcpConfig: string) => [
  '-p',
  '--output-format',
  'stream-json',
  '--verbose',
  '--include-partial-messages',
  ...(turn.native_ref ? ['--resume', turn.native_ref] : ['--session-id', sessionId]),
  ...(turn.model ? ['--model', turn.model] : []),
  '--strict-mcp-config',
  '--mcp-config',
  mcpConfig,
  '--permission-mode',
  'bypassPermissions',
  ...(turn.disabled_tools.length ? ['--disallowedTools', ...turn.disabled_tools] : []),
  ...(turn.instructions ? ['--append-system-prompt', turn.instructions] : []),
]

const itemOf = (block: { type: string; id?: string; name?: string }): RunnerItem | null => {
  if (block.type === 'text') return { type: 'message', content: [] }
  if (block.type === 'thinking') return { type: 'reasoning', summary: [] }
  if (block.type === 'tool_use')
    return { type: 'function_call', call_id: block.id!, name: block.name!.replace(MCP_PREFIX, ''), arguments: '' }
  return null
}

const doneOf = ({ item, text }: Block): RunnerItem => {
  if (item.type === 'message') return { type: 'message', content: [{ type: 'output_text', text }] }
  if (item.type === 'reasoning') return { type: 'reasoning', summary: [{ type: 'summary_text', text }] }
  if (item.type === 'function_call') return { ...item, arguments: text || '{}' }
  return item
}

const textOf = (content: unknown) =>
  typeof content === 'string'
    ? content
    : Array.isArray(content)
      ? content
          .filter(part => part.type === 'text')
          .map(part => part.text)
          .join('\n')
      : ''

// turns claude's stream-json lines into runner events, and its result line into the turn's end.
// Lines of a subagent (parent_tool_use_id set) are left out: the agent's own tool call stands for them.
export const createClaudeNormaliser = () => {
  let next = 0
  let model = ''
  // the current message's content blocks, by their index in it
  const blocks = new Map<number, Block>()

  return (line: Line): { events: RunnerEvent[]; end?: TurnEnd } => {
    if (line.type === 'system' && line.subtype === 'init') {
      model = line.model
      return { events: [{ kind: 'session', native_ref: line.session_id, model }] }
    }

    if (line.type === 'stream_event' && !line.parent_tool_use_id) {
      const event = line.event
      if (event.type === 'message_start') blocks.clear()

      if (event.type === 'content_block_start') {
        const item = itemOf(event.content_block)
        if (!item) return { events: [] }
        const block = { index: next++, item, text: '' }
        blocks.set(event.index, block)
        return { events: [{ kind: 'item.added', index: block.index, item }] }
      }

      const block = blocks.get(event.index)
      if (!block) return { events: [] }

      if (event.type === 'content_block_delta') {
        const kind = DELTA_KINDS[event.delta.type]
        const delta: string = event.delta.text ?? event.delta.thinking ?? event.delta.partial_json ?? ''
        if (!kind || !delta) return { events: [] }
        block.text += delta
        return { events: [{ kind, index: block.index, delta }] }
      }

      if (event.type === 'content_block_stop') {
        blocks.delete(event.index)
        return { events: [{ kind: 'item.done', index: block.index, item: doneOf(block) }] }
      }
      return { events: [] }
    }

    if (line.type === 'user' && !line.parent_tool_use_id && Array.isArray(line.message?.content))
      return {
        events: line.message.content
          .filter((part: Line) => part.type === 'tool_result')
          .flatMap((part: Line): RunnerEvent[] => {
            const index = next++
            const item: RunnerItem = {
              type: 'function_call_output',
              call_id: part.tool_use_id,
              output: textOf(part.content),
            }
            return [
              { kind: 'item.added', index, item },
              { kind: 'item.done', index, item },
            ]
          }),
      }

    if (line.type === 'result') {
      const {
        input_tokens = 0,
        cache_creation_input_tokens = 0,
        cache_read_input_tokens = 0,
        output_tokens = 0,
      } = line.usage ?? {}
      const input = input_tokens + cache_creation_input_tokens + cache_read_input_tokens
      const usage = line.usage && { input_tokens: input, output_tokens, total_tokens: input + output_tokens }
      if (line.subtype === 'success' && !line.is_error)
        return { events: [], end: { outcome: 'completed', usage, model } }

      const message =
        typeof line.result === 'string' && line.result ? line.result : (line.errors?.join('; ') ?? line.subtype)
      return {
        events: [],
        end: {
          outcome: 'failed',
          error: { code: line.api_error_status ? 'provider_error' : 'harness_error', message },
          usage,
          model,
        },
      }
    }

    return { events: [] }
  }
}
