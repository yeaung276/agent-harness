import { and, eq, isNull, lt, or } from 'drizzle-orm'
import type { Redis } from 'ioredis'

import { runners as runnersTable, uhpResponses } from '../../db/schema.ts'
import type { Db } from '../../db/type.ts'
import { logger } from '../../logger.ts'
import type { createUhpResponseService } from '../uhp-responses/index.ts'
import { createTurnState } from '../uhp-responses/utils/turn.utils.ts'
import type { createUHPRunnerRegistry } from './index.ts'
import type { Frame } from './utils/frame.utils.ts'
import { frameSeqKey, RUNNER_LOST, toFinishStatus } from './utils/recorder.utils.ts'

const ACCEPT_WITHIN_MS = 10_000

const log = logger('turn-recorder')

type Turn = {
  id: string
  runnerId: string | null
  state: ReturnType<typeof createTurnState>
  queue: Promise<void>
}

// record turns whose runner socket is on this pod, from turn.accepted to turn.ended
export const createUhpTurnRecorder = ({
  db,
  responses,
  redis,
  runners,
  graceMs,
}: {
  db: Db
  responses: ReturnType<typeof createUhpResponseService>
  redis: Redis
  runners: ReturnType<typeof createUHPRunnerRegistry>
  graceMs: number
}) => {
  const turns = new Map<string, Turn>()

  const openTurn = (id: string) => {
    const turn: Turn = { id, runnerId: null, state: createTurnState(), queue: Promise.resolve() }
    turn.queue = db
      .select({ runnerId: uhpResponses.runnerId })
      .from(uhpResponses)
      .where(eq(uhpResponses.id, id))
      // the response's runner; frames of any other runner are dropped
      .then(([row]) => {
        turn.runnerId = row?.runnerId ?? null
      })
      // the events stored so far
      .then(() => responses.getUHPEvents(id))
      // rebuild the output, for a turn another pod started
      .then(events => {
        turn.state = createTurnState(events)
      })
    turns.set(id, turn)
    return turn
  }

  const closeTurn = async (id: string) => {
    turns.delete(id)
    await redis.del(frameSeqKey(id))
  }

  const handle = async (turn: Turn, frame: Frame<'turn.accepted' | 'turn.event' | 'turn.ended'>, runnerId: string) => {
    if (runnerId !== turn.runnerId) return

    if (frame.type === 'turn.accepted') {
      const response = await responses.get(turn.id).catch(() => null)
      if (response?.status !== 'in_progress') {
        frame.reply({ type: 'turn.cancel', turn_id: turn.id })
        return
      }
      // a turn.accepted sent again after a reconnect leaves the stored seq as it is
      await redis.set(frameSeqKey(turn.id), frame.seq, 'NX')
      return
    }

    if (frame.type === 'turn.ended') {
      await responses.finishUHPResponse(turn.id, {
        ...toFinishStatus(frame),
        output: turn.state.output(),
        usage: frame.usage ?? null,
        model: frame.model,
        error: frame.error && { type: 'harness_error', code: frame.error.code, message: frame.error.message },
      })
      await closeTurn(turn.id)
      return
    }

    // no handled means response got cancelled or failed somewhere.
    const handled = await redis.get(frameSeqKey(turn.id))
    if (handled === null) {
      frame.reply({ type: 'turn.cancel', turn_id: turn.id })
      return
    }

    // skip already handled frames
    if (frame.seq <= Number(handled)) return

    // set the runner's native harness thread
    if (frame.event.kind === 'session') await responses.recordNativeRef(turn.id, frame.event.native_ref)

    // handle the normal frame
    const events = turn.state.apply(frame.event)
    if (events.length) await responses.appendUHPEvents(turn.id, events)
    await redis.set(frameSeqKey(turn.id), frame.seq)
  }

  const failRunnerGone = async () => {
    const staleTurns = await db
      .select({ id: uhpResponses.id, runnerId: runnersTable.id })
      .from(uhpResponses)
      .leftJoin(runnersTable, eq(runnersTable.id, uhpResponses.runnerId))
      .where(
        and(
          eq(uhpResponses.status, 'in_progress'),
          or(isNull(uhpResponses.runnerId), lt(runnersTable.lastSeenAt, new Date(Date.now() - graceMs)))
        )
      )
    const live = await runners.live(staleTurns.flatMap(turn => (turn.runnerId ? [turn.runnerId] : [])))
    for (const { id, runnerId } of staleTurns) {
      if (runnerId && live.has(runnerId)) continue
      await responses.finishUHPResponse(id, {
        status: 'failed',
        output: createTurnState(await responses.getUHPEvents(id)).output(),
        error: RUNNER_LOST,
      })
      await closeTurn(id)
    }
  }

  const failNotAccepted = async () => {
    const rows = await db
      .select({ id: uhpResponses.id })
      .from(uhpResponses)
      .where(
        and(eq(uhpResponses.status, 'in_progress'), lt(uhpResponses.createdAt, new Date(Date.now() - ACCEPT_WITHIN_MS)))
      )
    for (const { id } of rows) {
      if (await redis.exists(frameSeqKey(id))) continue
      await responses.finishUHPResponse(id, { status: 'failed', output: [], error: RUNNER_LOST })
      await closeTurn(id)
    }
  }

  return {
    receive: (runnerId: string, frame: Frame<'turn.accepted' | 'turn.event' | 'turn.ended'>) => {
      // frames queued before the turn ended are still handled
      const turn = turns.get(frame.turn_id) ?? openTurn(frame.turn_id)
      turn.queue = turn.queue
        .then(() => handle(turn, frame, runnerId))
        .then(() => frame.ack())
        .catch(err => log.error({ err, turnId: turn.id }, 'turn frame failed'))
    },

    sweep: () => Promise.all([failRunnerGone(), failNotAccepted()]),
  }
}
