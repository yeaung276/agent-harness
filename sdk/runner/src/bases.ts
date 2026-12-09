const COMMANDS: Record<string, string> = { 'claude-code': 'claude', codex: 'codex' }
// exits 0 when the CLI is logged in
const LOGIN_CHECKS: Record<string, string[]> = { 'claude-code': ['auth', 'status'], codex: ['login', 'status'] }
const VERSION = /\d+\.\d+\.\d+[\w.-]*/

export const HELP: Record<string, string> = {
  'claude-code': 'install: curl -fsSL https://claude.ai/install.sh | bash, then log in: claude auth login',
  codex: 'install: npm i -g @openai/codex, then log in: codex login',
}

export const BASES = Object.keys(COMMANDS)

export type Base = {
  base: string
  version: string | null
  ready: boolean
  reason?: string
  models: { id: string; default: boolean }[]
}

// runs each base's CLI with --version and its login check; a base whose CLI is missing, fails or is not logged in
// is offered as not ready, with the reason
export const detectBases = (bases: string[], models: Record<string, string[]>) =>
  Promise.all(
    bases.map(async (base): Promise<Base> => {
      const command = COMMANDS[base]!
      const offered = (models[base] ?? []).map((id, index) => ({ id, default: index === 0 }))

      let proc: Bun.Subprocess<'ignore', 'pipe', 'ignore'>
      try {
        proc = Bun.spawn([command, '--version'], { stdin: 'ignore', stdout: 'pipe', stderr: 'ignore' })
      } catch {
        return { base, version: null, ready: false, reason: `${command} not found on PATH`, models: offered }
      }
      const [output, exitCode] = await Promise.all([new Response(proc.stdout).text(), proc.exited])
      const version = output.match(VERSION)?.[0]
      if (exitCode !== 0 || !version)
        return { base, version: null, ready: false, reason: `${command} --version exited ${exitCode}`, models: offered }

      const login = Bun.spawn([command, ...LOGIN_CHECKS[base]!], {
        stdin: 'ignore',
        stdout: 'ignore',
        stderr: 'ignore',
      })
      if ((await login.exited) !== 0)
        return { base, version, ready: false, reason: `${command} not logged in`, models: offered }

      return { base, version, ready: true, models: offered }
    })
  )
