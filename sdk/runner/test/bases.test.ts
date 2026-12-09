import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { Base } from '../src/bases.ts'

const BASES_MODULE = join(import.meta.dirname, '..', 'src', 'bases.ts')

let dir: string

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'runner-bases-'))
  await writeFile(join(dir, 'claude'), '#!/bin/sh\necho "2.1.300 (Claude Code)"\n')
  await writeFile(join(dir, 'codex'), '#!/bin/sh\nexit 3\n')
  await Bun.write(
    join(dir, 'logged-out', 'claude'),
    '#!/bin/sh\n[ "$1" = --version ] && echo "2.1.300 (Claude Code)" && exit 0\nexit 1\n'
  )
  await chmod(join(dir, 'claude'), 0o755)
  await chmod(join(dir, 'codex'), 0o755)
  await chmod(join(dir, 'logged-out', 'claude'), 0o755)
})

afterAll(async () => {
  await rm(dir, { recursive: true, force: true })
})

// Bun reads PATH once at start, so detection runs in a Bun process started with the PATH under test
const detect = async (PATH: string, bases: string[], models: Record<string, string[]> = {}) => {
  const script = `import { detectBases } from ${JSON.stringify(BASES_MODULE)}
console.log(JSON.stringify(await detectBases(${JSON.stringify(bases)}, ${JSON.stringify(models)})))`
  const proc = Bun.spawn([process.execPath, '-e', script], { env: { ...process.env, PATH }, stdout: 'pipe' })
  return JSON.parse(await new Response(proc.stdout).text()) as Base[]
}

describe('detectBases', () => {
  test('a CLI that prints its version and is logged in is ready, with the models offered and the first as default', async () => {
    const [claude] = await detect(dir, ['claude-code'], { 'claude-code': ['claude-sonnet-5-5', 'claude-opus-5-5'] })

    expect(claude).toEqual({
      base: 'claude-code',
      version: '2.1.300',
      ready: true,
      models: [
        { id: 'claude-sonnet-5-5', default: true },
        { id: 'claude-opus-5-5', default: false },
      ],
    })
  })

  test('a CLI that fails is not ready, with the reason', async () => {
    const [codex] = await detect(dir, ['codex'])

    expect(codex).toEqual({
      base: 'codex',
      version: null,
      ready: false,
      reason: 'codex --version exited 3',
      models: [],
    })
  })

  test('a CLI that is not on PATH is not ready, with the reason', async () => {
    const [claude] = await detect(join(dir, 'nothing-here'), ['claude-code'])

    expect(claude).toMatchObject({ ready: false, reason: 'claude not found on PATH' })
  })

  test('a CLI that is not logged in is not ready, with its version and the reason', async () => {
    const [claude] = await detect(join(dir, 'logged-out'), ['claude-code'])

    expect(claude).toMatchObject({ version: '2.1.300', ready: false, reason: 'claude not logged in' })
  })
})
