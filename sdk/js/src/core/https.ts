import { HarnessError, type HarnessErrorCode } from './error'

const API_PREFIX = '/api/v1'

const CODES: Record<number, HarnessErrorCode> = {
  400: 'INVALID_REQUEST',
  401: 'AUTHENTICATION_FAILED',
  404: 'NOT_FOUND',
  409: 'CONFLICT',
  413: 'TOO_LARGE',
  422: 'INVALID_REQUEST',
  429: 'RATE_LIMITED',
  502: 'UPSTREAM_FAILED',
  503: 'UNAVAILABLE',
  504: 'TIMEOUT',
}

export interface HttpOptions {
  baseUrl: string
  token: string
  fetch?: typeof fetch
}

// Given `http`, a client uses it and ignores the url and token.
export type ClientOptions = (HttpOptions & { http?: undefined }) | (Partial<HttpOptions> & { http: HttpClient })

export type ErrorClass = new (
  message: string,
  code: HarnessErrorCode,
  status?: number | null,
  options?: ErrorOptions
) => HarnessError

export interface CallOptions {
  signal?: AbortSignal
}

export interface RequestOptions {
  body?: unknown
  error?: ErrorClass
  headers?: Record<string, string>
  signal?: AbortSignal
}

export interface ServerEvent {
  id: string | null
  event: string | null
  data: string
}

export class HttpClient {
  readonly baseUrl: string
  readonly #token: string
  readonly #fetch: typeof fetch

  constructor({ baseUrl, token, fetch }: HttpOptions) {
    if (!baseUrl || !token) throw new HarnessError('Pass baseUrl and token, or http', 'AUTHENTICATION_FAILED')

    this.baseUrl = baseUrl.replace(/\/+$/, '')
    this.#token = token
    this.#fetch = fetch ?? globalThis.fetch.bind(globalThis)
  }

  async request(
    method: string,
    path: string,
    { body, error = HarnessError, headers: extra, signal }: RequestOptions = {}
  ): Promise<Response> {
    const headers: Record<string, string> = { ...extra, authorization: `Bearer ${this.#token}` }
    const isJson = body !== undefined && !(body instanceof FormData)
    if (isJson) headers['content-type'] = 'application/json'

    let response: Response
    try {
      response = await this.#fetch(`${this.baseUrl}${API_PREFIX}${path}`, {
        method,
        headers,
        body: isJson ? JSON.stringify(body) : (body as FormData | undefined),
        signal,
      })
    } catch (err) {
      const cause = err instanceof Error ? err : new Error(String(err))
      throw new error(`Can't reach ${this.baseUrl}: ${cause.message}`, 'NETWORK_ERROR', null, { cause })
    }
    if (response.ok) return response

    const answer = (await response.json().catch(() => null)) as {
      message?: string
      error?: string | { message?: string }
    } | null
    const message =
      answer?.message ??
      (typeof answer?.error === 'string' ? answer.error : answer?.error?.message) ??
      response.statusText
    throw new error(message, CODES[response.status] ?? 'UNKNOWN', response.status)
  }

  async *sse(
    method: string,
    path: string,
    { lastEventId, ...options }: RequestOptions & { lastEventId?: string | number } = {}
  ): AsyncGenerator<ServerEvent> {
    const error = options.error ?? HarnessError
    const headers: Record<string, string> = { ...options.headers, accept: 'text/event-stream' }
    if (lastEventId !== undefined) headers['last-event-id'] = String(lastEventId)

    const response = await this.request(method, path, { ...options, headers })
    if (!response.body) return

    const reader = response.body.pipeThrough(new TextDecoderStream()).getReader()
    let buffer = ''
    let id: string | null = null
    let event: string | null = null
    let data: string[] = []
    try {
      for (;;) {
        let chunk: Awaited<ReturnType<typeof reader.read>>
        try {
          chunk = await reader.read()
        } catch (err) {
          if (options.signal?.aborted) throw err
          const cause = err instanceof Error ? err : new Error(String(err))
          throw new error(`The stream from ${this.baseUrl} broke: ${cause.message}`, 'NETWORK_ERROR', null, { cause })
        }
        if (chunk.done) return

        buffer += chunk.value
        const lines = buffer.split('\n')
        buffer = lines.pop() ?? ''
        for (const raw of lines) {
          const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw
          if (line === '') {
            if (data.length) yield { id, event, data: data.join('\n') }
            event = null
            data = []
            continue
          }
          if (line.startsWith(':')) continue

          const colon = line.indexOf(':')
          const field = colon === -1 ? line : line.slice(0, colon)
          const value = colon === -1 ? '' : line.slice(colon + 1).replace(/^ /, '')
          if (field === 'data') data.push(value)
          else if (field === 'id') id = value
          else if (field === 'event') event = value
        }
      }
    } finally {
      await reader.cancel().catch(() => {})
    }
  }
}
