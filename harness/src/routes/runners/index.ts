import type { FastifyPluginAsyncTypebox } from '@fastify/type-provider-typebox'
import type { WebSocket } from 'ws'

import { SUBPROTOCOL } from '../../plugins/runner-registry.ts'
import { runnerChannel } from '../../services/uhp-runners/channels.ts'

declare module 'fastify' {
  interface FastifyRequest {
    runner: { id: string; name: string } | null
  }
}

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
    async (socket: WebSocket, request) => {
      const { runner } = request
      if (!runner) {
        request.log.warn({ ip: request.ip }, 'runner token rejected')
        socket.close(4401, 'unknown runner token')
        return
      }

      const channel = runnerChannel(socket)

      const hello = await channel
        .waitHello(async (frame, reply) => {
          await app.runnerRegistry.recordHello(runner.id, frame)
          await app.runnerRegistry.connect(runner.id, channel)
          reply({ type: 'welcome', runner_id: runner.id, name: runner.name })
          request.log.info({ runnerId: runner.id, hostname: frame.hostname }, 'runner connected')
        })
        .catch(() => null)
      if (!hello) return

      channel.onStatus(frame => app.runnerRegistry.recordHello(runner.id, frame))
      channel.onTurnAccepted(frame => app.uhp.recorder.receive(frame))
      channel.onTurnEvent(frame => app.uhp.recorder.receive(frame))
      channel.onTurnEnded(frame => app.uhp.recorder.receive(frame))

      const code = await channel.waitClose()
      app.runnerRegistry
        .disconnect(runner.id, channel)
        .then(released => {
          if (released) request.log.info({ runnerId: runner.id, code }, 'runner disconnected')
        })
        .catch(err => request.log.error({ err, runnerId: runner.id }, 'runner release failed'))
    }
  )
}
