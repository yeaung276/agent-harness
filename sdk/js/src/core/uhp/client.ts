import { type CallOptions, type ClientOptions, HttpClient } from '../https'
import { Harnesses } from './harnesses/client'
import { Responses } from './responses/client'
import type { Runner } from './types'

export class UhpClient {
  readonly harnesses: Harnesses
  readonly responses: Responses

  constructor(options: ClientOptions) {
    const http = options.http ?? new HttpClient(options)
    this.harnesses = new Harnesses(http)
    this.responses = new Responses(http)
  }

  // Mocked: the harness has no runners API yet.
  async register(group: string, name: string, _options: CallOptions = {}): Promise<{ id: string; token: string }> {
    const bytes = crypto.getRandomValues(new Uint8Array(32))

    return { id: crypto.randomUUID(), token: `rnr_${Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('')}` }
  }

  // Mocked, as register is.
  async unregister(id: string, _options: CallOptions = {}): Promise<void> {}

  // Mocked, as register is.
  async describe(id: string, _options: CallOptions = {}): Promise<Runner> {
    return {
      id,
      online: true,
      hostname: `runner-${id.slice(0, 8)}.local`,
      slots: 2,
      bases: [
        { base: 'claude-code', version: '2.1.12', ready: true },
        { base: 'codex', version: '0.46.0', ready: false, reason: 'codex not logged in' },
      ],
      lastSeenAt: new Date().toISOString(),
    }
  }
}
