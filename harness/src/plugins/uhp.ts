import fp from 'fastify-plugin'

import { createUhpHarnessService } from '../services/uhp-harnesses/index.ts'
import { createUhpResponseService } from '../services/uhp-responses/index.ts'
import { createUhpTurnRecorder } from '../services/uhp-runners/recorder.ts'

declare module 'fastify' {
  interface FastifyInstance {
    uhp: {
      harnesses: ReturnType<typeof createUhpHarnessService>
      responses: ReturnType<typeof createUhpResponseService>
      recorder: ReturnType<typeof createUhpTurnRecorder>
    }
  }
}

// the server's UHP harnesses and tasks: tasks run on the runners of the runner registry
export const uhp = fp(
  async app => {
    const harnesses = createUhpHarnessService({
      db: app.db,
      redis: app.redis,
      dataEncryptionKey: app.config.DATA_ENCRYPTION_KEY,
      workspaceService: app.services.workspaces,
      publicUrl: app.config.PUBLIC_URL,
    })

    const responses = createUhpResponseService({
      db: app.db,
      redis: app.redis,
      runners: app.runnerRegistry,
      harnesses,
      tokens: app.services.tokens,
      eventsTtlSeconds: app.config.UHP_EVENTS_TTL_SECONDS,
      defaultTimeoutSeconds: app.config.UHP_DEFAULT_TIMEOUT_SECONDS,
      defaultMaxStep: app.config.UHP_DEFAULT_MAX_STEP,
      publicUrl: app.config.PUBLIC_URL,
    })

    const recorder = createUhpTurnRecorder({ responses })

    app.decorate('uhp', { harnesses, responses, recorder })

    app.addHook('onClose', async () => {
      responses.close()
    })
  },
  { name: 'uhp', dependencies: ['db', 'redis', 'services', 'runner-registry'] }
)
