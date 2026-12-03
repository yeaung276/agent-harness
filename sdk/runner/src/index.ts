#!/usr/bin/env bun
import { homedir } from 'node:os'
import { join } from 'node:path'
import { parseArgs } from 'node:util'

import { BASES } from './bases.ts'
import { run } from './connection.ts'

const USAGE = `Usage: code-harness-runner --server <url> --token <rnr_…> [--slots <n>] [--bases <base>,…] [--models <base>=<model>,…]… [--home <dir>]

  --server   CH_SERVER          the Code-Harness server's URL
  --token    CH_RUNNER_TOKEN    the runner's token, from the Runners page
  --slots    CH_RUNNER_SLOTS    turns at once (default 2)
  --bases    CH_RUNNER_BASES    bases offered (default ${BASES.join(',')})
  --models   CH_RUNNER_MODELS   models offered for a base, the first its default; once per base
                                (in the env, space-separated: "claude-code=a,b codex=c")
  --home     CH_RUNNER_HOME     scratch directories and per-turn files (default ~/.code-harness-runner)`

const fail = (message: string): never => {
  console.error(`${message}\n\n${USAGE}`)
  process.exit(2)
}

const { values } = parseArgs({
  options: {
    server: { type: 'string' },
    token: { type: 'string' },
    slots: { type: 'string' },
    bases: { type: 'string' },
    models: { type: 'string', multiple: true },
    home: { type: 'string' },
    help: { type: 'boolean' },
  },
})
if (values.help) {
  console.log(USAGE)
  process.exit(0)
}

const server = values.server ?? process.env.CH_SERVER ?? fail('--server is required')
const token = values.token ?? process.env.CH_RUNNER_TOKEN ?? fail('--token is required')

const slots = Number(values.slots ?? process.env.CH_RUNNER_SLOTS ?? 2)
if (!Number.isInteger(slots) || slots < 1) fail('--slots must be a whole number above 0')

const bases = (values.bases ?? process.env.CH_RUNNER_BASES ?? BASES.join(','))
  .split(',')
  .map(base => base.trim())
  .filter(Boolean)
const unknown = bases.filter(base => !BASES.includes(base))
if (unknown.length) fail(`Unknown base: ${unknown.join(', ')}`)

const models = Object.fromEntries(
  (values.models ?? process.env.CH_RUNNER_MODELS?.split(/\s+/) ?? []).filter(Boolean).map(entry => {
    const [base = '', list = ''] = entry.split('=')
    if (!bases.includes(base)) fail(`--models names ${base}, which is not in --bases`)
    return [base, list.split(',').filter(Boolean)]
  })
)

const home = values.home ?? process.env.CH_RUNNER_HOME ?? join(homedir(), '.code-harness-runner')

await run({ server, token, slots, bases, models, home }).catch(err => {
  console.error(err instanceof Error ? err.message : err)
  process.exit(1)
})
