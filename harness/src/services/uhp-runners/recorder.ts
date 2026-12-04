import { logger } from '../../logger.ts'
import type { createUhpResponseService } from '../uhp-responses/index.ts'
import type { TurnFrame } from '../uhp-responses/utils/frames.recorder.ts'
import { createTurnState } from '../uhp-responses/utils/turn.utils.ts'
import { toFinishStatus } from './utils/recorder.utils.ts'

const log = logger('turn-recorder')

type Turn = {
  id: string
  state: ReturnType<typeof createTurnState>
  queue: Promise<void>
}

// record turns whose runner socket is on this pod, from turn.accepted to turn.ended
export const createUhpTurnRecorder = ({ responses }: { responses: ReturnType<typeof createUhpResponseService> }) => {
  const turns = new Map<string, Turn>()

  const handle = async (turn: Turn, frame: TurnFrame) => {
    if (frame.type === 'turn.event') {
      if (frame.event.kind === 'session') await responses.recordNativeRef(turn.id, frame.event.native_ref)
      const events = turn.state.apply(frame.event)
      if (events.length) await responses.appendUHPEvents(turn.id, events)
      return
    }

    if (frame.type !== 'turn.ended') return
    await responses.finishUHPResponse(turn.id, {
      ...toFinishStatus(frame),
      output: turn.state.output(),
      usage: frame.usage ?? null,
      model: frame.model,
      error: frame.error && { type: 'harness_error', code: frame.error.code, message: frame.error.message },
    })
  }

  return {
    receive: (frame: TurnFrame) => {
      if (frame.type === 'turn.accepted') {
        if (!turns.has(frame.turn_id))
          turns.set(frame.turn_id, { id: frame.turn_id, state: createTurnState(), queue: Promise.resolve() })
        return
      }

      const turn = turns.get(frame.turn_id)
      if (!turn) {
        log.warn({ turnId: frame.turn_id, type: frame.type }, 'frame for a turn not followed on this pod')
        return
      }

      if (frame.type === 'turn.ended') turns.delete(turn.id)

      // frames queued before the turn ended are still handled
      turn.queue = turn.queue
        .then(() => handle(turn, frame))
        .catch(err => log.error({ err, turnId: turn.id }, 'turn frame failed'))
    },
  }
}
