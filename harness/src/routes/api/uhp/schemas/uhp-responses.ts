import { Type } from 'typebox'

export const ResponseBody = Type.Object(
  {
    input: Type.Unknown(),
    model: Type.Optional(Type.String({ minLength: 1 })),
    metadata: Type.Optional(
      Type.Object({ harness_id: Type.Optional(Type.String({ minLength: 1 })) }, { additionalProperties: true })
    ),
    previous_response_id: Type.Optional(Type.String({ minLength: 1 })),
    instructions: Type.Optional(Type.String()),
    stream: Type.Optional(Type.Boolean()),
    background: Type.Optional(Type.Boolean()),
    store: Type.Optional(Type.Boolean()),
    max_step: Type.Optional(Type.Integer({ minimum: 1 })),
    timeout_seconds: Type.Optional(Type.Integer({ minimum: 1 })),
  },
  { additionalProperties: true }
)

export const ResponseParams = Type.Object({ id: Type.String() })

export const ResponseQuery = Type.Object({
  stream: Type.Optional(Type.Boolean()),
  starting_after: Type.Optional(Type.Integer({ minimum: 0 })),
})

export const ResponseHeaders = Type.Object({ 'last-event-id': Type.Optional(Type.Integer({ minimum: 0 })) })

export const IdempotencyHeaders = Type.Object({
  'idempotency-key': Type.Optional(Type.String({ minLength: 1, maxLength: 255 })),
})

export const SessionParams = Type.Object({ id: Type.String() })
