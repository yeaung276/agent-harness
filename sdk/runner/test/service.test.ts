import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { chmod, cp, mkdir, mkdtemp, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { HELP } from '../src/bases.ts'

const PACKAGE = join(import.meta.dirname, '..')
const INDEX = join(PACKAGE, 'dist', 'index.js')
const NODE = Bun.which('node')!
const NODE_EXEC = Bun.spawnSync([NODE, '-p', 'process.execPath']).stdout.toString().trim()
const TOKEN = 'rnr_test-token'
const UID = process.getuid?.()

const PLATFORMS: Record<
  string,
  { file: (user: string) => string; installs: (file: string) => string[]; uninstalls: string[] }
> = {
  darwin: {
    file: user => join(user, 'Library', 'LaunchAgents', 'com.code-harness.runner.plist'),
    installs: file => [
      `launchctl bootout gui/${UID}/com.code-harness.runner`,
      `launchctl bootstrap gui/${UID} ${file}`,
    ],
    uninstalls: [`launchctl bootout gui/${UID}/com.code-harness.runner`],
  },
  linux: {
    file: user => join(user, '.config', 'systemd', 'user', 'code-harness-runner.service'),
    installs: () => [
      'systemctl --user disable --now code-harness-runner.service',
      'systemctl --user daemon-reload',
      'systemctl --user enable --now code-harness-runner.service',
    ],
    uninstalls: ['systemctl --user disable --now code-harness-runner.service'],
  },
}
const platform = PLATFORMS[process.platform]

let dir: string
let user: string
let home: string
let calls: string
let server: ReturnType<typeof Bun.serve<undefined>> | null = null
let connections = 0

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'runner-service-'))
  calls = join(dir, 'calls')
  await mkdir(join(dir, 'empty'))
  await Bun.write(join(dir, 'bin', 'claude'), '#!/bin/sh\necho "2.1.300 (Claude Code)"\n')
  for (const manager of ['launchctl', 'systemctl'])
    await Bun.write(join(dir, 'bin', manager), `#!/bin/sh\necho "${manager} $*" >> "${calls}"\n`)
  for (const name of ['claude', 'launchctl', 'systemctl']) await chmod(join(dir, 'bin', name), 0o755)
})

afterAll(async () => {
  await rm(dir, { recursive: true, force: true })
})

beforeEach(async () => {
  user = join(dir, 'user')
  home = join(dir, 'runner-home')
  await rm(user, { recursive: true, force: true })
  await rm(home, { recursive: true, force: true })
  await rm(calls, { force: true })
  await mkdir(user)
})

afterEach(async () => {
  await server?.stop(true)
  server = null
})

const serve = (closeCode?: number) => {
  connections = 0
  server = Bun.serve<undefined>({
    port: 0,
    fetch(request, bunServer) {
      connections++
      return bunServer.upgrade(request, { headers: { 'sec-websocket-protocol': 'uhp-runner.1' } })
        ? undefined
        : new Response('not a websocket', { status: 400 })
    },
    websocket: {
      message(socket) {
        if (closeCode) return socket.close(closeCode, 'closed by the test')
        socket.send(JSON.stringify({ type: 'welcome', runner_id: 'r-1', name: 'build-mac-1' }))
      },
    },
  })
  return `http://127.0.0.1:${server.port}`
}

const start = async (args: string[], PATH = join(dir, 'bin'), index = INDEX) => {
  const proc = Bun.spawn([NODE, index, ...args], {
    env: { ...process.env, HOME: user, PATH },
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  return { stdout, stderr, exitCode }
}

const recorded = async () => ((await Bun.file(calls).exists()) ? (await Bun.file(calls).text()).trim().split('\n') : [])

describe.skipIf(!platform)('install and uninstall', () => {
  test('install prints what it found, checks the token, saves runner.json for this user only, and registers the service', async () => {
    const url = serve()

    const { stdout, exitCode } = await start(['install', '--server', url, '--token', TOKEN, '--home', home])

    expect(exitCode).toBe(0)
    expect(stdout).toContain(`server   ${url}`)
    expect(stdout).toContain('claude-code  2.1.300  ready  models: none given')
    expect(stdout).toContain(`codex        not ready: codex not found on PATH\n             ${HELP.codex}`)
    expect(stdout).toContain(`connected to ${url} as build-mac-1`)
    expect(stdout).toContain(`saved    ${join(home, 'runner.json')}`)
    expect(connections).toBe(1)

    const config = join(home, 'runner.json')
    expect(await Bun.file(config).json()).toEqual({
      server: url,
      token: TOKEN,
      slots: 2,
      bases: ['claude-code', 'codex'],
      models: {},
    })
    expect((await stat(config)).mode & 0o777).toBe(0o600)

    const file = platform!.file(user)
    const service = await Bun.file(file).text()
    expect(service).toContain(NODE_EXEC)
    expect(service).toContain(join(home, 'app', 'dist', 'index.js'))
    expect(service).not.toContain(INDEX)
    expect(stdout).toContain(`copied   ${join(home, 'app')}`)
    expect(await Bun.file(join(home, 'app', 'dist', 'index.js')).exists()).toBe(true)
    expect(await Bun.file(join(home, 'app', 'package.json')).exists()).toBe(true)
    expect(service).toContain(join(dir, 'bin'))
    expect(service).toContain('CH_RUNNER_SERVICE')
    expect(await recorded()).toEqual(platform!.installs(file))
  })

  test('install with no base ready prints each base with its help, and installs nothing', async () => {
    const url = serve()

    const { stdout, stderr, exitCode } = await start(
      ['install', '--server', url, '--token', TOKEN, '--home', home],
      join(dir, 'empty')
    )

    expect(exitCode).toBe(1)
    expect(stdout).toContain(`claude-code  not ready: claude not found on PATH\n             ${HELP['claude-code']}`)
    expect(stderr).toContain('No base is ready to run turns; nothing installed')
    expect(connections).toBe(0)
    expect(await Bun.file(join(home, 'runner.json')).exists()).toBe(false)
    expect(await Bun.file(platform!.file(user)).exists()).toBe(false)
  })

  test('install with a token the server refuses installs nothing', async () => {
    const url = serve(4401)

    const { stderr, exitCode } = await start(['install', '--server', url, '--token', TOKEN, '--home', home])

    expect(exitCode).toBe(1)
    expect(stderr).toContain('The server refused the runner token')
    expect(stderr).toContain('nothing installed')
    expect(await Bun.file(join(home, 'runner.json')).exists()).toBe(false)
    expect(await Bun.file(platform!.file(user)).exists()).toBe(false)
  })

  test('install from a copy that goes away, as npx keeps, runs the service from its own copy in home', async () => {
    const copy = join(dir, 'npx-copy')
    await cp(join(PACKAGE, 'dist'), join(copy, 'dist'), { recursive: true })
    await cp(join(PACKAGE, 'package.json'), join(copy, 'package.json'))
    const url = serve()

    const { exitCode } = await start(
      ['install', '--server', url, '--token', TOKEN, '--home', home],
      join(dir, 'bin'),
      join(copy, 'dist', 'index.js')
    )
    await rm(copy, { recursive: true })

    expect(exitCode).toBe(0)
    const service = await Bun.file(platform!.file(user)).text()
    expect(service).toContain(join(home, 'app', 'dist', 'index.js'))
    expect(service).not.toContain(copy)
    expect(await Bun.file(join(home, 'app', 'dist', 'index.js')).exists()).toBe(true)
  })

  test('uninstall stops the service, and removes its file, runner.json and the runner copy', async () => {
    const url = serve()
    await start(['install', '--server', url, '--token', TOKEN, '--home', home])
    await rm(calls)
    const file = platform!.file(user)

    const { stdout, exitCode } = await start(['uninstall', '--home', home])

    expect(exitCode).toBe(0)
    expect(stdout).toContain(`removed  ${file}`)
    expect(stdout).toContain(`removed  ${join(home, 'runner.json')}`)
    expect(stdout).toContain(`removed  ${join(home, 'app')}`)
    expect(await recorded()).toEqual(platform!.uninstalls)
    expect(await Bun.file(file).exists()).toBe(false)
    expect(await Bun.file(join(home, 'runner.json')).exists()).toBe(false)
    expect(await Bun.file(join(home, 'app', 'dist', 'index.js')).exists()).toBe(false)
  })

  test('uninstall with nothing installed says so', async () => {
    const { stdout, exitCode } = await start(['uninstall', '--home', home])

    expect(exitCode).toBe(0)
    expect(stdout).toContain('No runner is installed')
  })
})
