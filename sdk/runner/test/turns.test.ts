import { afterAll, describe, expect, test } from 'bun:test'
import { chmod, mkdtemp, readdir, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { TurnStart } from '../src/frames.ts'

const FIXTURE = new URL('./fixtures/claude-turn.jsonl', import.meta.url).pathname
const TURNS_MODULE = join(import.meta.dirname, '..', 'src', 'turns.ts')

// a claude that writes down how it was run and its mcp.json with the file's mode, then prints the recorded turn,
// or fails when FAKE_CLAUDE_FAIL is set
const FAKE_CLAUDE = `#!/bin/sh
printf '%s\\n' "$@" > "$FAKE_CLAUDE_DIR/args"
while [ $# -gt 0 ]; do
  if [ "$1" = --mcp-config ]; then cp "$2" "$FAKE_CLAUDE_DIR/mcp.json"; ls -l "$2" | cut -c1-10 > "$FAKE_CLAUDE_DIR/mcp-mode"; fi
  shift
done
pwd > "$FAKE_CLAUDE_DIR/cwd"
cat > "$FAKE_CLAUDE_DIR/stdin"
if [ -n "$FAKE_CLAUDE_FAIL" ]; then echo "starting" >&2; echo "not logged in" >&2; exit 1; fi
cat "${FIXTURE}"
`

const dir = await realpath(await mkdtemp(join(tmpdir(), 'runner-turns-')))
const home = join(dir, 'home')
await Bun.write(join(dir, 'bin', 'claude'), FAKE_CLAUDE)
await chmod(join(dir, 'bin', 'claude'), 0o755)

afterAll(async () => {
  await rm(dir, { recursive: true, force: true })
})

const turnOf = (fields: Partial<TurnStart> = {}): TurnStart => ({
  type: 'turn.start',
  turn_id: `resp_${crypto.randomUUID().slice(0, 8)}`,
  session_id: 'hsess_1',
  base: 'claude-code',
  model: 'claude-haiku-5-5',
  native_ref: null,
  instructions: 'Use bun.',
  input: 'Run echo hi',
  mcp_servers: [
    {
      name: 'sandbox',
      url: 'http://localhost:3000/mcp/sandboxes/ws-1',
      transport: 'http',
      headers: { Authorization: 'Bearer temporary' },
    },
  ],
  disabled_tools: ['WebSearch'],
  ...fields,
})

// runs one turn and returns the frames it sent. Bun reads PATH once at start, so the turn runs in a Bun process
// started with the fake claude first on PATH.
const run = async (turn: TurnStart, env: Record<string, string> = {}) => {
  const script = `import { createTurns } from ${JSON.stringify(TURNS_MODULE)}
const frames = []
await createTurns({ home: ${JSON.stringify(home)}, send: frame => frames.push(frame) }).start(${JSON.stringify(turn)})
console.log(JSON.stringify(frames))`
  const proc = Bun.spawn([process.execPath, '-e', script], {
    env: { ...process.env, PATH: `${join(dir, 'bin')}:${process.env.PATH}`, FAKE_CLAUDE_DIR: dir, ...env },
    stdout: 'pipe',
  })
  return JSON.parse(await new Response(proc.stdout).text()) as Record<string, any>[]
}

describe('createTurns', () => {
  test("runs claude in the session's directory with the prompt on stdin and the turn's MCP servers, and sends its events and end", async () => {
    const turn = turnOf()

    const frames = await run(turn)

    expect(await Bun.file(join(dir, 'cwd')).text()).toBe(`${join(home, 'sessions', 'hsess_1')}\n`)
    expect(await Bun.file(join(dir, 'stdin')).text()).toBe('Run echo hi')
    const args = (await Bun.file(join(dir, 'args')).text()).trim().split('\n')
    expect(args).toContain('--session-id')
    expect(args.slice(args.indexOf('--disallowedTools'), args.indexOf('--disallowedTools') + 2)).toEqual([
      '--disallowedTools',
      'WebSearch',
    ])
    expect(args.slice(args.indexOf('--mcp-config'), args.indexOf('--mcp-config') + 2)).toEqual([
      '--mcp-config',
      join(home, 'turns', turn.turn_id, 'mcp.json'),
    ])
    expect(await Bun.file(join(dir, 'mcp.json')).json()).toEqual({
      mcpServers: {
        sandbox: {
          type: 'http',
          url: 'http://localhost:3000/mcp/sandboxes/ws-1',
          headers: { Authorization: 'Bearer temporary' },
        },
      },
    })
    expect(await Bun.file(join(dir, 'mcp-mode')).text()).toBe('-rw-------\n')

    expect(frames[0]).toEqual({ type: 'turn.accepted', turn_id: turn.turn_id })
    const events = frames.filter(frame => frame.type === 'turn.event')
    expect(events.map(frame => frame.seq)).toEqual(events.map((_, i) => i))
    expect(events[0]!.event).toMatchObject({ kind: 'session', model: 'claude-haiku-5-5' })
    expect(frames.at(-1)).toEqual({
      type: 'turn.ended',
      turn_id: turn.turn_id,
      seq: events.length,
      outcome: 'completed',
      usage: { input_tokens: 96_458, output_tokens: 80, total_tokens: 96_538 },
      model: 'claude-haiku-5-5',
    })
    expect(await readdir(join(home, 'turns'))).toEqual([])
  })

  test('a later turn resumes the native session', async () => {
    await run(turnOf({ native_ref: 'native-1' }))

    const args = (await Bun.file(join(dir, 'args')).text()).trim().split('\n')
    expect(args.slice(args.indexOf('--resume'), args.indexOf('--resume') + 2)).toEqual(['--resume', 'native-1'])
  })

  test('a claude that exits without a result fails the turn with the end of its stderr', async () => {
    const turn = turnOf()

    const frames = await run(turn, { FAKE_CLAUDE_FAIL: '1' })

    expect(frames.at(-1)).toEqual({
      type: 'turn.ended',
      turn_id: turn.turn_id,
      seq: 0,
      outcome: 'failed',
      error: { code: 'harness_error', message: 'starting\nnot logged in' },
    })
  })

  test('a codex turn fails: this runner runs claude-code only', async () => {
    const turn = turnOf({ base: 'codex' })

    expect(await run(turn)).toEqual([
      {
        type: 'turn.ended',
        turn_id: turn.turn_id,
        seq: 0,
        outcome: 'failed',
        error: { code: 'harness_error', message: 'This runner does not run codex yet.' },
      },
    ])
  })
})
