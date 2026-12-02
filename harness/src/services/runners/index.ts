import { randomBytes } from 'node:crypto'

import { desc, eq, inArray, sql } from 'drizzle-orm'
import type { Redis } from 'ioredis'
import type { WebSocket } from 'ws'

import { runners, users } from '../../db/schema.ts'
import type { Db } from '../../db/type.ts'
import { logger } from '../../logger.ts'
import { HttpError } from '../http-error.ts'
import { hash, presenceKey } from './utils/runners.utils.ts'

const log = logger('runner-registry')

const PREFIX = 'rnr_'
const PRESENCE_TTL_MS = 30_000
const PONG_TIMEOUT_MS = 30_000

const RENEW_UNLESS_TAKEN = `
local held = redis.call('hget', KEYS[1], 'connectionId')
if held and held ~= ARGV[1] then return 0 end
redis.call('hset', KEYS[1], 'pod', ARGV[2], 'connectionId', ARGV[1])
return redis.call('pexpire', KEYS[1], ARGV[3])`

const DELETE_IF_HOLDS =
  "if redis.call('hget', KEYS[1], 'connectionId') == ARGV[1] then return redis.call('del', KEYS[1]) end return 0"

export type RunnerBase = (typeof runners.$inferSelect)['bases'][number]

export type RunnerConnection = { socket: WebSocket; connectionId: string; lastPongAt: number }

export const createRunnerRegistry = ({ db, redis, pod }: { db: Db; redis: Redis; pod: string }) => {
  const connections = new Map<string, RunnerConnection>()

  const activeRunnersInHost = async () => {
    if (!connections.size) return new Set<string>()

    const rows = await db
      .select({ id: runners.id })
      .from(runners)
      .where(inArray(runners.id, Array.from(connections.keys())))
    return new Set(rows.map(row => row.id))
  }

  const renewRunnerConnClaim = async (id: string, connectionId: string) => {
    const renewed = await redis.eval(RENEW_UNLESS_TAKEN, 1, presenceKey(id), connectionId, pod, PRESENCE_TTL_MS)
    if (renewed !== 1) throw new Error(`runner ${id} is claimed by another connection`)
  }

  const createRunnerConnClaim = async (id: string, connectionId: string) => {
    const results = await redis
      .multi()
      .hset(presenceKey(id), { pod, connectionId })
      .pexpire(presenceKey(id), PRESENCE_TTL_MS)
      .exec()
    if (results?.[1]?.[1] !== 1) throw new Error(`runner ${id} could not be claimed`)
  }

  const releaseRunnerConnClaim = async (id: string, connectionId: string) => {
    await redis.eval(DELETE_IF_HOLDS, 1, presenceKey(id), connectionId)
    await db
      .update(runners)
      .set({ lastSeenAt: sql`now()` })
      .where(eq(runners.id, id))
  }

  return {
    connect: async (id: string, connection: RunnerConnection) => {
      const older = connections.get(id)
      connections.set(id, connection)
      await createRunnerConnClaim(id, connection.connectionId)
      if (older && older !== connection) older.socket.close(4409, 'replaced by a newer connection')
    },

    disconnect: async (id: string, connection: RunnerConnection) => {
      if (connections.get(id) !== connection) return false

      connections.delete(id)
      await releaseRunnerConnClaim(id, connection.connectionId)
      return true
    },

    verify: async (token: string) => {
      const [row] = await db
        .select({ id: runners.id, name: runners.name })
        .from(runners)
        .where(eq(runners.tokenHash, hash(token)))
      return row ?? null
    },

    recordHello: async (
      id: string,
      { hostname, slots, bases }: { hostname?: string; slots: number; bases: RunnerBase[] }
    ) => {
      await db
        .update(runners)
        .set({ hostname, slots, bases, lastSeenAt: sql`now()` })
        .where(eq(runners.id, id))
    },

    sweepConnections: async () => {
      const ids = await activeRunnersInHost()
      for (const [runnerId, connection] of connections) {
        if (!ids.has(runnerId)) connection.socket.close(4401, 'runner deleted')
        else if (Date.now() - connection.lastPongAt > PONG_TIMEOUT_MS) connection.socket.terminate()
        else
          await renewRunnerConnClaim(runnerId, connection.connectionId)
            .then(() => connection.socket.ping())
            .catch(() => connection.socket.close(4409, 'replaced by a newer connection'))
      }
    },

    closeAll: () => {
      for (const { socket } of connections.values()) socket.close(1012, 'server restarting')
    },

    create: async (userId: string, group: string, name: string) => {
      const token = PREFIX + randomBytes(32).toString('base64url')
      const [row] = await db
        .insert(runners)
        .values({ userId, group, name, tokenHash: hash(token), tokenStart: token.slice(0, PREFIX.length + 4) })
        .onConflictDoNothing({ target: [runners.group, runners.name] })
        .returning({ id: runners.id })
      if (!row) throw new HttpError(409, 'A runner in this group already has this name')
      log.info({ runnerId: row.id, group, name, userId }, 'runner created')

      return token
    },

    list: async ({ limit, offset }: { limit: number; offset: number }) => {
      const [items, total] = await Promise.all([
        db
          .select({
            id: runners.id,
            group: runners.group,
            name: runners.name,
            tokenStart: runners.tokenStart,
            hostname: runners.hostname,
            slots: runners.slots,
            bases: runners.bases,
            createdBy: users.email,
            lastSeenAt: runners.lastSeenAt,
            createdAt: runners.createdAt,
          })
          .from(runners)
          .innerJoin(users, eq(users.id, runners.userId))
          .orderBy(desc(runners.createdAt), desc(runners.id))
          .limit(limit)
          .offset(offset),
        db.$count(runners),
      ])
      return { items, total }
    },

    live: async (ids: string[]) => {
      const exists = await Promise.all(ids.map(id => redis.exists(presenceKey(id))))
      return new Set(ids.filter((_, i) => exists[i] === 1))
    },

    delete: async (id: string) => {
      await db.delete(runners).where(eq(runners.id, id))
      log.info({ runnerId: id }, 'runner deleted')
    },
  }
}
