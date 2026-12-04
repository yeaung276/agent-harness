import { describe, expect, test } from 'bun:test'

import { claudeArgs, createClaudeNormaliser } from '../src/claude.ts'
import type { TurnStart } from '../src/frames.ts'

const FIXTURE = new URL('./fixtures/claude-turn.jsonl', import.meta.url)
const CALL_ID = 'toolu_018ZZNwEdEgi4CYoQQ4wcZP9'

const turnOf = (fields: Partial<TurnStart> = {}): TurnStart => ({
  type: 'turn.start',
  turn_id: 'resp_1',
  session_id: 'hsess_1',
  base: 'claude-code',
  model: null,
  native_ref: null,
  instructions: '',
  input: 'Say hi',
  mcp_servers: [],
  disabled_tools: [],
  max_step: 400,
  timeout_seconds: 7200,
  ...fields,
})

const normalise = (lines: Record<string, unknown>[]) => {
  const normaliser = createClaudeNormaliser()
  const outs = lines.map(normaliser)
  return { events: outs.flatMap(out => out.events), end: outs.find(out => out.end)?.end }
}

describe('claudeArgs', () => {
  test("a first turn starts its native session, claude loads only the turn's MCP servers and runs its tools without asking", () => {
    expect(claudeArgs(turnOf(), 'uuid-1', '/turn/mcp.json')).toEqual([
      '-p',
      '--output-format',
      'stream-json',
      '--verbose',
      '--include-partial-messages',
      '--session-id',
      'uuid-1',
      '--strict-mcp-config',
      '--mcp-config',
      '/turn/mcp.json',
      '--permission-mode',
      'bypassPermissions',
    ])
  })

  test('a later turn resumes the native session', () => {
    const args = claudeArgs(turnOf({ native_ref: 'native-1' }), 'uuid-1', '/turn/mcp.json')

    expect(args).toContain('--resume')
    expect(args[args.indexOf('--resume') + 1]).toBe('native-1')
    expect(args).not.toContain('--session-id')
  })

  test("the harness's disabledTools go to --disallowedTools, each as it is written", () => {
    const args = claudeArgs(
      turnOf({ disabled_tools: ['WebSearch', 'Bash(rm:*)'], instructions: 'Use bun.' }),
      'uuid-1',
      '/turn/mcp.json'
    )

    expect(args.slice(args.indexOf('--disallowedTools'))).toEqual([
      '--disallowedTools',
      'WebSearch',
      'Bash(rm:*)',
      '--append-system-prompt',
      'Use bun.',
    ])
    expect(args).toContain('bypassPermissions')
  })

  test('the model and instructions are passed when the turn has them', () => {
    const args = claudeArgs(
      turnOf({ model: 'claude-sonnet-5-5', instructions: 'Use bun.' }),
      'uuid-1',
      '/turn/mcp.json'
    )

    expect(args.slice(args.indexOf('--model'), args.indexOf('--model') + 2)).toEqual(['--model', 'claude-sonnet-5-5'])
    expect(args.slice(-2)).toEqual(['--append-system-prompt', 'Use bun.'])
  })
})

describe('createClaudeNormaliser', () => {
  test('a recorded claude -p turn: its session, a tool call and its output, text, reasoning and its end', async () => {
    const lines = (await Bun.file(FIXTURE).text())
      .trim()
      .split('\n')
      .map(line => JSON.parse(line))

    const { events, end } = normalise(lines)

    const call = { type: 'function_call', call_id: CALL_ID, name: 'Bash' } as const
    expect(events).toEqual([
      { kind: 'session', native_ref: '312d4960-5f88-4b13-a9ab-f5cf92caa024', model: 'claude-haiku-5-5' },
      { kind: 'item.added', index: 0, item: { ...call, arguments: '' } },
      { kind: 'arguments.delta', index: 0, delta: '{"command": "echo hi' },
      { kind: 'arguments.delta', index: 0, delta: '", "description": "Print' },
      { kind: 'arguments.delta', index: 0, delta: ' h' },
      { kind: 'arguments.delta', index: 0, delta: 'i via' },
      { kind: 'arguments.delta', index: 0, delta: ' echo' },
      { kind: 'arguments.delta', index: 0, delta: '"}' },
      {
        kind: 'item.done',
        index: 0,
        item: { ...call, arguments: '{"command": "echo hi", "description": "Print hi via echo"}' },
      },
      { kind: 'item.added', index: 1, item: { type: 'function_call_output', call_id: CALL_ID, output: 'hi' } },
      { kind: 'item.done', index: 1, item: { type: 'function_call_output', call_id: CALL_ID, output: 'hi' } },
      { kind: 'item.added', index: 2, item: { type: 'message', content: [] } },
      { kind: 'text.delta', index: 2, delta: 'done' },
      { kind: 'item.done', index: 2, item: { type: 'message', content: [{ type: 'output_text', text: 'done' }] } },
      { kind: 'item.added', index: 3, item: { type: 'reasoning', summary: [] } },
      { kind: 'item.done', index: 3, item: { type: 'reasoning', summary: [{ type: 'summary_text', text: '' }] } },
      { kind: 'item.added', index: 4, item: { type: 'message', content: [] } },
      { kind: 'text.delta', index: 4, delta: 'h' },
      { kind: 'text.delta', index: 4, delta: 'i' },
      { kind: 'item.done', index: 4, item: { type: 'message', content: [{ type: 'output_text', text: 'hi' }] } },
    ])
    expect(end).toEqual({
      outcome: 'completed',
      usage: { input_tokens: 96_458, output_tokens: 80, total_tokens: 96_538 },
      model: 'claude-haiku-5-5',
    })
  })

  test("an MCP tool's call is named without claude's mcp__<server>__ prefix", () => {
    const { events } = normalise([
      {
        type: 'stream_event',
        event: {
          type: 'content_block_start',
          index: 0,
          content_block: { type: 'tool_use', id: 'toolu_1', name: 'mcp__sandbox__read_file' },
        },
      },
    ])

    expect(events).toEqual([
      {
        kind: 'item.added',
        index: 0,
        item: { type: 'function_call', call_id: 'toolu_1', name: 'read_file', arguments: '' },
      },
    ])
  })

  test("a subagent's lines are left out", () => {
    const { events } = normalise([
      {
        type: 'stream_event',
        parent_tool_use_id: 'toolu_task',
        event: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
      },
      {
        type: 'user',
        parent_tool_use_id: 'toolu_task',
        message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_2', content: 'x' }] },
      },
    ])

    expect(events).toEqual([])
  })

  test('an error result fails the turn: a provider error when the API answered one, else the harness', () => {
    expect(
      normalise([{ type: 'result', subtype: 'success', is_error: true, api_error_status: 529, result: 'Overloaded' }])
        .end
    ).toEqual({
      outcome: 'failed',
      error: { code: 'provider_error', message: 'Overloaded' },
      usage: undefined,
      model: '',
    })
    expect(
      normalise([{ type: 'result', subtype: 'error_max_turns', is_error: true, errors: ['Reached max turns'] }]).end
    ).toMatchObject({ outcome: 'failed', error: { code: 'harness_error', message: 'Reached max turns' } })
  })
})
