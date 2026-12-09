import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const COMMANDS: Record<string, string> = { 'claude-code': 'claude', codex: 'codex' }
const LOGIN_CHECKS: Record<string, string[]> = { 'claude-code': ['auth', 'status'], codex: ['login', 'status'] }
const VERSION = /\d+\.\d+\.\d+[\w.-]*/

export const HELP: Record<string, string> = {
  'claude-code': 'install: curl -fsSL https://claude.ai/install.sh | bash, then log in: claude auth login',
  codex: 'install: npm i -g @openai/codex, then log in: codex login',
}

export const BASES = Object.keys(COMMANDS)

const execFileAsync = promisify(execFile)

export type Base = {
  base: string
  version: string | null
  ready: boolean
  reason?: string
  models: { id: string; default: boolean }[]
}

export const detectBases = (bases: string[], models: Record<string, string[]>) =>
  Promise.all(
    bases.map(async (base): Promise<Base> => {
      const command = COMMANDS[base]!
      const offered = (models[base] ?? []).map((id, index) => ({ id, default: index === 0 }))

      let output: string
      try {
        ;({ stdout: output } = await execFileAsync(command, ['--version']))
      } catch (err) {
        const { code } = err as { code?: number | string }
        const reason = code === 'ENOENT' ? `${command} not found on PATH` : `${command} --version exited ${code}`
        return { base, version: null, ready: false, reason, models: offered }
      }
      const version = output.match(VERSION)?.[0]
      if (!version)
        return { base, version: null, ready: false, reason: `${command} --version exited 0`, models: offered }

      const loggedIn = await execFileAsync(command, LOGIN_CHECKS[base]!).then(
        () => true,
        () => false
      )
      if (!loggedIn) return { base, version, ready: false, reason: `${command} not logged in`, models: offered }

      return { base, version, ready: true, models: offered }
    })
  )
