export interface Network {
  allow?: string[]
  deny?: string[]
}

export interface Workspace {
  id: string
  name: string
  status: 'starting' | 'running' | 'stopped'
  defaultEnvKeys: string[]
  network: Network
  createdBy: { id: string; email: string }
  createdAt: string
  updatedAt: string
}

export interface FileContent {
  content: string
  totalLines: number
}

export interface Uploaded {
  path: string
  files: number
}

export interface ExecResult {
  exitCode: number | null
  output: string
  timedOut: boolean
}
