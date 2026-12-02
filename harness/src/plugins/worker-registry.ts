import fp from 'fastify-plugin'

import { createWorkerRegistry } from '../services/workers/index.ts'

declare module 'fastify' {
  interface FastifyInstance {
    workerRegistry: Awaited<ReturnType<typeof createWorkerRegistry>>
  }
}

export const workerRegistry = fp(
  async app => {
    const { WORKER_CA_KEY, WORKER_CA_CERT } = app.config
    if (!WORKER_CA_KEY || !WORKER_CA_CERT)
      throw new Error('the server needs WORKER_CA_KEY and WORKER_CA_CERT for its workers')

    app.decorate(
      'workerRegistry',
      await createWorkerRegistry({ db: app.db, redis: app.redis, caKey: WORKER_CA_KEY, caCert: WORKER_CA_CERT })
    )
  },
  { name: 'worker-registry', dependencies: ['db', 'redis'] }
)
