import { type CallOptions, type ClientOptions, HttpClient } from '../https'
import { BrowserError } from './error'
import type { ActedPage, BrowserSession, NavigatedPage, Page, RunResult, Screenshot, WaitFor } from './types'

type Wire<T> = Omit<T, 'createdAt' | 'lastUsedAt'> & { createdAt: string; lastUsedAt: string }

export class BrowserClient {
  readonly #http: HttpClient

  constructor(options: ClientOptions) {
    this.#http = options.http ?? new HttpClient(options)
  }

  async create({
    signal,
    ...body
  }: { workspaceId?: string; record?: boolean } & CallOptions = {}): Promise<BrowserSession> {
    if (body.record && !body.workspaceId) throw new BrowserError('record needs a workspaceId', 'INVALID_REQUEST')

    const session = await this.#post<Wire<BrowserSession>>('/browser', body, signal)

    return { ...session, createdAt: new Date(session.createdAt), lastUsedAt: new Date(session.lastUsedAt) }
  }

  navigate(id: string, url: string, { signal, until }: { until?: WaitFor } & CallOptions = {}): Promise<NavigatedPage> {
    return this.#post(`${path(id)}/navigate`, { url, until }, signal)
  }

  read(id: string, { signal, ...body }: { maxChars?: number; waitFor?: WaitFor } & CallOptions = {}): Promise<Page> {
    return this.#post(`${path(id)}/read`, body, signal)
  }

  click(id: string, ref: number, { signal, waitFor }: { waitFor?: WaitFor } & CallOptions = {}): Promise<ActedPage> {
    return this.#post(`${path(id)}/click`, { ref, waitFor }, signal)
  }

  type(
    id: string,
    ref: number,
    text: string,
    { signal, ...rest }: { submit?: boolean; waitFor?: WaitFor } & CallOptions = {}
  ): Promise<ActedPage> {
    return this.#post(`${path(id)}/type`, { ref, text, ...rest }, signal)
  }

  async screenshot(
    id: string,
    { signal, ...body }: { fullPage?: boolean; waitFor?: WaitFor } & CallOptions = {}
  ): Promise<Screenshot> {
    const shot = await this.#post<{ png: string; path: string | null }>(`${path(id)}/screenshot`, body, signal)

    return { png: Uint8Array.from(atob(shot.png), char => char.charCodeAt(0)), path: shot.path }
  }

  run(id: string, code: string, { signal, timeoutMs }: { timeoutMs?: number } & CallOptions = {}): Promise<RunResult> {
    return this.#post(`${path(id)}/run`, { code, timeoutMs }, signal)
  }

  async close(id: string, { signal }: CallOptions = {}): Promise<void> {
    await this.#http.request('DELETE', path(id), { error: BrowserError, signal })
  }

  async #post<T>(route: string, body: object, signal?: AbortSignal): Promise<T> {
    const response = await this.#http.request('POST', route, { body, error: BrowserError, signal })

    return response.json() as Promise<T>
  }
}

const path = (id: string) => `/browser/${encodeURIComponent(id)}`
