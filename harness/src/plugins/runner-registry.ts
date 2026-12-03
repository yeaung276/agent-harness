import { hostname } from 'node:os'

import websocket from '@fastify/websocket'
import fp from 'fastify-plugin'

import { createUHPRunnerRegistry } from '../services/uhp-runners/index.ts'

export const SUBPROTOCOL = 'uhp-runner.1'

const SWEEP_MS = 10_000

declare module 'fastify' {
  interface FastifyInstance {
    runnerRegistry: ReturnType<typeof createUHPRunnerRegistry>
  }
}

export const runnerRegistry = fp(
  async app => {
    await app.register(websocket, { options: { handleProtocols: () => SUBPROTOCOL } })
    app.decorate('runnerRegistry', createUHPRunnerRegistry({ db: app.db, redis: app.redis, pod: hostname() }))

    const timer = setInterval(() => {
      app.runnerRegistry.sweepConnections().catch(err => app.log.error({ err }, 'runner sweep failed'))
    }, SWEEP_MS)

    app.addHook('onClose', async () => {
      clearInterval(timer)
      app.runnerRegistry.closeAll()
    })
  },
  { name: 'runner-registry', dependencies: ['db', 'redis'] }
)
