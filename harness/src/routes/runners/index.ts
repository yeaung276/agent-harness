import type { FastifyPluginAsyncTypebox } from '@fastify/type-provider-typebox'
import { Value } from 'typebox/value'
import type { RawData, WebSocket } from 'ws'

import { SUBPROTOCOL } from '../../plugins/runner-registry.ts'
import type { RunnerConnection } from '../../services/runners/index.ts'
import { RunnerFrame } from './schema.ts'

const HELLO_TIMEOUT_MS = 10_000

declare module 'fastify' {
  interface FastifyRequest {
    runner: { id: string; name: string } | null
  }
}

// an unknown token is closed with 4401 after the upgrade, not refused before it, so the runner can tell it from a network failure
export const runnerRoutes: FastifyPluginAsyncTypebox = async app => {
  app.decorateRequest('runner', null)

  app.get(
    '/runner',
    {
      websocket: true,
      preValidation: async (request, reply) => {
        const offered = request.headers['sec-websocket-protocol']?.split(',').map(protocol => protocol.trim()) ?? []
        if (!offered.includes(SUBPROTOCOL))
          return reply.status(400).send({ error: `Use the ${SUBPROTOCOL} subprotocol` })

        const token = request.headers.authorization?.match(/^Bearer (\S+)$/i)?.[1]
        request.runner = token ? await app.runnerRegistry.verify(token) : null
      },
    },
    (socket: WebSocket, request) => {
      const { runner } = request
      if (!runner) {
        request.log.warn({ ip: request.ip }, 'runner token rejected')
        socket.close(4401, 'unknown runner token')
        return
      }

      const connection: RunnerConnection = { socket, connectionId: crypto.randomUUID(), lastPongAt: Date.now() }
      const helloTimer = setTimeout(() => socket.close(4400, 'no hello'), HELLO_TIMEOUT_MS)
      let greeted = false

      // null when it is not JSON or not a frame the server knows
      const parseFrame = (data: RawData) => {
        let frame: unknown = null
        try {
          frame = JSON.parse(data.toString())
        } catch {}
        return Value.Check(RunnerFrame, frame) ? frame : null
      }

      const receive = async (data: RawData) => {
        const frame = parseFrame(data)
        if (!frame) return socket.close(4400, 'malformed frame')

        if (frame.type === 'hello') {
          clearTimeout(helloTimer)
          greeted = true
          await app.runnerRegistry.recordHello(runner.id, frame)
          await app.runnerRegistry.connect(runner.id, connection)
          socket.send(JSON.stringify({ type: 'welcome', runner_id: runner.id, name: runner.name }))
          request.log.info({ runnerId: runner.id, hostname: frame.hostname }, 'runner connected')
          return
        }

        if (!greeted) return socket.close(4400, 'status before hello')
        await app.runnerRegistry.recordHello(runner.id, frame)
      }

      socket.on('pong', () => {
        connection.lastPongAt = Date.now()
      })

      socket.on('message', data => {
        receive(data).catch(err => {
          request.log.error({ err, runnerId: runner.id }, 'runner frame failed')
          socket.close(1011, 'server error')
        })
      })

      socket.on('close', code => {
        clearTimeout(helloTimer)
        app.runnerRegistry
          .disconnect(runner.id, connection)
          .then(released => {
            if (released) request.log.info({ runnerId: runner.id, code }, 'runner disconnected')
          })
          .catch(err => request.log.error({ err, runnerId: runner.id }, 'runner release failed'))
      })
    }
  )
}
