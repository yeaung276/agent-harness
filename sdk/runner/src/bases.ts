const COMMANDS: Record<string, string> = { 'claude-code': 'claude', codex: 'codex' }
const VERSION = /\d+\.\d+\.\d+[\w.-]*/

export const BASES = Object.keys(COMMANDS)

export type Base = {
  base: string
  version: string | null
  ready: boolean
  reason?: string
  models: { id: string; default: boolean }[]
}

// runs each base's CLI with --version; a base whose CLI is missing or fails is offered as not ready, with the reason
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

      return { base, version, ready: true, models: offered }
    })
  )
