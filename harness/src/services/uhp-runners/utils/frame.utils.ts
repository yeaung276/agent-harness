import type { Static } from 'typebox'
import { Value } from 'typebox/value'
import type { RawData } from 'ws'

import { RunnerFrame } from '../../../routes/runners/schema.ts'


export const Frame = (data: RawData, send: (frame: unknown) => void) => {
  let frame: unknown = null
  try {
    frame = JSON.parse(data.toString())
  } catch {}
  if (!Value.Check(RunnerFrame, frame)) return null
  return {
    ...frame,
    reply: send,
    ack: () => {
      if ('seq' in frame) send({ type: 'ack', turn_id: frame.turn_id, seq: frame.seq })
    },
  }
}

export type Frame<T extends Static<typeof RunnerFrame>['type']> = Extract<
  NonNullable<ReturnType<typeof Frame>>,
  { type: T }
>
