import type { WebSocket } from 'ws'

import { logger } from '../../logger.ts'
import { Frame } from './utils/frame.utils.ts'

const log = logger('runner-channel')

const HELLO_TIMEOUT_MS = 10_000

export const runnerChannel = (socket: WebSocket) => {
  const connId = crypto.randomUUID()
  let lastPongAt = Date.now()
  let slots = 0

  const handlers: Partial<Record<string, (frame: never) => unknown>> = {}

  const greeting = Promise.withResolvers<Frame<'hello'>>()
  const closing = Promise.withResolvers<number>()

  const helloTimer = setTimeout(() => {
    greeting.reject(new Error('no hello'))
    socket.close(4400, 'no hello')
  }, HELLO_TIMEOUT_MS)

  const send = (frame: unknown) => socket.send(JSON.stringify(frame))

  socket.on('pong', () => {
    lastPongAt = Date.now()
  })

  socket.on('message', async data => {
    const frame = Frame(data, send)
    if (!frame) return socket.close(4400, 'malformed frame')
    if (frame.type === 'hello') {
      clearTimeout(helloTimer)
      slots = frame.slots
      greeting.resolve(frame)
    } else if (Bun.peek.status(greeting.promise) !== 'fulfilled') return socket.close(4400, 'frame before hello')

    // uhp:runner takes the new slots at the next connection sweep
    if (frame.type === 'status') slots = frame.slots
    try {
      await handlers[frame.type]?.(frame as never)
    } catch (err) {
      log.error({ err, type: frame.type }, 'runner frame failed')
      socket.close(1011, 'server error')
    }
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

    waitHello: () => greeting.promise,

    waitClose: () => closing.promise,

    onStatus: (fn: (frame: Frame<'status'>) => unknown) => {
      handlers.status = fn
    },

    onTurnAccepted: (fn: (frame: Frame<'turn.accepted'>) => unknown) => {
      handlers['turn.accepted'] = fn
    },

    onTurnEvent: (fn: (frame: Frame<'turn.event'>) => unknown) => {
      handlers['turn.event'] = fn
    },

    onTurnEnded: (fn: (frame: Frame<'turn.ended'>) => unknown) => {
      handlers['turn.ended'] = fn
    },
  }
}

export type RunnerChannel = ReturnType<typeof runnerChannel>
