import type { Static } from 'typebox'
import { Value } from 'typebox/value'
import type { RawData, WebSocket } from 'ws'

import { logger } from '../../logger.ts'
import { RunnerFrame } from '../../routes/runners/schema.ts'

const log = logger('runner-channel')

const HELLO_TIMEOUT_MS = 10_000

export const runnerChannel = (socket: WebSocket) => {
  const connId = crypto.randomUUID()
  let lastPongAt = Date.now()
  let slots = 0
  let greeted = false

  const handlers: Partial<Record<string, (frame: never, reply: typeof send) => unknown>> = {}

  const greeting = Promise.withResolvers<Extract<Static<typeof RunnerFrame>, { type: 'hello' }>>()
  const closing = Promise.withResolvers<number>()

  const helloTimer = setTimeout(() => {
    greeting.reject(new Error('no hello'))
    socket.close(4400, 'no hello')
  }, HELLO_TIMEOUT_MS)

  const send = (frame: unknown) => socket.send(JSON.stringify(frame))

  const parseFrame = (data: RawData) => {
    let frame: unknown = null
    try {
      frame = JSON.parse(data.toString())
    } catch {}
    return Value.Check(RunnerFrame, frame) ? frame : null
  }

  socket.on('pong', () => {
    lastPongAt = Date.now()
  })

  socket.on('message', async data => {
    const frame = parseFrame(data)
    if (!frame) return socket.close(4400, 'malformed frame')
    if (frame.type === 'hello') {
      clearTimeout(helloTimer)
      greeted = true
      slots = frame.slots
    } else if (!greeted) return socket.close(4400, 'frame before hello')
    else if (!(await greeting.promise.catch(() => null))) return

    // uhp:runner takes the new slots at the next connection sweep
    if (frame.type === 'status') slots = frame.slots
    try {
      await handlers[frame.type]?.(frame as never, send)
    } catch (err) {
      log.error({ err, type: frame.type }, 'runner frame failed')
      socket.close(1011, 'server error')
    }
    if (frame.type === 'hello') greeting.resolve(frame)
  })

  socket.on('close', code => {
    clearTimeout(helloTimer)
    greeting.reject(new Error('closed before hello'))
    closing.resolve(code)
  })

  return {
    connId: () => connId,

    slots: () => slots,

    lastPongAt: () => lastPongAt,

    close: (code: number, reason: string) => socket.close(code, reason),

    terminate: () => socket.terminate(),

    ping: () => socket.ping(),

    send,

    waitHello: (fn: (frame: Extract<Static<typeof RunnerFrame>, { type: 'hello' }>, reply: typeof send) => unknown) => {
      handlers.hello = fn
      return greeting.promise
    },

    waitClose: () => closing.promise,

    onStatus: (fn: (frame: Extract<Static<typeof RunnerFrame>, { type: 'status' }>, reply: typeof send) => unknown) => {
      handlers.status = fn
    },

    onTurnAccepted: (
      fn: (frame: Extract<Static<typeof RunnerFrame>, { type: 'turn.accepted' }>, reply: typeof send) => unknown
    ) => {
      handlers['turn.accepted'] = fn
    },

    onTurnEvent: (
      fn: (frame: Extract<Static<typeof RunnerFrame>, { type: 'turn.event' }>, reply: typeof send) => unknown
    ) => {
      handlers['turn.event'] = fn
    },

    onTurnEnded: (
      fn: (frame: Extract<Static<typeof RunnerFrame>, { type: 'turn.ended' }>, reply: typeof send) => unknown
    ) => {
      handlers['turn.ended'] = fn
    },
  }
}

export type RunnerChannel = ReturnType<typeof runnerChannel>
