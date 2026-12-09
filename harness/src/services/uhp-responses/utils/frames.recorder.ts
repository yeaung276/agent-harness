import { type Static, Type } from 'typebox'

// a UHP output item, as far as it is known
const Item = Type.Union([
  Type.Object({
    type: Type.Literal('message'),
    content: Type.Array(Type.Object({ type: Type.Literal('output_text'), text: Type.String() })),
  }),
  Type.Object({
    type: Type.Literal('reasoning'),
    summary: Type.Array(Type.Object({ type: Type.Literal('summary_text'), text: Type.String() })),
  }),
  Type.Object({
    type: Type.Literal('function_call'),
    call_id: Type.String(),
    name: Type.String(),
    arguments: Type.String(),
  }),
  Type.Object({ type: Type.Literal('function_call_output'), call_id: Type.String(), output: Type.String() }),
])

const RunnerEvent = Type.Union([
  Type.Object({ kind: Type.Literal('session'), native_ref: Type.String({ minLength: 1 }), model: Type.String() }),
  Type.Object({
    kind: Type.Union([Type.Literal('item.added'), Type.Literal('item.done')]),
    index: Type.Integer({ minimum: 0 }),
    item: Item,
  }),
  Type.Object({
    kind: Type.Union([Type.Literal('text.delta'), Type.Literal('reasoning.delta'), Type.Literal('arguments.delta')]),
    index: Type.Integer({ minimum: 0 }),
    delta: Type.String(),
  }),
])

const TurnAccepted = Type.Object({
  type: Type.Literal('turn.accepted'),
  turn_id: Type.String({ minLength: 1 }),
  seq: Type.Integer({ minimum: 0 }),
})

const TurnEvent = Type.Object({
  type: Type.Literal('turn.event'),
  turn_id: Type.String({ minLength: 1 }),
  seq: Type.Integer({ minimum: 0 }),
  event: RunnerEvent,
})

const TurnEnded = Type.Object({
  type: Type.Literal('turn.ended'),
  turn_id: Type.String({ minLength: 1 }),
  seq: Type.Integer({ minimum: 0 }),
  outcome: Type.Union([Type.Literal('completed'), Type.Literal('failed'), Type.Literal('stopped')]),
  reason: Type.Optional(Type.Union([Type.Literal('cancelled'), Type.Literal('max_steps'), Type.Literal('timeout')])),
  error: Type.Optional(
    Type.Object({
      code: Type.Union([Type.Literal('harness_error'), Type.Literal('provider_error')]),
      message: Type.String(),
    })
  ),
  usage: Type.Optional(
    Type.Object({
      input_tokens: Type.Integer({ minimum: 0 }),
      output_tokens: Type.Integer({ minimum: 0 }),
      total_tokens: Type.Integer({ minimum: 0 }),
    })
  ),
  model: Type.Optional(Type.String()),
})

// the frames a runner sends about one of its turns
export const TurnFrame = Type.Union([TurnAccepted, TurnEvent, TurnEnded])

export type TurnFrame = Static<typeof TurnFrame>
export type RunnerEvent = Static<typeof RunnerEvent>
export type RunnerItem = Static<typeof Item>
