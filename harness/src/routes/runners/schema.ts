import { Type } from 'typebox'

import { TurnFrame } from '../../services/uhp-responses/utils/frames.recorder.ts'

const Base = Type.Object({
  base: Type.String({ minLength: 1 }),
  version: Type.Union([Type.String(), Type.Null()]),
  ready: Type.Boolean(),
  reason: Type.Optional(Type.String()),
  models: Type.Array(Type.Object({ id: Type.String({ minLength: 1 }), default: Type.Boolean() })),
})

const Hello = Type.Object({
  type: Type.Literal('hello'),
  runner_version: Type.String(),
  hostname: Type.String(),
  os: Type.String(),
  slots: Type.Integer({ minimum: 0 }),
  bases: Type.Array(Base),
})

const Status = Type.Object({
  type: Type.Literal('status'),
  slots: Type.Integer({ minimum: 0 }),
  bases: Type.Array(Base),
})

export const RunnerFrame = Type.Union([Hello, Status, TurnFrame])
