import type { TurnEnd } from '../../uhp-responses/index.ts'
import type { TurnFrame } from '../../uhp-responses/utils/frames.recorder.ts'

export const frameSeqKey = (responseId: string) => `uhp:frame-seq:${responseId}`

export const RUNNER_LOST = {
  type: 'server_error',
  code: 'ch_runner_lost',
  message: 'The runner went away and did not come back.',
  detail: { reason: 'interrupted', workspace: 'kept', effects_may_repeat: true },
}

export const toFinishStatus = (
  frame: Extract<TurnFrame, { type: 'turn.ended' }>
): Pick<TurnEnd, 'status' | 'incompleteDetails'> => {
  if (frame.outcome !== 'stopped') return { status: frame.outcome }
  if (frame.reason === 'max_steps' || frame.reason === 'timeout')
    return { status: 'incomplete', incompleteDetails: { reason: frame.reason } }
  return { status: 'cancelled' }
}
