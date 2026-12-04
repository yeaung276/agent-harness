import { hostname } from 'node:os'

import pkg from '../package.json' with { type: 'json' }
import { detectBases } from './bases.ts'
import type { TurnStart } from './frames.ts'
import { createTurns } from './turns.ts'

const SUBPROTOCOL = 'uhp-runner.1'
const FIRST_RETRY_MS = 1_000
const MAX_RETRY_MS = 30_000
const JITTER = 0.2
const STATUS_EVERY_MS = 5 * 60_000
const SERVER_RESTARTING = 1012
// closes after which the server will not take this runner again
const FINAL_CLOSES: Record<number, string> = {
  4401: 'The server refused the runner token: the runner was deleted, or the token is wrong',
  4409: 'Another runner connected with the same token',
}

export type RunnerOptions = {
  server: string
  token: string
  slots: number
  bases: string[]
  models: Record<string, string[]>
  home: string
}

const log = (line: string) => console.log(`${new Date().toISOString()} ${line}`)

// keeps a socket to the server open, reconnecting after it drops; rejects once the server will not take the runner
export const run = async (options: RunnerOptions) => {
  const url = new URL('/uhp/runner', options.server)
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'

  let bases = await detectBases(options.bases, options.models)
  let socket: WebSocket | null = null
  const turns = createTurns({
    home: options.home,
    send: frame => {
      if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify(frame))
    },
  })
  const statusTimer = setInterval(async () => {
    const next = await detectBases(options.bases, options.models)
    if (JSON.stringify(next) === JSON.stringify(bases)) return

    bases = next
    if (socket?.readyState === WebSocket.OPEN)
      socket.send(JSON.stringify({ type: 'status', slots: options.slots, bases }))
  }, STATUS_EVERY_MS)

  try {
    let retryMs = FIRST_RETRY_MS
    for (;;) {
      const code = await new Promise<number>(resolve => {
        const current = new WebSocket(url, {
          headers: { authorization: `Bearer ${options.token}` },
          protocols: [SUBPROTOCOL],
        })
        socket = current
        current.addEventListener('open', () => {
          current.send(
            JSON.stringify({
              type: 'hello',
              runner_version: pkg.version,
              hostname: hostname(),
              os: `${process.platform}-${process.arch}`,
              slots: options.slots,
              bases,
            })
          )
        })
        current.addEventListener('message', event => {
          const frame = JSON.parse(String(event.data))
          if (frame.type === 'turn.start')
            return void turns.start(frame as TurnStart).catch(err => log(`turn ${frame.turn_id} failed: ${err}`))
          if (frame.type === 'turn.cancel') return turns.cancel(frame.turn_id, 'cancelled')
          if (frame.type !== 'welcome') return

          retryMs = FIRST_RETRY_MS
          log(`connected to ${options.server} as ${frame.name}`)
        })
        current.addEventListener('close', event => resolve(event.code))
      })
      socket = null

      turns.stopAll()

      const final = FINAL_CLOSES[code]
      if (final) throw new Error(final)
      if (code === SERVER_RESTARTING) {
        log('the server is restarting; reconnecting')
        continue
      }

      const delayMs = Math.round(retryMs * (1 + Math.random() * JITTER))
      log(`disconnected (${code}); reconnecting in ${delayMs} ms`)
      await Bun.sleep(delayMs)
      retryMs = Math.min(retryMs * 2, MAX_RETRY_MS)
    }
  } finally {
    clearInterval(statusTimer)
  }
}
