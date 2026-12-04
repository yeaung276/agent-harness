import { afterEach, describe, expect, test } from 'bun:test'
import { chmod, mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import pkg from '../package.json' with { type: 'json' }
import { run } from '../src/connection.ts'

const TOKEN = 'rnr_test-token'
const CONNECTION_MODULE = join(import.meta.dirname, '..', 'src', 'connection.ts')

type Connection = { authorization: string | null; protocol: string | null; frames: Record<string, unknown>[] }

let server: ReturnType<typeof Bun.serve<{ index: number }>> | null = null

afterEach(async () => {
  await server?.stop(true)
  server = null
})

// a server that welcomes each hello, then closes the connection with the code given for its index
const serve = (closeCodes: number[]) => {
  const connections: Connection[] = []
  server = Bun.serve<{ index: number }>({
    port: 0,
    fetch(request, bunServer) {
      connections.push({
        authorization: request.headers.get('authorization'),
        protocol: request.headers.get('sec-websocket-protocol'),
        frames: [],
      })
      const upgraded = bunServer.upgrade(request, {
        data: { index: connections.length - 1 },
        headers: { 'sec-websocket-protocol': 'uhp-runner.1' },
      })
      return upgraded ? undefined : new Response('not a websocket', { status: 400 })
    },
    websocket: {
      message(socket, message) {
        connections[socket.data.index]!.frames.push(JSON.parse(String(message)))
        socket.send(JSON.stringify({ type: 'welcome', runner_id: 'r-1', name: 'build-mac-1' }))
        socket.close(closeCodes[socket.data.index] ?? 4401, 'closed by the test')
      },
    },
  })
  return { url: `http://127.0.0.1:${server.port}`, connections }
}

const options = (url: string) => ({
  server: url,
  token: TOKEN,
  slots: 2,
  bases: [],
  models: {},
  home: '/tmp/code-harness-runner-test',
})

describe('run', () => {
  test('connects with the token and uhp-runner.1, and says hello', async () => {
    const { url, connections } = serve([4401])

    await run(options(url)).catch(() => {})

    expect(connections).toHaveLength(1)
    expect(connections[0]!.authorization).toBe(`Bearer ${TOKEN}`)
    expect(connections[0]!.protocol).toBe('uhp-runner.1')
    expect(connections[0]!.frames[0]).toMatchObject({
      type: 'hello',
      runner_version: pkg.version,
      os: `${process.platform}-${process.arch}`,
      slots: 2,
      bases: [],
    })
  })

  test('stops when the server closes with 4401', async () => {
    const { url } = serve([4401])

    expect(run(options(url))).rejects.toThrow('The server refused the runner token')
  })

  test('stops when the server closes with 4409', async () => {
    const { url } = serve([4409])

    expect(run(options(url))).rejects.toThrow('Another runner connected with the same token')
  })

  test('reconnects about a second after a dropped connection', async () => {
    const { url, connections } = serve([1011, 4401])
    const started = Date.now()

    await run(options(url)).catch(() => {})

    expect(connections).toHaveLength(2)
    expect(Date.now() - started).toBeGreaterThanOrEqual(1_000)
  })

  test('reconnects at once when the server is restarting', async () => {
    const { url, connections } = serve([1012, 4401])
    const started = Date.now()

    await run(options(url)).catch(() => {})

    expect(connections).toHaveLength(2)
    expect(Date.now() - started).toBeLessThan(1_000)
  })

  test('a turn.cancel from the server stops that turn; it ends stopped cancelled', async () => {
    const dir = await realpath(await mkdtemp(join(tmpdir(), 'runner-connection-')))
    await Bun.write(join(dir, 'bin', 'claude'), '#!/bin/sh\nexec sleep 60\n')
    await chmod(join(dir, 'bin', 'claude'), 0o755)
    const turnId = 'resp_cancelled'
    let ended!: (frame: Record<string, unknown>) => void
    const end = new Promise<Record<string, unknown>>(resolve => (ended = resolve))
    server = Bun.serve<{ index: number }>({
      port: 0,
      fetch: (request, bunServer) =>
        bunServer.upgrade(request, { data: { index: 0 }, headers: { 'sec-websocket-protocol': 'uhp-runner.1' } })
          ? undefined
          : new Response('not a websocket', { status: 400 }),
      websocket: {
        message(socket, message) {
          const frame = JSON.parse(String(message))
          if (frame.type === 'hello') {
            socket.send(JSON.stringify({ type: 'welcome', runner_id: 'r-1', name: 'build-mac-1' }))
            socket.send(
              JSON.stringify({
                type: 'turn.start',
                turn_id: turnId,
                session_id: 'hsess_1',
                base: 'claude-code',
                model: null,
                native_ref: null,
                instructions: '',
                input: 'Wait',
                mcp_servers: [],
                disabled_tools: [],
                max_step: 400,
                timeout_seconds: 7200,
              })
            )
          }
          if (frame.type === 'turn.accepted') socket.send(JSON.stringify({ type: 'turn.cancel', turn_id: turnId }))
          if (frame.type === 'turn.ended') {
            ended(frame)
            socket.close(4401, 'closed by the test')
          }
        },
      },
    })
    const script = `import { run } from ${JSON.stringify(CONNECTION_MODULE)}
await run(${JSON.stringify({ ...options(`http://127.0.0.1:${server.port}`), home: join(dir, 'home') })}).catch(() => {})
process.exit(0)`
    const proc = Bun.spawn([process.execPath, '-e', script], {
      env: { ...process.env, PATH: `${join(dir, 'bin')}:${process.env.PATH}` },
      stdout: 'ignore',
    })

    expect(await end).toEqual({ type: 'turn.ended', turn_id: turnId, seq: 0, outcome: 'stopped', reason: 'cancelled' })
    await proc.exited
    await rm(dir, { recursive: true, force: true })
  })
})
