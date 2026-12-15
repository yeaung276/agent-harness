import { BrowserClient } from '../browser/client'
import { type CallOptions, type ClientOptions, HttpClient } from '../https'
import { SandboxError } from './error'
import type { ExecResult, FileContent, Network, Uploaded, Workspace } from './types'

type Env = Record<string, string>

export class SandboxClient {
  readonly #http: HttpClient
  #browser?: BrowserClient

  constructor(options: ClientOptions) {
    this.#http = options.http ?? new HttpClient(options)
  }

  browser(): BrowserClient {
    this.#browser ??= new BrowserClient({ http: this.#http })

    return this.#browser
  }

  create(
    name: string,
    { signal, ...body }: { defaultEnv?: Env; network?: Network } & CallOptions = {}
  ): Promise<Workspace> {
    return this.#json('POST', '/workspaces', { name, ...body }, signal)
  }

  get(idOrName: string, { signal }: CallOptions = {}): Promise<Workspace> {
    return this.#json('GET', workspace(idOrName), undefined, signal)
  }

  async update(
    id: string,
    { signal, ...body }: { defaultEnv?: Record<string, string | null>; network?: Network } & CallOptions = {}
  ): Promise<void> {
    await this.#send('PATCH', workspace(id), body, signal)
  }

  async delete(id: string, { signal }: CallOptions = {}): Promise<void> {
    await this.#send('DELETE', workspace(id), undefined, signal)
  }

  async tree(id: string, { signal, path }: { path?: string } & CallOptions = {}): Promise<string[]> {
    const { paths } = await this.#json<{ paths: string[] }>(
      'GET',
      `${workspace(id)}/tree${query({ path })}`,
      undefined,
      signal
    )

    return paths
  }

  readFile(
    id: string,
    path: string,
    { signal, offset, limit }: { offset?: number; limit?: number } & CallOptions = {}
  ): Promise<FileContent> {
    return this.#json('GET', `${file(id, path)}${query({ offset, limit })}`, undefined, signal)
  }

  async readBytes(id: string, path: string, { signal }: CallOptions = {}): Promise<Uint8Array> {
    const response = await this.#send('GET', `${file(id, path)}${query({ raw: true })}`, undefined, signal)

    return new Uint8Array(await response.arrayBuffer())
  }

  async writeFile(id: string, path: string, content: string, { signal }: CallOptions = {}): Promise<void> {
    await this.#send('PUT', file(id, path), { content }, signal)
  }

  async editFile(
    id: string,
    path: string,
    search: string,
    replace: string,
    { signal }: CallOptions = {}
  ): Promise<void> {
    await this.#send('PATCH', file(id, path), { search, replace }, signal)
  }

  async deleteFile(id: string, path: string, { signal }: CallOptions = {}): Promise<void> {
    await this.#send('DELETE', file(id, path), undefined, signal)
  }

  upload(id: string, zip: Blob, { signal, path = '' }: { path?: string } & CallOptions = {}): Promise<Uploaded> {
    const form = new FormData()
    form.append('path', path)
    form.append('file', zip, 'upload.zip')

    return this.#json('PUT', `${workspace(id)}/upload`, form, signal)
  }

  exec(
    id: string,
    command: string,
    { signal, ...rest }: { timeoutMs?: number; env?: Env } & CallOptions = {}
  ): Promise<ExecResult> {
    return this.#json('POST', `${workspace(id)}/sandbox/exec`, { command, ...rest }, signal)
  }

  async launch(
    id: string,
    command: string,
    port: number,
    { signal, env }: { env?: Env } & CallOptions = {}
  ): Promise<string> {
    const { url } = await this.#json<{ url: string }>(
      'POST',
      `${workspace(id)}/sandbox/launch`,
      { command, port, env },
      signal
    )

    return url
  }

  async url(id: string, { signal }: CallOptions = {}): Promise<string> {
    const { url } = await this.#json<{ url: string }>('GET', `${workspace(id)}/sandbox/url`, undefined, signal)

    return url
  }

  async logs(id: string, { signal, tail }: { tail?: number } & CallOptions = {}): Promise<string[]> {
    const { lines } = await this.#json<{ lines: string[] }>(
      'GET',
      `${workspace(id)}/sandbox/logs${query({ tail })}`,
      undefined,
      signal
    )

    return lines
  }

  async stop(id: string, { signal }: CallOptions = {}): Promise<void> {
    await this.#send('POST', `${workspace(id)}/sandbox/stop`, undefined, signal)
  }

  async #json<T>(method: string, route: string, body: unknown, signal?: AbortSignal): Promise<T> {
    const response = await this.#send(method, route, body, signal)

    return response.json() as Promise<T>
  }

  #send(method: string, route: string, body: unknown, signal?: AbortSignal): Promise<Response> {
    return this.#http.request(method, route, { body, error: SandboxError, signal })
  }
}

const workspace = (id: string) => `/workspaces/${encodeURIComponent(id)}`

const file = (id: string, path: string) => `${workspace(id)}/files/${path.split('/').map(encodeURIComponent).join('/')}`

const query = (params: Record<string, string | number | boolean | undefined>) => {
  const search = new URLSearchParams()
  for (const [key, value] of Object.entries(params)) if (value !== undefined) search.set(key, String(value))

  return search.size ? `?${search}` : ''
}
