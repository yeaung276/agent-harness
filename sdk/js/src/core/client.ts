import { BrowserClient } from './browser/client'
import { type ClientOptions, HttpClient } from './https'
import { SandboxClient } from './sandbox/client'
import { UhpClient } from './uhp/client'

export class HarnessClient {
  readonly browser: BrowserClient
  readonly sandbox: SandboxClient
  readonly uhp: UhpClient

  constructor(options: ClientOptions) {
    const http = options.http ?? new HttpClient(options)
    this.browser = new BrowserClient({ http })
    this.sandbox = new SandboxClient({ http })
    this.uhp = new UhpClient({ http })
  }
}
