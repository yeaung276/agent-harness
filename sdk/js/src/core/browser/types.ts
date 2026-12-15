export interface WaitFor {
  selector?: string
  text?: string
  timeoutMs?: number
}

export interface BrowserSession {
  id: string
  workspaceId: string | null
  record: boolean
  status: 'alive' | 'closed'
  createdAt: Date
  lastUsedAt: Date
}

export interface PageRef {
  // what click and type take
  ref: number
  tag: string
  role: string | null
  name: string
  value: string
  placeholder: string
  href: string
}

export interface Page {
  title: string
  url: string
  text: string
  refs: PageRef[]
}

// A failure on the page itself (a waitFor that timed out, a workspace that isn't running) comes
// back in `error`; it isn't thrown.
export interface NavigatedPage extends Page {
  status: number | null
  error: string | null
}

export interface ActedPage extends Page {
  error: string | null
}

export interface Screenshot {
  png: Uint8Array
  // where it was saved in the session's workspace; null for a browser without one
  path: string | null
}

// The code's own error comes back in `error`; it isn't thrown.
export interface RunResult {
  result: unknown
  error: string | null
  durationMs: number
}
