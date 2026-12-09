import { createRequire } from 'node:module'
import { constants, hostname } from 'node:os'
import { setTimeout as sleep } from 'node:timers/promises'

import { type Base, detectBases } from './bases.ts'
import type { TurnStart } from './frames.ts'
import { createTurns } from './turns.ts'

const SUBPROTOCOL = 'uhp-runner.1'
const FIRST_RETRY_MS = 1_000
const MAX_RETRY_MS = 30_000
const JITTER = 0.2
const STATUS_EVERY_MS = 5 * 60_000
const SERVER_RESTARTING = 1012
const { version } = createRequire(import.meta.url)('../package.json') as { version: string }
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

export const checkConnection = (options: RunnerOptions, bases: Base[]) =>
  new Promise<string>((resolve, reject) => {
    const url = new URL('/uhp/runner', options.server)
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
    const socket = new WebSocket(url, {
      headers: { authorization: `Bearer ${options.token}` },
      protocols: [SUBPROTOCOL],
    })
    socket.addEventListener('open', () => {
      socket.send(
        JSON.stringify({
          type: 'hello',
          runner_version: version,
          hostname: hostname(),
          os: `${process.platform}-${process.arch}`,
          slots: options.slots,
          bases,
        })
      )
    })
    socket.addEventListener('message', event => {
      const frame = JSON.parse(String(event.data))
      if (frame.type !== 'welcome') return
      resolve(frame.name)
      socket.close(1000)
    })
    socket.addEventListener('close', event =>
      reject(new Error(FINAL_CLOSES[event.code] ?? `Could not connect to ${options.server} (${event.code})`))
    )
  })

// keeps a socket to the server open, reconnecting after it drops; rejects once the server will not take the runner
export const run = async (options: RunnerOptions) => {
  const url = new URL('/uhp/runner', options.server)
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'

  let bases = await detectBases(options.bases, options.models)
  let socket: WebSocket | null = null
  // turn frames go out once the server has answered hello; the turns keep them until they are acked
  let welcomed = false
  const turns = createTurns({
    home: options.home,
    send: frame => {
      if (welcomed && socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify(frame))
    },
  })
  // the CLIs run in their own process groups, so stopping the runner stops them
  const stop = (signal: NodeJS.Signals) => {
    turns.stopAll()
    process.exit(128 + constants.signals[signal])
  }
  process.once('SIGINT', stop)
  process.once('SIGTERM', stop)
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
              runner_version: version,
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
          if (frame.type === 'ack') return turns.ack(frame.turn_id, frame.seq)
          if (frame.type !== 'welcome') return
          welcomed = true
          turns.resend()

          retryMs = FIRST_RETRY_MS
          log(`connected to ${options.server} as ${frame.name}`)
        })
        current.addEventListener('close', event => resolve(event.code))
      })
      socket = null
      welcomed = false

      // the turns go on while the runner reconnects, unless the server will not take it again
      const final = FINAL_CLOSES[code]
      if (final) {
        turns.stopAll()
        throw new Error(final)
      }
      if (code === SERVER_RESTARTING) {
        log('the server is restarting; reconnecting')
        continue
      }

      const delayMs = Math.round(retryMs * (1 + Math.random() * JITTER))
      log(`disconnected (${code}); reconnecting in ${delayMs} ms`)
      await sleep(delayMs)
      retryMs = Math.min(retryMs * 2, MAX_RETRY_MS)
    }
  } finally {
    clearInterval(statusTimer)
    process.off('SIGINT', stop)
    process.off('SIGTERM', stop)
  }
}
