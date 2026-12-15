import type { CallOptions, HttpClient, RequestOptions } from '../../https'
import { UhpError } from '../error'
import type { InputItem, ResponseRequest, SessionCancel, UhpEvent, UhpResponse } from '../types'
import { Turn } from './turn'

type Options = Omit<RequestOptions, 'error'>

export class Responses {
  readonly #http: HttpClient

  constructor(http: HttpClient) {
    this.#http = http
  }

  // With background, the turn is created without a stream; it's followed once iterated.
  async create(
    request: ResponseRequest,
    { signal, idempotencyKey }: { idempotencyKey?: string } & CallOptions = {}
  ): Promise<Turn> {
    if (!request.previous_response_id && !request.metadata?.harness_id)
      throw new UhpError('A first turn names its harness in metadata.harness_id', 'INVALID_REQUEST')

    const headers = idempotencyKey ? { 'idempotency-key': idempotencyKey } : undefined
    if (request.background) {
      const body = { ...request, stream: false }
      return this.#turn(await this.#json<UhpResponse>('POST', '/responses', { body, headers, signal }), { signal })
    }

    const stream = this.#events('POST', '/responses', { body: { ...request, stream: true }, headers, signal })
    const first = await stream.next()
    if (first.done || first.value.type !== 'response.created')
      throw new UhpError('The stream did not start with response.created', 'UPSTREAM_FAILED')

    const { response } = first.value
    return new Turn(
      response,
      () => replay(first.value, stream),
      () => this.cancel(response.id)
    )
  }

  async follow(id: string, { signal, after }: { after?: number } & CallOptions = {}): Promise<Turn> {
    return this.#turn(await this.get(id, { signal }), { after, signal })
  }

  get(id: string, { signal }: CallOptions = {}): Promise<UhpResponse> {
    return this.#json('GET', path(id), { signal })
  }

  async cancel(id: string, { signal }: CallOptions = {}): Promise<void> {
    await this.#http.request('POST', `${path(id)}/cancel`, { error: UhpError, signal })
  }

  cancelSession(id: string, { signal }: CallOptions = {}): Promise<SessionCancel> {
    return this.#json('POST', `/sessions/${encodeURIComponent(id)}/cancel`, { signal })
  }

  async delete(id: string, { signal }: CallOptions = {}): Promise<void> {
    await this.#http.request('DELETE', path(id), { error: UhpError, signal })
  }

  async inputItems(id: string, { signal }: CallOptions = {}): Promise<InputItem[]> {
    const { data } = await this.#json<{ data: InputItem[] }>('GET', `${path(id)}/input_items`, { signal })

    return data
  }

  #turn(response: UhpResponse, { after, signal }: { after?: number; signal?: AbortSignal }): Turn {
    const route = `${path(response.id)}?stream=true`

    return new Turn(
      response,
      () => this.#events('GET', route, { lastEventId: after, signal }),
      () => this.cancel(response.id)
    )
  }

  async #json<T>(method: string, route: string, options: Options): Promise<T> {
    const response = await this.#http.request(method, route, { ...options, error: UhpError })

    return response.json() as Promise<T>
  }

  async *#events(method: string, route: string, options: Options & { lastEventId?: number }): AsyncGenerator<UhpEvent> {
    for await (const { data } of this.#http.sse(method, route, { ...options, error: UhpError }))
      yield JSON.parse(data) as UhpEvent
  }
}

const path = (id: string) => `/responses/${encodeURIComponent(id)}`

async function* replay<T>(first: T, rest: AsyncGenerator<T>): AsyncGenerator<T> {
  yield first
  yield* rest
}
