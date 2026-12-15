export interface McpServer {
  name: string
  url?: string
  transport?: 'http' | 'sse'
  enabled?: boolean
  headers?: Record<string, string>
  auth?: string
}

export interface Skill {
  name: string
  enabled?: boolean
  files: { path: string; content?: string; content_b64?: string }[]
}

export interface HarnessInput {
  name: string
  base: string
  runnerGroup: string
  defaultModel?: string | null
  systemPrompt?: string
  mcpServers?: McpServer[]
  skills?: Skill[]
  disabledTools?: string[]
  maxStep?: number | null
  timeoutSeconds?: number | null
}

export interface Harness {
  id: string
  object: 'harness'
  name: string
  base: string
  baseLabel: string
  runnerGroup: string
  defaultModel?: string
  systemPrompt: string
  mcpServers: McpServer[]
  skills: Skill[]
  plugins: unknown[]
  disabledTools: string[]
  maxStep: number | null
  timeoutSeconds: number | null
  createdAt: number
}

export interface HarnessModels {
  harness_id: string
  default?: string
  fallback?: string
  models: { id: string; available: boolean; default: boolean }[]
}

export type Role = 'user' | 'assistant' | 'system' | 'developer'

export interface TextPart {
  type: 'input_text' | 'output_text'
  text: string
}

export interface InputMessage {
  type?: 'message'
  role: Role
  content: string | TextPart[]
}

export interface InputItem {
  type: 'message'
  role: Role
  content: TextPart[]
}

export interface ResponseRequest {
  input: string | InputMessage[]
  model?: string
  metadata?: { harness_id?: string; [field: string]: unknown }
  previous_response_id?: string
  instructions?: string
  background?: boolean
  max_step?: number
  timeout_seconds?: number
}

export interface OutputText {
  type: 'output_text'
  text: string
  annotations: unknown[]
}

export interface SummaryText {
  type: 'summary_text'
  text: string
}

type ItemStatus = 'in_progress' | 'completed' | 'incomplete'

export type OutputItem =
  | { id: string; type: 'message'; role: 'assistant'; status: ItemStatus; content: OutputText[] }
  | { id: string; type: 'reasoning'; status: ItemStatus; summary: SummaryText[] }
  | { id: string; type: 'function_call'; status: ItemStatus; call_id: string; name: string; arguments: string }
  | { id: string; type: 'function_call_output'; status: ItemStatus; call_id: string; output: string }

export interface UhpResponse {
  id: string
  object: 'response'
  created_at: number
  status: 'in_progress' | 'completed' | 'failed' | 'incomplete' | 'cancelled'
  error: { type: string; code: string; message: string; detail?: Record<string, unknown> } | null
  incomplete_details: { reason: string } | null
  previous_response_id: string | null
  model: string
  output: OutputItem[]
  usage: { input_tokens: number; output_tokens: number; total_tokens: number } | null
  metadata: { harness_id: string; session_id: string; runner: string; [field: string]: unknown }
}

interface ItemRef {
  item_id: string
  output_index: number
}

export type TerminalEvent = {
  type: 'response.completed' | 'response.failed' | 'response.incomplete'
  response: UhpResponse
}

export type UhpEvent = { sequence_number: number } & (
  | { type: 'response.created' | 'response.in_progress'; response: UhpResponse }
  | TerminalEvent
  | { type: 'response.output_item.added' | 'response.output_item.done'; output_index: number; item: OutputItem }
  | ({
      type: 'response.content_part.added' | 'response.content_part.done'
      content_index: number
      part: OutputText
    } & ItemRef)
  | ({ type: 'response.output_text.delta'; content_index: number; delta: string } & ItemRef)
  | ({ type: 'response.output_text.done'; content_index: number; text: string } & ItemRef)
  | ({
      type: 'response.reasoning_summary_part.added' | 'response.reasoning_summary_part.done'
      summary_index: number
      part: SummaryText
    } & ItemRef)
  | ({ type: 'response.reasoning_summary_text.delta'; summary_index: number; delta: string } & ItemRef)
  | ({ type: 'response.function_call_arguments.delta'; delta: string } & ItemRef)
  | ({ type: 'response.function_call_arguments.done'; arguments: string } & ItemRef)
)

export interface SessionCancel {
  id: string
  status: 'idle' | 'cancelled'
}

export interface RunnerBase {
  base: string
  version: string | null
  ready: boolean
  reason?: string
}

export interface Runner {
  id: string
  online: boolean
  hostname: string | null
  slots: number | null
  bases: RunnerBase[]
  lastSeenAt: string | null
}
