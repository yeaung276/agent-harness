import type { RunnerEvent, RunnerItem, TurnEnd, TurnStart } from './frames.ts'

// the harness's disabledTools codex has a switch for; it is told not to use any other one named
const TOOL_SWITCHES: Record<string, string> = {
  shell: 'features.shell_tool=false',
  web_search: 'web_search="disabled"',
}

type Line = Record<string, any>

// a TOML inline table of entries whose values are TOML already; keys are quoted, so any name fits
const tomlTable = (entries: [string, string][]) =>
  `{${entries.map(([key, value]) => `${JSON.stringify(key)}=${value}`).join(',')}}`

// the codex command line of a turn and the environment it adds: a first turn starts a thread, a later one resumes
// native_ref. codex loads only the turn's MCP servers; each header's value is in the environment as CH_MCP_<i>_<j>
export const codexArgs = (turn: TurnStart) => {
  const instructions = [
    turn.instructions,
    ...turn.disabled_tools.filter(tool => !TOOL_SWITCHES[tool]).map(tool => `Do not use the ${tool} tool.`),
  ]
    .filter(Boolean)
    .join('\n\n')
  const servers = turn.mcp_servers.map(({ name, url, headers }, i): [string, string] => [
    name,
    tomlTable([
      ['url', JSON.stringify(url)],
      ['env_http_headers', tomlTable(Object.keys(headers).map((header, j) => [header, `"CH_MCP_${i}_${j}"`]))],
    ]),
  ])
  const env = Object.fromEntries(
    turn.mcp_servers.flatMap(({ headers }, i) => Object.values(headers).map((value, j) => [`CH_MCP_${i}_${j}`, value]))
  )

  const args = [
    'exec',
    '--json',
    '--skip-git-repo-check',
    '--ignore-user-config',
    '--sandbox',
    'danger-full-access',
    ...(turn.model ? ['-m', turn.model] : []),
    '-c',
    'approval_policy="never"',
    ...turn.disabled_tools.filter(tool => TOOL_SWITCHES[tool]).flatMap(tool => ['-c', TOOL_SWITCHES[tool]!]),
    ...(instructions ? ['-c', `developer_instructions=${JSON.stringify(instructions)}`] : []),
    '-c',
    `mcp_servers=${tomlTable(servers)}`,
    ...(turn.native_ref ? ['resume', turn.native_ref] : []),
    '-',
  ]
  return { args, env }
}

// a tool item of codex as a function call: its own shell, apply_patch and web_search, or an MCP server's tool
const callOf = (item: Line): RunnerItem | null => {
  const call = (name: string, args: unknown): RunnerItem => ({
    type: 'function_call',
    call_id: item.id,
    name,
    arguments: JSON.stringify(args),
  })
  if (item.type === 'command_execution') return call('shell', { command: item.command })
  if (item.type === 'file_change') return call('apply_patch', { changes: item.changes })
  if (item.type === 'web_search') return call('web_search', { query: item.query })
  if (item.type === 'mcp_tool_call') return call(item.tool, item.arguments ?? {})
  return null
}

const outputOf = (item: Line): string => {
  if (item.type === 'command_execution') return item.aggregated_output ?? ''
  if (item.type === 'mcp_tool_call')
    return (
      item.error?.message ??
      (item.result?.content ?? [])
        .filter((part: Line) => part.type === 'text')
        .map((part: Line) => part.text)
        .join('\n')
    )
  if (item.type === 'web_search') return JSON.stringify(item.results ?? [])
  return item.status
}

// turns codex exec --json lines into runner events, and its turn.completed or turn.failed into the turn's end.
// codex sends a message or reasoning only once it is complete, so each comes as one delta of its whole text.
// An error line alone does not end the turn: codex goes on, and ends it with turn.failed if it can't.
export const createCodexNormaliser = (model: string) => {
  let next = 0
  // the tool calls whose item.started came, so their item.completed adds only the output
  const started = new Set<string>()

  const whole = (item: RunnerItem): RunnerEvent[] => {
    const index = next++
    return [
      { kind: 'item.added', index, item },
      { kind: 'item.done', index, item },
    ]
  }

  return (line: Line): { events: RunnerEvent[]; end?: TurnEnd } => {
    if (line.type === 'thread.started') return { events: [{ kind: 'session', native_ref: line.thread_id, model }] }

    if (line.type === 'item.started') {
      const call = callOf(line.item)
      if (!call) return { events: [] }
      started.add(line.item.id)
      return { events: whole(call) }
    }

    if (line.type === 'item.completed') {
      const item = line.item
      if (item.type === 'agent_message' || item.type === 'reasoning') {
        const index = next++
        const text: string = item.text ?? ''
        const [kind, empty, done]: [RunnerEvent['kind'], RunnerItem, RunnerItem] =
          item.type === 'agent_message'
            ? [
                'text.delta',
                { type: 'message', content: [] },
                { type: 'message', content: [{ type: 'output_text', text }] },
              ]
            : [
                'reasoning.delta',
                { type: 'reasoning', summary: [] },
                { type: 'reasoning', summary: [{ type: 'summary_text', text }] },
              ]
        return {
          events: [
            { kind: 'item.added', index, item: empty },
            ...(text ? [{ kind, index, delta: text } as RunnerEvent] : []),
            { kind: 'item.done', index, item: done },
          ],
        }
      }

      const call = callOf(item)
      if (!call) return { events: [] }
      return {
        events: [
          ...(started.delete(item.id) ? [] : whole(call)),
          ...whole({ type: 'function_call_output', call_id: item.id, output: outputOf(item) }),
        ],
      }
    }

    if (line.type === 'turn.completed') {
      const { input_tokens = 0, output_tokens = 0 } = line.usage ?? {}
      const usage = line.usage && { input_tokens, output_tokens, total_tokens: input_tokens + output_tokens }
      return { events: [], end: { outcome: 'completed', usage, model } }
    }

    if (line.type === 'turn.failed')
      return {
        events: [],
        end: {
          outcome: 'failed',
          error: { code: 'provider_error', message: line.error?.message ?? 'turn failed' },
          model,
        },
      }

    return { events: [] }
  }
}
