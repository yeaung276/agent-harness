import { Type } from 'typebox'

// a Date in code, an ISO string on the wire
const Timestamp = Type.Unsafe<Date>(Type.String({ format: 'date-time' }))

const nullable = <T>(type: string, format?: string) =>
  Type.Unsafe<T | null>({ type: [type, 'null'], ...(format ? { format } : {}) })

export const Runner = Type.Object({
  id: Type.String({ format: 'uuid' }),
  group: Type.String(),
  name: Type.String(),
  online: Type.Boolean(),
  hostname: nullable<string>('string'),
  slots: nullable<number>('integer'),
  bases: Type.Array(
    Type.Object({
      base: Type.String(),
      version: nullable<string>('string'),
      ready: Type.Boolean(),
      reason: Type.Optional(Type.String()),
      models: Type.Array(Type.Object({ id: Type.String(), default: Type.Boolean() })),
    })
  ),
  createdBy: Type.Object({ id: Type.String({ format: 'uuid' }), email: Type.String() }),
  lastSeenAt: nullable<Date>('string', 'date-time'),
  createdAt: Timestamp,
})

export const CreatedRunner = Type.Object({ id: Type.String({ format: 'uuid' }), token: Type.String() })

export const CreateRunnerBody = Type.Object({
  group: Type.String({ minLength: 1, maxLength: 255, pattern: '\\S' }),
  name: Type.String({ minLength: 1, maxLength: 100, pattern: '\\S' }),
})

export const RunnerParams = Type.Object({ id: Type.String({ format: 'uuid' }) })
