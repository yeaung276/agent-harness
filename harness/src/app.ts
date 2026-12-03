import { join } from 'node:path'

import type { TypeBoxTypeProvider } from '@fastify/type-provider-typebox'
import Fastify, { type FastifyServerOptions } from 'fastify'

import type { Config } from './config.ts'
import { bindLogger } from './logger.ts'
import { chromium } from './plugins/chromium.ts'
import { db } from './plugins/db.ts'
import { logStream } from './plugins/log-stream.ts'
import { multipart } from './plugins/multipart.ts'
import { proxy } from './plugins/proxy.ts'
import { redis } from './plugins/redis.ts'
import { runnerRegistry } from './plugins/runner-registry.ts'
import { sandbox } from './plugins/sandbox.ts'
import { services } from './plugins/services.ts'
import { uhp } from './plugins/uhp.ts'
import { workerRegistry } from './plugins/worker-registry.ts'
import { api } from './routes/api/index.ts'
import { mcp } from './routes/mcp/index.ts'
import { runnerRoutes } from './routes/runners/index.ts'
import { web } from './routes/web/index.ts'
import { workerRoutes } from './routes/workers/index.ts'
import { HttpError } from './services/http-error.ts'
import { registerWithServer } from './services/workers/registration.ts'

declare module 'fastify' {
  interface FastifyInstance {
    config: Config
  }
}

const logger = ({ NODE_ENV, LOG_LEVEL }: Config): FastifyServerOptions['logger'] =>
  NODE_ENV === 'development'
    ? {
        level: LOG_LEVEL,
        transport: {
          target: 'pino-pretty',
          options: { colorize: true, translateTime: 'HH:MM:ss.l', ignore: 'pid,hostname', singleLine: true },
        },
      }
    : { level: LOG_LEVEL }

const buildWorker = async (config: Config) => {
  const registration = config.NODE_ENV !== 'development' ? await registerWithServer(config) : null
  const app = Fastify({
    logger: logger(config),
    https: registration?.https ?? null,
  }).withTypeProvider<TypeBoxTypeProvider>()
  bindLogger(app.log)

  app.decorate('config', config)

  app.setErrorHandler((err: Error & { statusCode?: number }, request, reply) => {
    if (err instanceof HttpError || (err.statusCode !== undefined && err.statusCode < 500)) throw err
    request.log.error({ err }, 'request failed')
    return reply.status(500).send({ statusCode: 500, error: 'Internal Server Error', message: 'Internal Server Error' })
  })
  await app.register(db)
  await app.register(redis)
  await app.register(services)

  await app.register(logStream)
  await app.register(sandbox)
  await app.register(chromium)
  if (registration) await app.register(registration.statsReporter)

  return app
}

const buildServer = async (config: Config) => {
  const app = Fastify({
    logger: logger(config),
    https: null,
  }).withTypeProvider<TypeBoxTypeProvider>()
  bindLogger(app.log)

  app.decorate('config', config)

  app.setErrorHandler((err: Error & { statusCode?: number }, request, reply) => {
    if (err instanceof HttpError || (err.statusCode !== undefined && err.statusCode < 500)) throw err
    request.log.error({ err }, 'request failed')
    return reply.status(500).send({ statusCode: 500, error: 'Internal Server Error', message: 'Internal Server Error' })
  })

  await app.register(db, { migrationsFolder: join(import.meta.dirname, '..', 'drizzle') })
  await app.register(redis)
  await app.register(services)

  await app.register(workerRegistry)
  await app.register(runnerRegistry)
  await app.register(proxy)
  await app.register(multipart)
  await app.register(uhp)

  await app.register(api, { prefix: '/api/v1' })
  await app.register(mcp, { prefix: '/mcp' })
  await app.register(workerRoutes, { prefix: '/workers' })
  await app.register(runnerRoutes, { prefix: '/uhp' })
  await app.register(web, { docsFolder: join(import.meta.dirname, '..', '..', 'docs') })

  return app
}

export const buildApp = (config: Config) => (config.APP_MODE === 'worker' ? buildWorker(config) : buildServer(config))
