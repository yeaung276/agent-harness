// the runner protocol's turn frames, as the server sends them and as the runner reports a turn
export type TurnStart = {
  type: 'turn.start'
  turn_id: string
  session_id: string
  base: string
  model: string | null
  native_ref: string | null
  instructions: string
  input: string
  mcp_servers: { name: string; url: string; transport: 'http' | 'sse'; headers: Record<string, string> }[]
  disabled_tools: string[]
  max_step: number
  timeout_seconds: number
}

export type TurnCancel = {
  type: 'turn.cancel'
  turn_id: string
}

// the server stored the turn's frames up to seq
export type Ack = { type: 'ack'; turn_id: string; seq: number }

// why a turn was stopped: a client's cancel, or a spent step or time budget
export type StopReason = 'cancelled' | 'max_steps' | 'timeout'

export type RunnerItem =
  | { type: 'message'; content: { type: 'output_text'; text: string }[] }
  | { type: 'reasoning'; summary: { type: 'summary_text'; text: string }[] }
  | { type: 'function_call'; call_id: string; name: string; arguments: string }
  | { type: 'function_call_output'; call_id: string; output: string }

export type RunnerEvent =
  | { kind: 'session'; native_ref: string; model: string }
  | { kind: 'item.added' | 'item.done'; index: number; item: RunnerItem }
  | { kind: 'text.delta' | 'reasoning.delta' | 'arguments.delta'; index: number; delta: string }

export type TurnEnd = {
  outcome: 'completed' | 'failed' | 'stopped'
  reason?: StopReason
  error?: { code: 'harness_error' | 'provider_error'; message: string }
  usage?: { input_tokens: number; output_tokens: number; total_tokens: number }
  model?: string
}
