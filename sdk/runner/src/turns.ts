import { type ChildProcess, spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, open, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { claudeArgs, createClaudeNormaliser } from './claude.ts'
import { codexArgs, createCodexNormaliser } from './codex.ts'
import type { StopReason, TurnEnd, TurnStart } from './frames.ts'

const STDERR_LINES = 20
const KILL_AFTER_MS = 5_000

type Send = (frame: Record<string, unknown>) => void
type Frame = Record<string, unknown> & { turn_id: string; seq: number }

// the JSON lines a stream carries; a line that is not JSON is left out
async function* jsonLines(stream: AsyncIterable<Uint8Array>) {
  const decoder = new TextDecoder()
  let rest = ''
  for await (const chunk of stream) {
    const lines = (rest + decoder.decode(chunk, { stream: true })).split('\n')
    rest = lines.pop() ?? ''
    for (const line of lines) {
      try {
        yield JSON.parse(line) as Record<string, unknown>
      } catch {}
    }
  }
  try {
    if (rest.trim()) yield JSON.parse(rest) as Record<string, unknown>
  } catch {}
}

// signals a CLI's process group, which holds the CLI and every process it started; a group already gone is fine
const signalGroup = (proc: ChildProcess, signal: NodeJS.Signals) => {
  try {
    if (process.platform === 'win32')
      spawn('taskkill', ['/pid', String(proc.pid), '/T', ...(signal === 'SIGKILL' ? ['/F'] : [])], { stdio: 'ignore' })
    else process.kill(-proc.pid!, signal)
  } catch {}
}

// SIGTERM to a CLI's process group, SIGKILL if it is still there 5 s later
const stopGroup = (proc: ChildProcess) => {
  signalGroup(proc, 'SIGTERM')
  const kill = setTimeout(() => signalGroup(proc, 'SIGKILL'), KILL_AFTER_MS)
  proc.once('close', () => clearTimeout(kill))
}

// runs one CLI per turn in the session's scratch directory, and sends its events and its end
export const createTurns = ({ home, send }: { home: string; send: Send }) => {
  const running = new Map<string, ChildProcess>()
  // each stopped turn and the reason it was first stopped for
  const cancelled = new Map<string, StopReason>()
  // each turn's turn.event and turn.ended frames the server has not acked; sent again after a reconnect
  const unacked = new Map<string, Frame[]>()

  // keeps a turn's frame until it is acked, and sends it
  const emit = (frame: Frame) => {
    if (!unacked.has(frame.turn_id)) unacked.set(frame.turn_id, [])
    unacked.get(frame.turn_id)!.push(frame)
    send(frame)
  }

  const ack = (turnId: string, seq: number) => {
    const frames = unacked.get(turnId)?.filter(frame => frame.seq > seq)
    if (frames?.length) unacked.set(turnId, frames)
    else unacked.delete(turnId)
  }

  // stops a turn's CLI, now or as soon as it starts; the turn then ends stopped with the first reason
  const cancel = (turnId: string, reason: StopReason) => {
    if (cancelled.has(turnId)) return
    cancelled.set(turnId, reason)
    const proc = running.get(turnId)
    if (proc) stopGroup(proc)
  }

  return {
    // runs the turn's CLI and sends turn.accepted, its events and turn.ended; a turn that can't start ends failed
    start: async (turn: TurnStart) => {
      const ended = (seq: number, end: TurnEnd) => emit({ type: 'turn.ended', turn_id: turn.turn_id, seq, ...end })
      const failed = (message: string): TurnEnd => ({ outcome: 'failed', error: { code: 'harness_error', message } })

      const turnDir = join(home, 'turns', turn.turn_id)
      let proc: ChildProcess
      let exited: Promise<number | string>
      let normalise: ReturnType<typeof createClaudeNormaliser>
      try {
        if (turn.base !== 'claude-code' && turn.base !== 'codex')
          throw new Error(`This runner does not run ${turn.base} yet.`)
        const sessionDir = join(home, 'sessions', turn.session_id)
        await mkdir(sessionDir, { recursive: true })
        await mkdir(turnDir, { recursive: true })
        const promptPath = join(turnDir, 'prompt.txt')
        await writeFile(promptPath, turn.input)
        let command: string[]
        let env: Record<string, string> = {}
        if (turn.base === 'codex') {
          const codex = codexArgs(turn)
          command = ['codex', ...codex.args]
          env = codex.env
          normalise = createCodexNormaliser(turn.model ?? '')
        } else {
          // the MCP servers' headers carry secrets, so only this user reads the file
          const mcpConfig = join(turnDir, 'mcp.json')
          const mcpServers = turn.mcp_servers.map(({ name, transport, ...server }) => [
            name,
            { type: transport, ...server },
          ])
          await writeFile(mcpConfig, JSON.stringify({ mcpServers: Object.fromEntries(mcpServers) }), { mode: 0o600 })
          command = ['claude', ...claudeArgs(turn, crypto.randomUUID(), mcpConfig)]
          normalise = createClaudeNormaliser()
        }
        // its own process group, so a cancel stops the CLI and everything it started
        const prompt = await open(promptPath)
        try {
          proc = spawn(command[0]!, command.slice(1), {
            detached: true,
            cwd: sessionDir,
            env: { ...process.env, ...env },
            stdio: [prompt.fd, 'pipe', 'pipe'],
          })
          const child = proc
          exited = new Promise(resolve => child.once('close', (code, signal) => resolve(code ?? signal!)))
          await once(proc, 'spawn')
        } finally {
          await prompt.close()
        }
      } catch (err) {
        await rm(turnDir, { recursive: true, force: true })
        return ended(0, failed(err instanceof Error ? err.message : String(err)))
      }
      running.set(turn.turn_id, proc)
      emit({ type: 'turn.accepted', turn_id: turn.turn_id, seq: 0 })
      // a cancel that came before the CLI started
      if (cancelled.has(turn.turn_id)) stopGroup(proc)
      const timeout = setTimeout(() => cancel(turn.turn_id, 'timeout'), turn.timeout_seconds * 1000)

      let stderr = ''
      proc.stderr!.setEncoding('utf8').on('data', (chunk: string) => (stderr += chunk))
      let seq = 1
      let steps = 0
      let end: TurnEnd | undefined
      for await (const line of jsonLines(proc.stdout!)) {
        const out = normalise(line)
        for (const event of out.events) {
          emit({ type: 'turn.event', turn_id: turn.turn_id, seq: seq++, event })
          // a step is one tool call, of any tool
          if (event.kind === 'item.added' && event.item.type === 'function_call' && ++steps > turn.max_step)
            cancel(turn.turn_id, 'max_steps')
        }
        end ??= out.end
      }
      const exitCode = await exited
      clearTimeout(timeout)
      running.delete(turn.turn_id)
      await rm(turnDir, { recursive: true, force: true })
      const reason = cancelled.get(turn.turn_id)
      if (reason) {
        cancelled.delete(turn.turn_id)
        return ended(seq, { outcome: 'stopped', reason })
      }

      // a CLI that exits without a result line fails the turn with the end of its stderr
      const tail = stderr.trim().split('\n').slice(-STDERR_LINES).join('\n')
      ended(seq, end ?? failed(tail || `claude exited ${exitCode}`))
    },

    cancel,

    ack,

    // after a reconnect: sends again every frame the server has not acked
    resend: () => {
      for (const frames of unacked.values()) for (const frame of frames) send(frame)
    },

    stopAll: () => {
      for (const proc of running.values()) signalGroup(proc, 'SIGTERM')
    },
  }
}
