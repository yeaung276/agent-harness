import { describe, expect, test } from 'bun:test'

import { codexArgs, createCodexNormaliser } from '../src/codex.ts'
import type { TurnStart } from '../src/frames.ts'

// lines as codex-rs/exec/src/exec_events.rs defines them
const FIXTURE = new URL('./fixtures/codex-turn.jsonl', import.meta.url)

const turnOf = (fields: Partial<TurnStart> = {}): TurnStart => ({
  type: 'turn.start',
  turn_id: 'resp_1',
  session_id: 'hsess_1',
  base: 'codex',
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
  const normaliser = createCodexNormaliser('gpt-5.5')
  const outs = lines.map(normaliser)
  return { events: outs.flatMap(out => out.events), end: outs.find(out => out.end)?.end }
}

describe('codexArgs', () => {
  test("a first turn starts a thread with the turn's MCP servers only, their header values in the environment", () => {
    const { args, env } = codexArgs(
      turnOf({
        model: 'gpt-5.5',
        instructions: 'Use bun.',
        mcp_servers: [
          {
            name: 'sandbox',
            url: 'http://localhost:3000/mcp/sandboxes/ws-1',
            transport: 'http',
            headers: { Authorization: 'Bearer temporary' },
          },
          {
            name: 'linear.app',
            url: 'https://mcp.linear.app/mcp',
            transport: 'http',
            headers: { 'X-Team': 'web', Authorization: 'Bearer lin_api_1' },
          },
        ],
      })
    )

    expect(args).toEqual([
      'exec',
      '--json',
      '--skip-git-repo-check',
      '--ignore-user-config',
      '--sandbox',
      'danger-full-access',
      '-m',
      'gpt-5.5',
      '-c',
      'approval_policy="never"',
      '-c',
      'developer_instructions="Use bun."',
      '-c',
      'mcp_servers={"sandbox"={"url"="http://localhost:3000/mcp/sandboxes/ws-1","env_http_headers"={"Authorization"="CH_MCP_0_0"}},' +
        '"linear.app"={"url"="https://mcp.linear.app/mcp","env_http_headers"={"X-Team"="CH_MCP_1_0","Authorization"="CH_MCP_1_1"}}}',
      '-',
    ])
    expect(env).toEqual({ CH_MCP_0_0: 'Bearer temporary', CH_MCP_1_0: 'web', CH_MCP_1_1: 'Bearer lin_api_1' })
    expect(args.join(' ')).not.toContain('Bearer')
  })

  test('a later turn resumes the native thread', () => {
    const { args } = codexArgs(turnOf({ native_ref: 'thread-1' }))

    expect(args.slice(-3)).toEqual(['resume', 'thread-1', '-'])
  })

  test("the harness's disabledTools turn off shell and web_search; the agent is told not to use any other", () => {
    const { args } = codexArgs(
      turnOf({ instructions: 'Use bun.', disabled_tools: ['shell', 'web_search', 'view_image'] })
    )

    expect(args).toContain('features.shell_tool=false')
    expect(args).toContain('web_search="disabled"')
    expect(args).toContain(`developer_instructions=${JSON.stringify('Use bun.\n\nDo not use the view_image tool.')}`)
  })
})

describe('createCodexNormaliser', () => {
  test('a codex exec --json turn: its thread, reasoning, shell, MCP and patch calls with their output, text and its end', async () => {
    const lines = (await Bun.file(FIXTURE).text())
      .trim()
      .split('\n')
      .map(line => JSON.parse(line))

    const { events, end } = normalise(lines)

    const shell = {
      type: 'function_call',
      call_id: 'item_1',
      name: 'shell',
      arguments: '{"command":"bash -lc \'echo hi\'"}',
    } as const
    const read = { type: 'function_call', call_id: 'item_2', name: 'read_file', arguments: '{"path":"a.txt"}' } as const
    const patch = {
      type: 'function_call',
      call_id: 'item_3',
      name: 'apply_patch',
      arguments: '{"changes":[{"path":"b.txt","kind":"add"}]}',
    } as const
    const output = (call_id: string, output: string) => ({ type: 'function_call_output', call_id, output }) as const
    expect(events).toEqual([
      { kind: 'session', native_ref: '0199a213-81c0-7800-8aa1-bbab2a035a53', model: 'gpt-5.5' },
      { kind: 'item.added', index: 0, item: { type: 'reasoning', summary: [] } },
      { kind: 'reasoning.delta', index: 0, delta: '**Running echo**' },
      {
        kind: 'item.done',
        index: 0,
        item: { type: 'reasoning', summary: [{ type: 'summary_text', text: '**Running echo**' }] },
      },
      { kind: 'item.added', index: 1, item: shell },
      { kind: 'item.done', index: 1, item: shell },
      { kind: 'item.added', index: 2, item: output('item_1', 'hi\n') },
      { kind: 'item.done', index: 2, item: output('item_1', 'hi\n') },
      { kind: 'item.added', index: 3, item: read },
      { kind: 'item.done', index: 3, item: read },
      { kind: 'item.added', index: 4, item: output('item_2', 'hello') },
      { kind: 'item.done', index: 4, item: output('item_2', 'hello') },
      { kind: 'item.added', index: 5, item: patch },
      { kind: 'item.done', index: 5, item: patch },
      { kind: 'item.added', index: 6, item: output('item_3', 'completed') },
      { kind: 'item.done', index: 6, item: output('item_3', 'completed') },
      { kind: 'item.added', index: 7, item: { type: 'message', content: [] } },
      { kind: 'text.delta', index: 7, delta: 'hi' },
      { kind: 'item.done', index: 7, item: { type: 'message', content: [{ type: 'output_text', text: 'hi' }] } },
    ])
    expect(end).toEqual({
      outcome: 'completed',
      usage: { input_tokens: 24_763, output_tokens: 122, total_tokens: 24_885 },
      model: 'gpt-5.5',
    })
  })

  test("a failed MCP call's output is its error", () => {
    const { events } = normalise([
      {
        type: 'item.completed',
        item: {
          id: 'item_1',
          type: 'mcp_tool_call',
          server: 'sandbox',
          tool: 'exec',
          arguments: {},
          result: null,
          error: { message: 'timed out' },
          status: 'failed',
        },
      },
    ])

    expect(events.at(-1)).toEqual({
      kind: 'item.done',
      index: 1,
      item: { type: 'function_call_output', call_id: 'item_1', output: 'timed out' },
    })
  })

  test('turn.failed fails the turn with its message; an error line alone does not end it', () => {
    expect(normalise([{ type: 'error', message: 'Reconnecting... 1/5' }]).end).toBeUndefined()
    expect(normalise([{ type: 'turn.failed', error: { message: 'unexpected status 401 Unauthorized' } }]).end).toEqual({
      outcome: 'failed',
      error: { code: 'provider_error', message: 'unexpected status 401 Unauthorized' },
      model: 'gpt-5.5',
    })
  })
})
