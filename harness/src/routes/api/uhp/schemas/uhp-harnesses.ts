import { Type } from 'typebox'

const McpServer = Type.Object({
  name: Type.String(),
  url: Type.Optional(Type.String({ format: 'uri' })),
  transport: Type.Optional(Type.Enum(['http', 'sse'])),
  enabled: Type.Optional(Type.Boolean()),
  headers: Type.Optional(Type.Record(Type.String(), Type.String())),
  auth: Type.Optional(Type.String()),
})

const Skill = Type.Object({
  name: Type.String(),
  enabled: Type.Optional(Type.Boolean()),
  files: Type.Array(
    Type.Object({
      path: Type.String(),
      content: Type.Optional(Type.String()),
      content_b64: Type.Optional(Type.String()),
    })
  ),
})

const Budget = Type.Optional(Type.Union([Type.Integer({ minimum: 1 }), Type.Null()]))

// types only: a field the harness object doesn't have is refused by the service with 422, as UHP asks
export const HarnessBody = Type.Object(
  {
    name: Type.String({ minLength: 1 }),
    base: Type.String(),
    runnerGroup: Type.String({ minLength: 1, maxLength: 255 }),
    defaultModel: Type.Optional(Type.Union([Type.String(), Type.Null()])),
    default_model: Type.Optional(Type.Union([Type.String(), Type.Null()])),
    systemPrompt: Type.Optional(Type.String()),
    mcpServers: Type.Optional(Type.Array(McpServer)),
    skills: Type.Optional(Type.Array(Skill)),
    plugins: Type.Optional(Type.Array(Type.Unknown())),
    disabledTools: Type.Optional(Type.Array(Type.String())),
    maxStep: Budget,
    timeoutSeconds: Budget,
  },
  { additionalProperties: true }
)

export const HarnessParams = Type.Object({ id: Type.String() })
