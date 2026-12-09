import { AsyncQueue } from '@esfx/async-queue'
import { CancelToken } from '@esfx/canceltoken'
import { and, desc, eq, isNull, sql } from 'drizzle-orm'
import type { Redis } from 'ioredis'

import { uhpHarnesses, uhpResponses, uhpSessions, users } from '../../db/schema.ts'
import type { Db } from '../../db/type.ts'
import { logger } from '../../logger.ts'
import { UhpError } from '../http-error.ts'
import type { createTokenService } from '../tokens/index.ts'
import type { createUHPRunnerRegistry } from '../uhp-runners/index.ts'
import type { createUhpHarnessService } from '../uhp-harnesses/index.ts'
import { isHostedSandbox, sandboxUrlOf } from '../uhp-harnesses/utils/uhp-harnesses.utils.ts'
import {
  badInput,
  eventsKey,
  hash,
  newResponseId,
  newSessionId,
  readInput,
  responseNotFound,
  responseOf,
  sessionBusy,
  toUHPEventType,
} from './utils/uhp-responses.utils.ts'

const UNIQUE_VIOLATION = '23505'

const log = logger('uhp-responses')

// the fields a task acts on; any other it carries is named in metadata.ignored_fields
const ACTED_ON = new Set([
  'input',
  'model',
  'metadata',
  'stream',
  'background',
  'previous_response_id',
  'instructions',
  'max_step',
  'timeout_seconds',
])
const KEEP_ALIVE_MS = 15_000
const TERMINAL_TYPES = new Set(['response.completed', 'response.failed', 'response.incomplete'])

export type TaskBody = {
  input: unknown
  model?: string
  metadata?: { harness_id?: string } & Record<string, unknown>
  previous_response_id?: string
  instructions?: string
  stream?: boolean
  background?: boolean
  store?: boolean
  max_step?: number
  timeout_seconds?: number
  [field: string]: unknown
}

export type UhpEvent = { type: string; sequence_number: number } & Record<string, unknown>

export type TurnEnd = {
  status: 'completed' | 'failed' | 'cancelled' | 'incomplete'
  output: Record<string, unknown>[]
  error?: { type: string; code: string; message: string; detail?: Record<string, unknown> } | null
  incompleteDetails?: { reason: string } | null
  usage?: { input_tokens: number; output_tokens: number; total_tokens: number } | null
  model?: string
}

export const createUhpResponseService = ({
  db,
  redis,
  runners,
  harnesses,
  tokens,
  eventsTtlSeconds,
  defaultTimeoutSeconds,
  defaultMaxStep,
  publicUrl,
}: {
  db: Db
  redis: Redis
  runners: ReturnType<typeof createUHPRunnerRegistry>
  harnesses: ReturnType<typeof createUhpHarnessService>
  tokens: ReturnType<typeof createTokenService>
  eventsTtlSeconds: number
  defaultTimeoutSeconds: number
  defaultMaxStep: number
  publicUrl: string
}) => {
  const subscriber = redis.duplicate()
  const followers = new Map<string, Set<(data: string) => void>>()
  subscriber.on('message', (channel: string, data: string) => {
    for (const follower of followers.get(channel) ?? []) follower(data)
  })

  const addFollower = async (channel: string, follower: (data: string) => void) => {
    const channelFollowers = followers.get(channel) ?? new Set<(data: string) => void>()
    followers.set(channel, channelFollowers.add(follower))
    const remove = () => {
      channelFollowers.delete(follower)
      if (channelFollowers.size || followers.get(channel) !== channelFollowers) return
      followers.delete(channel)
      subscriber.unsubscribe(channel).catch(err => log.warn({ err, channel }, 'unsubscribe failed'))
    }
    try {
      await subscriber.subscribe(channel)
    } catch (err) {
      remove()
      throw err
    }
    return remove
  }

  const appendUHPEvents = async (id: string, events: Record<string, unknown>[]) => {
    const first = await redis.xlen(eventsKey(id))
    const multi = redis.multi()
    events.forEach((event, i) => {
      const data = JSON.stringify({ ...event, sequence_number: first + i })
      multi.xadd(eventsKey(id), '*', 'e', data).publish(eventsKey(id), data)
    })
    await multi.exec()
  }

  const sessionOf = async ({ previous_response_id: previousId, metadata }: TaskBody) => {
    if (!previousId) {
      if (!metadata?.harness_id)
        throw badInput('metadata.harness_id', 'A first task names its harness in metadata.harness_id.')
      return { harness: await harnesses.get(metadata.harness_id), session: null }
    }

    const [session] = await db
      .select({
        id: uhpSessions.id,
        harnessId: uhpSessions.harnessId,
        runnerId: uhpSessions.runnerId,
        nativeRef: uhpSessions.nativeRef,
      })
      .from(uhpResponses)
      .innerJoin(uhpSessions, eq(uhpSessions.id, uhpResponses.sessionId))
      .where(and(eq(uhpResponses.id, previousId), isNull(uhpResponses.deletedAt)))
    if (!session) throw responseNotFound(previousId, 'previous_response_id')
    if (metadata?.harness_id && metadata.harness_id !== session.harnessId)
      throw new UhpError(
        409,
        'harness_mismatch',
        `The session of '${previousId}' runs on harness '${session.harnessId}'.`,
        'metadata.harness_id'
      )
    return { harness: await harnesses.get(session.harnessId), session }
  }

  const getOrThrow = async (id: string) => {
    const [row] = await db
      .select()
      .from(uhpResponses)
      .where(and(eq(uhpResponses.id, id), isNull(uhpResponses.deletedAt)))
    if (!row) throw responseNotFound(id)
    return row
  }

  const cancel = async (id: string) => {
    const row = await getOrThrow(id)
    if (row.status !== 'in_progress' || !row.runnerId) return responseOf(row)

    await runners.dispatchFrame(row.runnerId, { type: 'turn.cancel', turn_id: id })
    log.info({ responseId: id, runnerId: row.runnerId }, 'turn cancel sent')
    return responseOf(row)
  }

  return {
    appendUHPEvents,

    finishUHPResponse: async (id: string, end: TurnEnd) => {
      // the terminal event is numbered on from the events stored
      const lastSequence = await redis.xlen(eventsKey(id))
      const [row] = await db
        .update(uhpResponses)
        .set({
          status: end.status,
          output: end.output,
          error: end.error ?? null,
          incompleteDetails: end.incompleteDetails ?? null,
          usage: end.usage ?? null,
          ...(end.model ? { model: end.model } : {}),
          lastSequence,
          completedAt: sql`now()`,
        })
        .where(and(eq(uhpResponses.id, id), eq(uhpResponses.status, 'in_progress')))
        .returning()
      if (!row) return

      if (row.runnerId) await runners.releaseSlot(row.runnerId)
      await appendUHPEvents(id, [{ type: toUHPEventType(end), response: responseOf(row) }])
      await redis.expire(eventsKey(id), eventsTtlSeconds)
      log.info({ responseId: id, status: row.status, runnerId: row.runnerId }, 'task ended')
    },

    // the task's events after the sequence_number after, up to the terminal one; null while none comes for 15 s
    async *follow(id: string, after = -1) {
      const key = eventsKey(id)
      const queue = new AsyncQueue<UhpEvent>()
      const remove = await addFollower(key, data => queue.put(JSON.parse(data)))
      try {
        const stored = (await redis.xrange(key, '-', '+')).map(([, fields]) => JSON.parse(fields[1]!) as UhpEvent)
        // a task whose events expired after it ended: its terminal event alone
        if (!stored.length) {
          const row = await getOrThrow(id)
          if (row.status !== 'in_progress') {
            if (row.lastSequence !== null && row.lastSequence > after)
              yield {
                type: toUHPEventType({ status: row.status }),
                sequence_number: row.lastSequence,
                response: responseOf(row),
              }
            return
          }
        }
        for (let next = after + 1; ; ) {
          const event = stored.shift() ?? (await queue.get(CancelToken.timeout(KEEP_ALIVE_MS)).catch(() => null))
          if (!event) {
            yield null
            continue
          }
          // a terminal event the follower already has ends the stream
          if (event.sequence_number < next) {
            if (TERMINAL_TYPES.has(event.type)) return
            continue
          }
          next = event.sequence_number + 1
          yield event
          if (TERMINAL_TYPES.has(event.type)) return
        }
      } finally {
        remove()
      }
    },

    // CRUD
    create: async (userId: string, body: TaskBody, idempotencyKey?: string) => {
      const keyHash = hash(idempotencyKey)
      const [first] = keyHash
        ? await db
            .select({ id: uhpResponses.id, deletedAt: uhpResponses.deletedAt })
            .from(uhpResponses)
            .where(and(eq(uhpResponses.userId, userId), eq(uhpResponses.idempotencyKey, keyHash)))
        : []
      if (first?.deletedAt) throw responseNotFound(first.id)
      if (first) return first.id

      const { items, prompt, instructions } = readInput(body.input)
      const { harness, session } = await sessionOf(body)

      // verify the model
      const model = body.model ?? harness.defaultModel ?? null
      if (model && !(await harnesses.models(harness.id)).models.some(each => each.id === model && each.available))
        throw new UhpError(
          422,
          'model_unavailable',
          `No live runner in group '${harness.runnerGroup}' offers '${model}' for ${harness.base}.`,
          'model'
        )

      // check concurrent running task of the same session
      if (
        session &&
        (await db.$count(
          uhpResponses,
          and(eq(uhpResponses.sessionId, session.id), eq(uhpResponses.status, 'in_progress'))
        ))
      )
        throw sessionBusy()

      // take a session: new runner if not continuing, or the same runner if continuing; null if none has a slot
      const runner =
        session && !session.runnerId
          ? null
          : await runners.takeSlot({
              group: harness.runnerGroup,
              base: harness.base,
              model,
              runnerId: session?.runnerId,
            })
      if (!runner)
        throw new UhpError(
          503,
          'harness_unavailable',
          `No runner in group '${harness.runnerGroup}' can take the task now.`
        )

      // insert to db
      const id = newResponseId()
      const sessionId = session?.id ?? newSessionId()
      const runModel = model ?? runner.defaultModel
      const maxStep = body.max_step ?? harness.maxStep ?? defaultMaxStep
      const timeoutSeconds = body.timeout_seconds ?? harness.timeoutSeconds ?? defaultTimeoutSeconds
      const ignored = Object.keys(body).filter(
        field => !ACTED_ON.has(field) && !(field === 'store' && body.store === true)
      )
      let row: typeof uhpResponses.$inferSelect
      try {
        row = await db.transaction(async tx => {
          await tx
            .insert(uhpSessions)
            .values({ id: sessionId, userId, harnessId: harness.id, runnerId: runner.id })
            .onConflictDoUpdate({ target: uhpSessions.id, set: { updatedAt: sql`now()` } })

          const [saved] = await tx
            .insert(uhpResponses)
            .values({
              id,
              userId,
              sessionId,
              previousResponseId: body.previous_response_id ?? null,
              status: 'in_progress',
              model: runModel ?? '',
              input: items,
              instructions: body.instructions ?? null,
              metadata: {
                ...body.metadata,
                harness_id: harness.id,
                session_id: sessionId,
                runner: runner.name,
                ...(ignored.length ? { ignored_fields: ignored } : {}),
              },
              runnerId: runner.id,
              maxStep,
              timeoutSeconds,
              idempotencyKey: keyHash,
            })
            .onConflictDoUpdate({
              target: [uhpResponses.userId, uhpResponses.idempotencyKey],
              set: { idempotencyKey: keyHash },
            })
            .returning()
          return saved!
        })
      } catch (err) {
        await runners.releaseSlot(runner.id)
        throw (err as { cause?: { code?: string } }).cause?.code === UNIQUE_VIOLATION ? sessionBusy() : err
      }
      if (row.id !== id) {
        // a raced request with the same idempotency key. Conflicted call is discarded.
        await runners.releaseSlot(runner.id)
        return row.id
      }

      // add new events
      const response = responseOf(row)
      await appendUHPEvents(id, [
        { type: 'response.created', response },
        { type: 'response.in_progress', response },
      ])

      const mcpServers = await Promise.all(
        harness.mcpServers
          .filter(server => server.enabled !== false)
          .map(async server => {
            const bearer = isHostedSandbox(publicUrl, server)
              ? await tokens.issueTemporaryToken({
                  subject: id,
                  workspaceId: server.url.slice(sandboxUrlOf(publicUrl, '').length),
                  expiresInSeconds: timeoutSeconds,
                })
              : server.auth
            return {
              name: server.name,
              url: server.url,
              transport: server.transport ?? 'http',
              headers: { ...server.headers, ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}) },
            }
          })
      )

      // dispatch the turn.start frame to the runner
      await runners.dispatchFrame(runner.id, {
        type: 'turn.start',
        turn_id: id,
        session_id: sessionId,
        base: harness.base,
        model: runModel,
        native_ref: session?.nativeRef ?? null,
        instructions: [harness.systemPrompt, body.instructions, instructions].filter(Boolean).join('\n\n'),
        input: prompt,
        mcp_servers: mcpServers,
        disabled_tools: harness.disabledTools,
        max_step: maxStep,
        timeout_seconds: timeoutSeconds,
      })
      log.info({ responseId: id, sessionId, harnessId: harness.id, runnerId: runner.id, userId }, 'task accepted')

      return id
    },

    getUHPEvents: async (id: string) => {
      const entries = await redis.xrange(eventsKey(id), '-', '+')
      return entries.map(([, fields]) => JSON.parse(fields[1]!))
    },

    recordNativeRef: async (responseId: string, nativeRef: string) => {
      await db
        .update(uhpSessions)
        .set({ nativeRef })
        .from(uhpResponses)
        .where(and(eq(uhpResponses.id, responseId), eq(uhpResponses.sessionId, uhpSessions.id)))
    },

    // every user's responses, newest first, one page at a time
    list: async ({ limit, offset }: { limit: number; offset: number }) => {
      const [items, total] = await Promise.all([
        db
          .select({
            id: uhpResponses.id,
            harness: uhpHarnesses.name,
            status: uhpResponses.status,
            model: uhpResponses.model,
            sessionId: uhpResponses.sessionId,
            previousResponseId: uhpResponses.previousResponseId,
            createdBy: users.email,
            createdAt: uhpResponses.createdAt,
          })
          .from(uhpResponses)
          .innerJoin(uhpSessions, eq(uhpSessions.id, uhpResponses.sessionId))
          .innerJoin(uhpHarnesses, eq(uhpHarnesses.id, uhpSessions.harnessId))
          .innerJoin(users, eq(users.id, uhpResponses.userId))
          .where(isNull(uhpResponses.deletedAt))
          .orderBy(desc(uhpResponses.createdAt), desc(uhpResponses.id))
          .limit(limit)
          .offset(offset),
        db.$count(uhpResponses, isNull(uhpResponses.deletedAt)),
      ])
      return { items, total }
    },

    cancel,

    cancelSession: async (id: string) => {
      const [session] = await db.select({ id: uhpSessions.id }).from(uhpSessions).where(eq(uhpSessions.id, id))
      if (!session) throw new UhpError(404, 'session_not_found', `No session with id '${id}'.`)

      const [running] = await db
        .select({ id: uhpResponses.id })
        .from(uhpResponses)
        .where(
          and(eq(uhpResponses.sessionId, id), eq(uhpResponses.status, 'in_progress'), isNull(uhpResponses.deletedAt))
        )
      if (!running) return { id, status: 'idle' }

      await cancel(running.id)
      return { id, status: 'cancelled' }
    },

    get: async (id: string) => responseOf(await getOrThrow(id)),

    delete: async (id: string) => {
      const [row] = await db
        .update(uhpResponses)
        .set({ deletedAt: sql`now()` })
        .where(and(eq(uhpResponses.id, id), isNull(uhpResponses.deletedAt)))
        .returning({ id: uhpResponses.id })
      if (!row) throw responseNotFound(id)
      log.info({ responseId: id }, 'response deleted')
    },

    inputItems: async (id: string) => ({ object: 'list', data: (await getOrThrow(id)).input }),

    close: () => subscriber.disconnect(),
  }
}
