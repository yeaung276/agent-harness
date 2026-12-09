#!/usr/bin/env bun
import { homedir } from 'node:os'
import { join } from 'node:path'
import { parseArgs, styleText } from 'node:util'

import { BASES } from './bases.ts'
import { run, type RunnerOptions } from './connection.ts'
import { CONFIG_FILE, install, uninstall } from './service.ts'

const COMMANDS = ['install', 'uninstall']
const USAGE = `Usage: code-harness-runner [install] --server <url> --token <rnr_…> [--slots <n>] [--bases <base>,…] [--models <base>=<model>,…]… [--home <dir>]
       code-harness-runner uninstall [--home <dir>]

  install    checks the CLIs and the token, then runs the runner in the background from each login
  uninstall  stops the background runner and removes it

  --server   CH_SERVER          the Code-Harness server's URL
  --token    CH_RUNNER_TOKEN    the runner's token, from the Runners page
  --slots    CH_RUNNER_SLOTS    turns at once (default 2)
  --bases    CH_RUNNER_BASES    bases offered (default ${BASES.join(',')})
  --models   CH_RUNNER_MODELS   models offered for a base, the first its default; once per base
                                (in the env, space-separated: "claude-code=a,b codex=c")
  --home     CH_RUNNER_HOME     scratch directories, per-turn files and what install saves (default ~/.code-harness-runner)

An option given neither as a flag nor in the env is taken from <home>/${CONFIG_FILE}, which install writes.`

const fail = (message: string): never => {
  console.error(`${message}\n\n${USAGE}`)
  process.exit(2)
}

const failCommand = (err: unknown): never => {
  console.error(styleText('red', err instanceof Error ? err.message : String(err), { stream: process.stderr }))
  process.exit(1)
}

const { values, positionals } = parseArgs({
  options: {
    server: { type: 'string' },
    token: { type: 'string' },
    slots: { type: 'string' },
    bases: { type: 'string' },
    models: { type: 'string', multiple: true },
    home: { type: 'string' },
    help: { type: 'boolean' },
  },
  allowPositionals: true,
})
if (values.help) {
  console.log(USAGE)
  process.exit(0)
}

const [command, ...rest] = positionals
if (rest.length || (command !== undefined && !COMMANDS.includes(command)))
  fail(`Unknown command: ${positionals.join(' ')}`)

const home = values.home ?? process.env.CH_RUNNER_HOME ?? join(homedir(), '.code-harness-runner')

if (command === 'uninstall') {
  await uninstall({ home }).catch(failCommand)
  process.exit(0)
}

const saved: Partial<Omit<RunnerOptions, 'home'>> = await Bun.file(join(home, CONFIG_FILE))
  .json()
  .catch(() => ({}))

const server = values.server ?? process.env.CH_SERVER ?? saved.server ?? fail('--server is required')
const token = values.token ?? process.env.CH_RUNNER_TOKEN ?? saved.token ?? fail('--token is required')

const slots = Number(values.slots ?? process.env.CH_RUNNER_SLOTS ?? saved.slots ?? 2)
if (!Number.isInteger(slots) || slots < 1) fail('--slots must be a whole number above 0')

const bases = (values.bases ?? process.env.CH_RUNNER_BASES ?? saved.bases?.join(',') ?? BASES.join(','))
  .split(',')
  .map(base => base.trim())
  .filter(Boolean)
const unknown = bases.filter(base => !BASES.includes(base))
if (unknown.length) fail(`Unknown base: ${unknown.join(', ')}`)

const modelFlags = values.models ?? process.env.CH_RUNNER_MODELS?.split(/\s+/)
const models = modelFlags
  ? Object.fromEntries(
      modelFlags.filter(Boolean).map(entry => {
        const [base = '', list = ''] = entry.split('=')
        if (!bases.includes(base)) fail(`--models names ${base}, which is not in --bases`)
        return [base, list.split(',').filter(Boolean)]
      })
    )
  : (saved.models ?? {})

if (command === 'install') {
  await install({ server, token, slots, bases, models, home }).catch(failCommand)
  process.exit(0)
}

await run({ server, token, slots, bases, models, home }).catch(err => {
  console.error(err instanceof Error ? err.message : err)
  // under the service, a runner the server will not take again stays stopped
  process.exit(process.env.CH_RUNNER_SERVICE ? 0 : 1)
})
