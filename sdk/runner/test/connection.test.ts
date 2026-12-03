import { afterEach, describe, expect, test } from 'bun:test'

import pkg from '../package.json' with { type: 'json' }
import { run } from '../src/connection.ts'

const TOKEN = 'rnr_test-token'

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
})
