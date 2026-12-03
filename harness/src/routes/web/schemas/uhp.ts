import { Type } from 'typebox'

export const HarnessesQuery = Type.Object({ page: Type.Integer({ minimum: 1, default: 1 }) })

export const HarnessParams = Type.Object({ id: Type.String() })

export const ResponsesQuery = Type.Object({ page: Type.Integer({ minimum: 1, default: 1 }) })

export const ResponseParams = Type.Object({ id: Type.String() })

// the harness form's fields, as the browser posts them: text, with the lists and numbers parsed by the route.
// An edit sends no base: a harness's base never changes.
export const HarnessForm = Type.Object({
  name: Type.String(),
  base: Type.Optional(Type.String()),
  runnerGroup: Type.String(),
  defaultModel: Type.Optional(Type.String()),
  systemPrompt: Type.Optional(Type.String()),
  disabledTools: Type.Optional(Type.String()),
  maxStep: Type.Optional(Type.String()),
  timeoutSeconds: Type.Optional(Type.String()),
  mcpServers: Type.Optional(Type.String()),
  skills: Type.Optional(Type.String()),
})
