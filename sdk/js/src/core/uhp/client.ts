import { type CallOptions, type ClientOptions, HttpClient } from '../https'
import { UhpError } from './error'
import { Harnesses } from './harnesses/client'
import { Responses } from './responses/client'
import type { Runner } from './types'

export class UhpClient {
  readonly harnesses: Harnesses
  readonly responses: Responses
  readonly #http: HttpClient

  constructor(options: ClientOptions) {
    this.#http = options.http ?? new HttpClient(options)
    this.harnesses = new Harnesses(this.#http)
    this.responses = new Responses(this.#http)
  }

  async register(group: string, name: string, { signal }: CallOptions = {}): Promise<{ id: string; token: string }> {
    const response = await this.#http.request('POST', '/uhp-runners', {
      body: { group, name },
      error: UhpError,
      signal,
    })

    return response.json() as Promise<{ id: string; token: string }>
  }

  async unregister(id: string, { signal }: CallOptions = {}): Promise<void> {
    await this.#http.request('DELETE', runnerPath(id), { error: UhpError, signal })
  }

  async describe(id: string, { signal }: CallOptions = {}): Promise<Runner> {
    const response = await this.#http.request('GET', runnerPath(id), { error: UhpError, signal })

    return response.json() as Promise<Runner>
  }
}

const runnerPath = (id: string) => `/uhp-runners/${encodeURIComponent(id)}`
