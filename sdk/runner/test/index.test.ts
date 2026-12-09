import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const INDEX = join(import.meta.dirname, '..', 'src', 'index.ts')
const TOKEN = 'rnr_test-token'

let dir: string
let server: ReturnType<typeof Bun.serve<undefined>> | null = null
let connections: { authorization: string | null; hello?: Record<string, unknown> }[] = []

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'runner-index-'))
  await mkdir(join(dir, 'empty'))
  await mkdir(join(dir, 'home'))
})

afterAll(async () => {
  await rm(dir, { recursive: true, force: true })
})

afterEach(async () => {
  await server?.stop(true)
  server = null
})

// a server that closes each runner with the code given at its hello
const serve = (code: number) => {
  connections = []
  server = Bun.serve<undefined>({
    port: 0,
    fetch(request, bunServer) {
      connections.push({ authorization: request.headers.get('authorization') })
      return bunServer.upgrade(request, { headers: { 'sec-websocket-protocol': 'uhp-runner.1' } })
        ? undefined
        : new Response('not a websocket', { status: 400 })
    },
    websocket: {
      message(socket, message) {
        connections.at(-1)!.hello = JSON.parse(String(message))
        socket.close(code, 'closed by the test')
      },
    },
  })
  return `http://127.0.0.1:${server.port}`
}

// Bun reads PATH once at start, so the runner runs in a Bun process started with no CLIs on its PATH
const start = async (args: string[], env: Record<string, string> = {}) => {
  const proc = Bun.spawn([process.execPath, INDEX, ...args], {
    env: { ...process.env, PATH: join(dir, 'empty'), ...env },
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const [stdout, exitCode] = await Promise.all([new Response(proc.stdout).text(), proc.exited])
  return { stdout, exitCode }
}

describe('index', () => {
  test('a run takes the options install saved in <home>/runner.json, and connects with no base ready', async () => {
    const url = serve(4401)
    await writeFile(
      join(dir, 'home', 'runner.json'),
      JSON.stringify({
        server: url,
        token: TOKEN,
        slots: 3,
        bases: ['claude-code'],
        models: { 'claude-code': ['m-1'] },
      })
    )

    const { stdout } = await start(['--home', join(dir, 'home')])

    expect(connections).toHaveLength(1)
    expect(connections[0]!.authorization).toBe(`Bearer ${TOKEN}`)
    expect(connections[0]!.hello).toMatchObject({
      slots: 3,
      bases: [{ base: 'claude-code', ready: false, models: [{ id: 'm-1', default: true }] }],
    })
    expect(stdout).not.toContain('not ready')
    await rm(join(dir, 'home', 'runner.json'))
  })

  test('a run the server will not take exits 1, and 0 under the service so it is not restarted', async () => {
    const url = serve(4401)
    const args = ['--server', url, '--token', TOKEN, '--home', join(dir, 'home')]

    expect((await start(args)).exitCode).toBe(1)
    expect((await start(args, { CH_RUNNER_SERVICE: '1' })).exitCode).toBe(0)
  })
})
