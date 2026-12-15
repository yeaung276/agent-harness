import type { CallOptions, HttpClient } from '../../https'
import { UhpError } from '../error'
import type { Harness, HarnessInput, HarnessModels } from '../types'

export class Harnesses {
  readonly #http: HttpClient

  constructor(http: HttpClient) {
    this.#http = http
  }

  create(harness: HarnessInput, { signal }: CallOptions = {}): Promise<Harness> {
    return this.#json('POST', '/harnesses', harness, signal)
  }

  get(id: string, { signal }: CallOptions = {}): Promise<Harness> {
    return this.#json('GET', path(id), undefined, signal)
  }

  update(id: string, harness: HarnessInput, { signal }: CallOptions = {}): Promise<Harness> {
    return this.#json('PUT', path(id), harness, signal)
  }

  async delete(id: string, { signal }: CallOptions = {}): Promise<void> {
    await this.#http.request('DELETE', path(id), { error: UhpError, signal })
  }

  models(id: string, { signal }: CallOptions = {}): Promise<HarnessModels> {
    return this.#json('GET', `${path(id)}/models`, undefined, signal)
  }

  async #json<T>(method: string, route: string, body: unknown, signal?: AbortSignal): Promise<T> {
    const response = await this.#http.request(method, route, { body, error: UhpError, signal })

    return response.json() as Promise<T>
  }
}

const path = (id: string) => `/harnesses/${encodeURIComponent(id)}`
