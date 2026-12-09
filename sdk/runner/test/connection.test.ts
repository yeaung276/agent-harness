import { afterEach, describe, expect, test } from 'bun:test'
import { chmod, mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import pkg from '../package.json' with { type: 'json' }
import { run } from '../src/connection.ts'

const TOKEN = 'rnr_test-token'
const CONNECTION_MODULE = join(import.meta.dirname, '..', 'dist', 'connection.js')
const NODE = Bun.which('node')!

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
    const proc = Bun.spawn([NODE, '--input-type=module', '-e', script], {
      env: { ...process.env, PATH: `${join(dir, 'bin')}:${process.env.PATH}` },
      stdout: 'ignore',
    })

    expect(await end).toEqual({ type: 'turn.ended', turn_id: turnId, seq: 1, outcome: 'stopped', reason: 'cancelled' })
    await proc.exited
    await rm(dir, { recursive: true, force: true })
  })

  test('a dropped socket keeps the turn running, and after the next welcome the runner sends the frames not acked again', async () => {
    const dir = await realpath(await mkdtemp(join(tmpdir(), 'runner-connection-')))
    await Bun.write(
      join(dir, 'bin', 'claude'),
      `#!/bin/sh\nprintf '%s\\n' '{"type":"system","subtype":"init","session_id":"s-1","model":"m-1"}'\nexec sleep 60\n`
    )
    await chmod(join(dir, 'bin', 'claude'), 0o755)
    const turnId = 'resp_resumed'
    const seen: Record<string, unknown>[][] = [[], []]
    let ended!: () => void
    const end = new Promise<void>(resolve => (ended = resolve))
    let connections = 0
    server = Bun.serve<{ index: number }>({
      port: 0,
      fetch: (request, bunServer) =>
        bunServer.upgrade(request, {
          data: { index: connections++ },
          headers: { 'sec-websocket-protocol': 'uhp-runner.1' },
        })
          ? undefined
          : new Response('not a websocket', { status: 400 }),
      websocket: {
        message(socket, message) {
          const frame = JSON.parse(String(message))
          seen[socket.data.index]!.push(frame)
          if (socket.data.index === 0) {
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
            if (frame.type === 'turn.event') socket.close(1011, 'dropped by the test')
            return
          }
          if (frame.type === 'hello')
            socket.send(JSON.stringify({ type: 'welcome', runner_id: 'r-1', name: 'build-mac-1' }))
          if (frame.type === 'turn.event') socket.send(JSON.stringify({ type: 'turn.cancel', turn_id: turnId }))
          if (frame.type === 'turn.ended') {
            ended()
            socket.close(4401, 'closed by the test')
          }
        },
      },
    })
    const script = `import { run } from ${JSON.stringify(CONNECTION_MODULE)}
await run(${JSON.stringify({ ...options(`http://127.0.0.1:${server.port}`), home: join(dir, 'home') })}).catch(() => {})
process.exit(0)`
    const proc = Bun.spawn([NODE, '--input-type=module', '-e', script], {
      env: { ...process.env, PATH: `${join(dir, 'bin')}:${process.env.PATH}` },
      stdout: 'ignore',
    })

    await end
    await proc.exited

    expect(seen[1]![0]).toMatchObject({ type: 'hello' })
    expect(seen[1]!.slice(1)).toEqual([
      { type: 'turn.accepted', turn_id: turnId, seq: 0 },
      { type: 'turn.event', turn_id: turnId, seq: 1, event: { kind: 'session', native_ref: 's-1', model: 'm-1' } },
      { type: 'turn.ended', turn_id: turnId, seq: 2, outcome: 'stopped', reason: 'cancelled' },
    ])
    await rm(dir, { recursive: true, force: true })
  }, 10_000)

  // a runner running one turn, whose claude wrote its pid; close closes the runner's socket with a code
  const runTurn = async () => {
    const dir = await realpath(await mkdtemp(join(tmpdir(), 'runner-connection-')))
    await Bun.write(join(dir, 'bin', 'claude'), `#!/bin/sh\necho $$ > ${join(dir, 'pid')}\nexec sleep 60\n`)
    await chmod(join(dir, 'bin', 'claude'), 0o755)
    let accept!: (close: (code: number) => void) => void
    const accepted = new Promise<(code: number) => void>(resolve => (accept = resolve))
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
                turn_id: 'resp_stopped',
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
          if (frame.type === 'turn.accepted') accept(code => socket.close(code, 'closed by the test'))
        },
      },
    })
    const script = `import { run } from ${JSON.stringify(CONNECTION_MODULE)}
await run(${JSON.stringify({ ...options(`http://127.0.0.1:${server.port}`), home: join(dir, 'home') })}).catch(() => {})
process.exit(0)`
    const proc = Bun.spawn([NODE, '--input-type=module', '-e', script], {
      env: { ...process.env, PATH: `${join(dir, 'bin')}:${process.env.PATH}` },
      stdout: 'ignore',
    })
    const close = await accepted
    while (!(await Bun.file(join(dir, 'pid')).exists())) await Bun.sleep(10)
    const pid = Number((await Bun.file(join(dir, 'pid')).text()).trim())
    // the CLI is gone once a signal 0 to it fails
    const gone = async () => {
      for (let tries = 0; tries < 200; tries++) {
        try {
          process.kill(pid, 0)
        } catch {
          return true
        }
        await Bun.sleep(10)
      }
      return false
    }
    return { dir, proc, gone, close }
  }

  test('a close that stops the runner, 4401, stops its running CLIs', async () => {
    const { dir, proc, gone, close } = await runTurn()

    close(4401)
    await proc.exited

    expect(await gone()).toBe(true)
    await rm(dir, { recursive: true, force: true })
  })

  test('SIGTERM to the runner stops its running CLIs, and it exits 143', async () => {
    const { dir, proc, gone } = await runTurn()

    proc.kill('SIGTERM')

    expect(await proc.exited).toBe(143)
    expect(await gone()).toBe(true)
    await rm(dir, { recursive: true, force: true })
  })
})
