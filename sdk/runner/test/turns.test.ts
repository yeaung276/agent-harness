import { afterAll, describe, expect, test } from 'bun:test'
import { chmod, mkdtemp, readdir, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { TurnStart } from '../src/frames.ts'

const FIXTURE = new URL('./fixtures/claude-turn.jsonl', import.meta.url).pathname
const CODEX_FIXTURE = new URL('./fixtures/codex-turn.jsonl', import.meta.url).pathname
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
if [ -n "$FAKE_CLAUDE_HANG" ]; then
  [ "$FAKE_CLAUDE_HANG" = ignore-term ] && trap '' TERM
  sleep 60 & echo $! > "$FAKE_CLAUDE_DIR/child"
  wait
fi
if [ -n "$FAKE_CLAUDE_FAIL" ]; then echo "starting" >&2; echo "not logged in" >&2; exit 1; fi
cat "${FIXTURE}"
`

// a codex that writes down how it was run and the first MCP header's value in its environment, then prints the turn
const FAKE_CODEX = `#!/bin/sh
printf '%s\\n' "$@" > "$FAKE_CLAUDE_DIR/args"
printf '%s' "$CH_MCP_0_0" > "$FAKE_CLAUDE_DIR/header"
pwd > "$FAKE_CLAUDE_DIR/cwd"
cat > "$FAKE_CLAUDE_DIR/stdin"
cat "${CODEX_FIXTURE}"
`

const dir = await realpath(await mkdtemp(join(tmpdir(), 'runner-turns-')))
const home = join(dir, 'home')
await Bun.write(join(dir, 'bin', 'claude'), FAKE_CLAUDE)
await chmod(join(dir, 'bin', 'claude'), 0o755)
await Bun.write(join(dir, 'bin', 'codex'), FAKE_CODEX)
await chmod(join(dir, 'bin', 'codex'), 0o755)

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
  max_step: 400,
  timeout_seconds: 7200,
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

// runs one turn whose claude hangs, cancels it once it is accepted, for timeout and then for cancelled, and returns
// the frames it sent and how long the cancel took to end the turn
const runCancelled = async (turn: TurnStart, hang: 'yes' | 'ignore-term') => {
  const script = `import { createTurns } from ${JSON.stringify(TURNS_MODULE)}
const frames = []
let accepted
const ready = new Promise(resolve => (accepted = resolve))
const turns = createTurns({ home: ${JSON.stringify(home)}, send: frame => {
  frames.push(frame)
  if (frame.type === 'turn.accepted') accepted()
} })
const started = turns.start(${JSON.stringify(turn)})
await ready
await Bun.sleep(300)
const at = Date.now()
turns.cancel(${JSON.stringify(turn.turn_id)}, 'timeout')
turns.cancel(${JSON.stringify(turn.turn_id)}, 'cancelled')
await started
console.log(JSON.stringify({ frames, ms: Date.now() - at }))`
  const proc = Bun.spawn([process.execPath, '-e', script], {
    env: {
      ...process.env,
      PATH: `${join(dir, 'bin')}:${process.env.PATH}`,
      FAKE_CLAUDE_DIR: dir,
      FAKE_CLAUDE_HANG: hang,
    },
    stdout: 'pipe',
  })
  return JSON.parse(await new Response(proc.stdout).text()) as { frames: Record<string, any>[]; ms: number }
}

// whether a process is still there
const alive = (pid: number) => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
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

    expect(frames[0]).toEqual({ type: 'turn.accepted', turn_id: turn.turn_id, seq: 0 })
    const events = frames.filter(frame => frame.type === 'turn.event')
    expect(events.map(frame => frame.seq)).toEqual(events.map((_, i) => i + 1))
    expect(events[0]!.event).toMatchObject({ kind: 'session', model: 'claude-haiku-5-5' })
    expect(frames.at(-1)).toEqual({
      type: 'turn.ended',
      turn_id: turn.turn_id,
      seq: events.length + 1,
      outcome: 'completed',
      usage: { input_tokens: 96_458, output_tokens: 80, total_tokens: 96_538 },
      model: 'claude-haiku-5-5',
    })
    expect(await readdir(join(home, 'turns'))).toEqual([])
  })

  test("a cancel stops the CLI and what it started with SIGTERM to its process group; the turn ends stopped with the first cancel's reason", async () => {
    const turn = turnOf()

    const { frames, ms } = await runCancelled(turn, 'yes')

    expect(frames[0]).toEqual({ type: 'turn.accepted', turn_id: turn.turn_id, seq: 0 })
    expect(frames.at(-1)).toEqual({
      type: 'turn.ended',
      turn_id: turn.turn_id,
      seq: 1,
      outcome: 'stopped',
      reason: 'timeout',
    })
    expect(ms).toBeLessThan(2_000)
    expect(alive(Number(await Bun.file(join(dir, 'child')).text()))).toBe(false)
    expect(await readdir(join(home, 'turns'))).toEqual([])
  })

  test('a CLI that ignores SIGTERM is killed 5 s later; the turn ends stopped', async () => {
    const turn = turnOf()

    const { frames, ms } = await runCancelled(turn, 'ignore-term')

    expect(frames.at(-1)).toEqual({
      type: 'turn.ended',
      turn_id: turn.turn_id,
      seq: 1,
      outcome: 'stopped',
      reason: 'timeout',
    })
    expect(ms).toBeGreaterThanOrEqual(5_000)
    expect(alive(Number(await Bun.file(join(dir, 'child')).text()))).toBe(false)
  }, 15_000)

  test('a cancel that comes before the CLI started stops it as soon as it starts; the turn ends stopped cancelled', async () => {
    const turn = turnOf()
    const script = `import { createTurns } from ${JSON.stringify(TURNS_MODULE)}
const frames = []
const turns = createTurns({ home: ${JSON.stringify(home)}, send: frame => frames.push(frame) })
const at = Date.now()
const started = turns.start(${JSON.stringify(turn)})
turns.cancel(${JSON.stringify(turn.turn_id)}, 'cancelled')
await started
console.log(JSON.stringify({ frames, ms: Date.now() - at }))`
    const proc = Bun.spawn([process.execPath, '-e', script], {
      env: {
        ...process.env,
        PATH: `${join(dir, 'bin')}:${process.env.PATH}`,
        FAKE_CLAUDE_DIR: dir,
        FAKE_CLAUDE_HANG: 'yes',
      },
      stdout: 'pipe',
    })

    const { frames, ms } = JSON.parse(await new Response(proc.stdout).text())

    expect(frames).toEqual([
      { type: 'turn.accepted', turn_id: turn.turn_id, seq: 0 },
      { type: 'turn.ended', turn_id: turn.turn_id, seq: 1, outcome: 'stopped', reason: 'cancelled' },
    ])
    expect(ms).toBeLessThan(2_000)
    expect(await readdir(join(home, 'turns'))).toEqual([])
  })

  test('a turn with as many tool calls as max_step ends completed', async () => {
    const turn = turnOf({ max_step: 1 })

    const frames = await run(turn)

    expect(
      frames.filter(frame => frame.event?.item?.type === 'function_call' && frame.event.kind === 'item.added')
    ).toHaveLength(1)
    expect(frames.at(-1)).toMatchObject({ type: 'turn.ended', outcome: 'completed' })
  })

  test("a turn's frames are kept until acked, and resend sends the ones not acked again", async () => {
    const turn = turnOf()
    const script = `import { createTurns } from ${JSON.stringify(TURNS_MODULE)}
const sent = []
const turns = createTurns({ home: ${JSON.stringify(home)}, send: frame => sent.push(frame) })
await turns.start(${JSON.stringify(turn)})
const first = sent.length
turns.ack(${JSON.stringify(turn.turn_id)}, 2)
turns.resend()
const resent = sent.slice(first)
turns.ack(${JSON.stringify(turn.turn_id)}, resent.at(-1).seq)
turns.resend()
console.log(JSON.stringify({ sent: sent.slice(0, first), resent, after: sent.length - first - resent.length }))`
    const proc = Bun.spawn([process.execPath, '-e', script], {
      env: { ...process.env, PATH: `${join(dir, 'bin')}:${process.env.PATH}`, FAKE_CLAUDE_DIR: dir },
      stdout: 'pipe',
    })

    const { sent, resent, after } = JSON.parse(await new Response(proc.stdout).text())

    expect(resent).toEqual(sent.filter((frame: Record<string, any>) => frame.seq > 2))
    expect(resent.at(-1)).toMatchObject({ type: 'turn.ended', outcome: 'completed' })
    expect(after).toBe(0)
  })

  test('a tool call past max_step stops the turn; it ends stopped with max_steps', async () => {
    const turn = turnOf({ max_step: 0 })

    const frames = await run(turn)

    expect(frames.at(-1)).toMatchObject({ type: 'turn.ended', outcome: 'stopped', reason: 'max_steps' })
  })

  test('a turn past timeout_seconds is stopped; it ends stopped with timeout', async () => {
    const turn = turnOf({ timeout_seconds: 1 })

    const frames = await run(turn, { FAKE_CLAUDE_HANG: 'yes' })

    expect(frames.at(-1)).toEqual({
      type: 'turn.ended',
      turn_id: turn.turn_id,
      seq: 1,
      outcome: 'stopped',
      reason: 'timeout',
    })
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
      seq: 1,
      outcome: 'failed',
      error: { code: 'harness_error', message: 'starting\nnot logged in' },
    })
  })

  test("runs codex in the session's directory with the prompt on stdin and the MCP header values only in its environment", async () => {
    const turn = turnOf({ base: 'codex', model: 'gpt-5.5' })

    const frames = await run(turn)

    expect(await Bun.file(join(dir, 'cwd')).text()).toBe(`${join(home, 'sessions', 'hsess_1')}\n`)
    expect(await Bun.file(join(dir, 'stdin')).text()).toBe('Run echo hi')
    expect(await Bun.file(join(dir, 'header')).text()).toBe('Bearer temporary')
    const args = await Bun.file(join(dir, 'args')).text()
    expect(args).toContain('exec\n--json\n')
    expect(args).not.toContain('Bearer')
    expect(frames[0]).toEqual({ type: 'turn.accepted', turn_id: turn.turn_id, seq: 0 })
    expect(frames[1]!.event).toEqual({
      kind: 'session',
      native_ref: '0199a213-81c0-7800-8aa1-bbab2a035a53',
      model: 'gpt-5.5',
    })
    expect(frames.at(-1)).toMatchObject({ type: 'turn.ended', outcome: 'completed', model: 'gpt-5.5' })
    expect(await readdir(join(home, 'turns'))).toEqual([])
  })

  test('a turn of a base this runner does not run fails', async () => {
    const turn = turnOf({ base: 'gemini' })

    expect(await run(turn)).toEqual([
      {
        type: 'turn.ended',
        turn_id: turn.turn_id,
        seq: 0,
        outcome: 'failed',
        error: { code: 'harness_error', message: 'This runner does not run gemini yet.' },
      },
    ])
  })
})
