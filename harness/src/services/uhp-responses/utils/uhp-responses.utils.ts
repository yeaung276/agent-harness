import { createHash, randomBytes } from 'node:crypto'

import type { uhpResponses } from '../../../db/schema.ts'
import { UhpError } from '../../http-error.ts'
import type { TurnEnd } from '../index.ts'

const RESPONSE_PREFIX = 'resp_'
const SESSION_PREFIX = 'hsess_'
const ROLES = new Set(['user', 'assistant', 'system', 'developer'])
const TEXT_PARTS = new Set(['input_text', 'output_text'])

export const newResponseId = () => RESPONSE_PREFIX + randomBytes(16).toString('hex')
export const newSessionId = () => SESSION_PREFIX + randomBytes(16).toString('hex')

export const hash = (value?: string) => (value ? createHash('sha256').update(value).digest('hex') : null)

// a task's UHP events: a stream that keeps them, and a pub/sub channel of the same name that passes them on live
export const eventsKey = (responseId: string) => `uhp:events:${responseId}`

export const badInput = (param: string, message: string) => new UhpError(400, 'invalid_input', message, param)
export const responseNotFound = (id: string, param: string | null = null) =>
  new UhpError(404, 'response_not_found', `No response with id '${id}'.`, param)
export const sessionBusy = () =>
  new UhpError(409, 'session_busy', 'A task of this session is still running.', 'previous_response_id')

type Part = { type: string; text: string }
type Message = { type: 'message'; role: string; content: Part[] }

// the input as stored, the prompt (the last user message) and the instructions its system and developer messages add
export const readInput = (input: unknown) => {
  if (typeof input !== 'string' && !Array.isArray(input)) throw badInput('input', 'input is a string or messages.')
  const items: Message[] =
    typeof input === 'string'
      ? [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: input }] }]
      : input.map((item, i) => {
          if (
            typeof item !== 'object' ||
            item === null ||
            (item.type ?? 'message') !== 'message' ||
            typeof item.role !== 'string' ||
            !ROLES.has(item.role)
          )
            throw badInput(`input.${i}`, 'Each input item is a message with role user, assistant, system or developer.')
          const textType = item.role === 'assistant' ? 'output_text' : 'input_text'
          if (typeof item.content === 'string')
            return { type: 'message', role: item.role, content: [{ type: textType, text: item.content }] }
          if (!Array.isArray(item.content)) throw badInput(`input.${i}.content`, 'content is a string or parts.')

          const content = item.content.map((part: { type?: unknown; text?: unknown }, j: number) => {
            if (typeof part.type !== 'string' || !TEXT_PARTS.has(part.type) || typeof part.text !== 'string')
              throw badInput(`input.${i}.content.${j}`, 'This server takes text parts only.')
            return { type: part.type, text: part.text }
          })
          return { type: 'message', role: item.role, content }
        })

  const textOf = (message: Message) => message.content.map(part => part.text).join('\n')
  const prompt = items.findLast(item => item.role === 'user')
  if (!prompt || !textOf(prompt).trim()) throw badInput('input', 'The input has no user text.')
  const instructions = items
    .filter(item => item.role === 'system' || item.role === 'developer')
    .map(textOf)
    .join('\n\n')

  return { items, prompt: textOf(prompt), instructions }
}

export const toUHPEventType = (end: Pick<TurnEnd, 'status'>) =>
  end.status === 'cancelled' ? 'response.failed' : `response.${end.status}`

export const responseOf = (row: typeof uhpResponses.$inferSelect) => ({
  id: row.id,
  object: 'response',
  created_at: Math.floor(row.createdAt.getTime() / 1000),
  status: row.status,
  error: row.error ?? null,
  incomplete_details: row.incompleteDetails ?? null,
  previous_response_id: row.previousResponseId,
  model: row.model,
  output: row.output,
  store: true,
  usage: row.usage ?? null,
  metadata: row.metadata,
})
