import { UhpError } from '../error'
import type { TerminalEvent, UhpEvent, UhpResponse } from '../types'

const isTerminal = (event: UhpEvent): event is UhpEvent & TerminalEvent =>
  event.type === 'response.completed' || event.type === 'response.failed' || event.type === 'response.incomplete'

export class Turn implements AsyncIterable<UhpEvent> {
  readonly id: string
  readonly sessionId: string
  readonly #events: () => AsyncIterable<UhpEvent>
  readonly #cancel: () => Promise<void>
  #result: UhpResponse | null

  constructor(response: UhpResponse, events: () => AsyncIterable<UhpEvent>, cancel: () => Promise<void>) {
    this.id = response.id
    this.sessionId = response.metadata.session_id
    this.#events = events
    this.#cancel = cancel
    this.#result = response.status === 'in_progress' ? null : response
  }

  async *[Symbol.asyncIterator](): AsyncGenerator<UhpEvent> {
    for await (const event of this.#events()) {
      if (isTerminal(event)) this.#result = event.response
      yield event
    }
  }

  async result(): Promise<UhpResponse> {
    if (!this.#result) for await (const _ of this);
    if (!this.#result) throw new UhpError(`The stream of ${this.id} ended before the turn did`, 'NETWORK_ERROR')

    return this.#result
  }

  cancel(): Promise<void> {
    return this.#cancel()
  }
}
