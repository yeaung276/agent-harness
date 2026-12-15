import { randomBytes } from 'node:crypto'

import { and, desc, eq, inArray, sql } from 'drizzle-orm'
import type { Redis } from 'ioredis'

import { runners, uhpResponses, users } from '../../db/schema.ts'
import type { Db } from '../../db/type.ts'
import { logger } from '../../logger.ts'
import { HttpError } from '../http-error.ts'
import type { RunnerChannel } from './channels.ts'
import { DELETE_IF_HOLDS, RELEASE_SLOT, RENEW_UNLESS_TAKEN, TAKE_SLOT } from './utils/redis.utils.ts'
import { hash, presenceKey } from './utils/runners.utils.ts'

const log = logger('runner-registry')

const PREFIX = 'rnr_'
const FRAMES_CHANNEL = 'uhp:frames'
const PRESENCE_TTL_MS = 30_000
const PONG_TIMEOUT_MS = 30_000

export type RunnerBase = (typeof runners.$inferSelect)['bases'][number]

export const createUHPRunnerRegistry = ({ db, redis, pod }: { db: Db; redis: Redis; pod: string }) => {
  const connections = new Map<string, RunnerChannel>()

  const subscriber = redis.duplicate()
  subscriber.on('message', (_channel: string, message: string) => {
    const { runner_id: runnerId, frame } = JSON.parse(message) as { runner_id: string; frame: unknown }
    connections.get(runnerId)?.send(frame)
  })
  subscriber.subscribe(FRAMES_CHANNEL).catch(err => log.error({ err }, 'frames channel subscribe failed'))

  const activeRunnersInHost = async () => {
    if (!connections.size) return new Set<string>()

    const rows = await db
      .select({ id: runners.id })
      .from(runners)
      .where(inArray(runners.id, Array.from(connections.keys())))
    return new Set(rows.map(row => row.id))
  }

  const renewRunnerConnClaim = async (id: string, channel: RunnerChannel) => {
    const renewed = await redis.eval(
      RENEW_UNLESS_TAKEN,
      1,
      presenceKey(id),
      channel.connId(),
      pod,
      PRESENCE_TTL_MS,
      channel.slots()
    )
    if (renewed !== 1) throw new Error(`runner ${id} is claimed by another connection`)
  }

  const createRunnerConnClaim = async (id: string, channel: RunnerChannel) => {
    const running = await db.$count(
      uhpResponses,
      and(eq(uhpResponses.runnerId, id), eq(uhpResponses.status, 'in_progress'))
    )
    const results = await redis
      .multi()
      .hset(presenceKey(id), { pod, connectionId: channel.connId(), slots: channel.slots(), running })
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
    // Registry methods
    connect: async (id: string, channel: RunnerChannel) => {
      const older = connections.get(id)
      connections.set(id, channel)
      await createRunnerConnClaim(id, channel)
      if (older && older !== channel) older.close(4409, 'replaced by a newer connection')
    },

    disconnect: async (id: string, channel: RunnerChannel) => {
      if (connections.get(id) !== channel) return false

      connections.delete(id)
      await releaseRunnerConnClaim(id, channel.connId())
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
      for (const [runnerId, channel] of connections) {
        if (!ids.has(runnerId)) channel.close(4401, 'runner deleted')
        else if (Date.now() - channel.lastPongAt() > PONG_TIMEOUT_MS) channel.terminate()
        else
          await renewRunnerConnClaim(runnerId, channel)
            .then(() => channel.ping())
            .catch(() => channel.close(4409, 'replaced by a newer connection'))
      }
    },

    closeAll: () => {
      subscriber.disconnect()
      for (const channel of connections.values()) channel.close(1012, 'server restarting')
    },

    takeSlot: async ({
      group,
      base,
      model,
      runnerId,
    }: {
      group: string
      base: string
      model: string | null
      runnerId?: string | null
    }) => {
      // takes a turn slot of a live runner of the group whose base is ready and offers the model: the one with the
      // most free slots, then the one given a turn longest ago. Only runnerId, when given. Null when none has a slot.
      const rows = await db
        .select({ id: runners.id, name: runners.name, bases: runners.bases })
        .from(runners)
        .where(and(eq(runners.group, group), runnerId ? eq(runners.id, runnerId) : undefined))
      const claims = await Promise.all(
        rows.map(row => redis.hmget(presenceKey(row.id), 'pod', 'slots', 'running', 'lastTurnAt'))
      )
      const able = rows
        .flatMap((row, i) => {
          const [livePod, slots, running, lastTurnAt] = claims[i]!
          const offered = row.bases.find(entry => entry.base === base && entry.ready)
          if (!livePod || !offered || (model && !offered.models.some(entry => entry.id === model))) return []
          return [
            {
              id: row.id,
              name: row.name,
              defaultModel: offered.models.find(entry => entry.default)?.id ?? null,
              free: Number(slots ?? 0) - Number(running ?? 0),
              lastTurnAt: Number(lastTurnAt ?? 0),
            },
          ]
        })
        .filter(runner => runner.free > 0)
        .sort((a, b) => b.free - a.free || a.lastTurnAt - b.lastTurnAt)

      for (const { id, name, defaultModel } of able)
        if ((await redis.eval(TAKE_SLOT, 1, presenceKey(id), Date.now())) === 1) return { id, name, defaultModel }
      return null
    },

    releaseSlot: async (id: string) => {
      await redis.eval(RELEASE_SLOT, 1, presenceKey(id))
    },

    dispatchFrame: async (id: string, frame: Record<string, unknown>) => {
      await redis.publish(FRAMES_CHANNEL, JSON.stringify({ runner_id: id, frame }))
    },

    // CRUD methods
    create: async (userId: string, group: string, name: string) => {
      const token = PREFIX + randomBytes(32).toString('base64url')
      const [row] = await db
        .insert(runners)
        .values({ userId, group, name, tokenHash: hash(token), tokenStart: token.slice(0, PREFIX.length + 4) })
        .onConflictDoNothing({ target: [runners.group, runners.name] })
        .returning({ id: runners.id })
      if (!row) throw new HttpError(409, 'A runner in this group already has this name')
      log.info({ runnerId: row.id, group, name, userId }, 'runner created')

      return { id: row.id, token }
    },

    get: async (id: string) => {
      const [row] = await db
        .select({
          id: runners.id,
          group: runners.group,
          name: runners.name,
          hostname: runners.hostname,
          slots: runners.slots,
          bases: runners.bases,
          createdBy: { id: users.id, email: users.email },
          lastSeenAt: runners.lastSeenAt,
          createdAt: runners.createdAt,
        })
        .from(runners)
        .innerJoin(users, eq(users.id, runners.userId))
        .where(eq(runners.id, id))
      if (!row) throw new HttpError(404, 'No runner has this id')

      return { ...row, online: (await redis.exists(presenceKey(id))) === 1 }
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

    live: async (ids?: string[]) => {
      const candidates = ids ?? (await db.select({ id: runners.id }).from(runners)).map(row => row.id)
      const exists = await Promise.all(candidates.map(id => redis.exists(presenceKey(id))))
      return new Set(candidates.filter((_, i) => exists[i] === 1))
    },

    delete: async (id: string) => {
      const [row] = await db.delete(runners).where(eq(runners.id, id)).returning({ id: runners.id })
      if (row) log.info({ runnerId: id }, 'runner deleted')
      return !!row
    },
  }
}
