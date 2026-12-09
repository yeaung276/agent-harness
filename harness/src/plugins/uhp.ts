import fp from 'fastify-plugin'

import { createUhpHarnessService } from '../services/uhp-harnesses/index.ts'
import { createUhpResponseService } from '../services/uhp-responses/index.ts'
import { createUhpTurnRecorder } from '../services/uhp-runners/recorder.ts'

const SWEEP_EVERY_MS = 10_000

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
      registry: app.runnerRegistry,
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

    const recorder = createUhpTurnRecorder({
      db: app.db,
      responses,
      redis: app.redis,
      runners: app.runnerRegistry,
      graceMs: app.config.UHP_RUNNER_GRACE_MS,
    })

    app.decorate('uhp', { harnesses, responses, recorder })

    // the turn sweep runs on every pod
    const sweeping = setInterval(
      () => void recorder.sweep().catch(err => app.log.error({ err }, 'turn sweep failed')),
      SWEEP_EVERY_MS
    )
    sweeping.unref()

    app.addHook('onClose', async () => {
      clearInterval(sweeping)
      responses.close()
    })
  },
  { name: 'uhp', dependencies: ['db', 'redis', 'services', 'runner-registry'] }
)
