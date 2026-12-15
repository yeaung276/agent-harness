import { Type } from 'typebox'

export const CreateRunnerBody = Type.Object({
  group: Type.String({ minLength: 1, maxLength: 255, pattern: '\\S' }),
  name: Type.String({ minLength: 1, maxLength: 100, pattern: '\\S' }),
})

export const RunnersQuery = Type.Object({ page: Type.Integer({ minimum: 1, default: 1 }) })

export const RunnerParams = Type.Object({ id: Type.String({ format: 'uuid' }) })
