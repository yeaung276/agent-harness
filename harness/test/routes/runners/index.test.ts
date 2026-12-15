import { afterAll, describe, expect, test } from 'bun:test'
import type { AddressInfo } from 'node:net'
import { hostname } from 'node:os'

import { eq } from 'drizzle-orm'

import { loadConfig } from '../../../src/config.ts'
import { runners, users } from '../../../src/db/schema.ts'
import { SUBPROTOCOL } from '../../../src/plugins/runner-registry.ts'
import { buildTestApp } from '../../test-app.ts'

const HELLO = {
  type: 'hello',
  runner_version: '0.1.0',
  hostname: 'build-mac-1',
  os: 'darwin-arm64',
  slots: 2,
  bases: [
    { base: 'claude-code', version: '2.1.261', ready: true, models: [{ id: 'claude-sonnet-5-5', default: true }] },
  ],
}

const app = await buildTestApp(
  loadConfig({
    NODE_ENV: 'test',
    LOG_LEVEL: 'silent',
    DATABASE_URL: 'postgres://unused',
    REDIS_URL: 'redis://unused',
    DATA_ENCRYPTION_KEY: '0'.repeat(64),
  })
)
await app.listen({ port: 0, host: '127.0.0.1' })
const url = `ws://127.0.0.1:${(app.server.address() as AddressInfo).port}/uhp/runner`

const [user] = await app.db
  .insert(users)
  .values({ email: `${crypto.randomUUID()}@example.com`, passwordHash: 'x' })
  .returning({ id: users.id })

afterAll(async () => {
  await app.close()
})

const newRunner = async () => {
  const name = `runner-${crypto.randomUUID()}`
  const { token } = await app.runnerRegistry.create(user!.id, 'macs', name)
  return { name, token, id: (await app.runnerRegistry.verify(token))!.id }
}

const open = async (token: string) => {
  const socket = new WebSocket(url, { headers: { authorization: `Bearer ${token}` }, protocols: [SUBPROTOCOL] })
  await new Promise(resolve => socket.addEventListener('open', resolve, { once: true }))
  return socket
}

const closed = (socket: WebSocket) =>
  new Promise<number>(resolve => socket.addEventListener('close', event => resolve(event.code), { once: true }))

const nextFrame = (socket: WebSocket) =>
  new Promise<Record<string, unknown>>(resolve =>
    socket.addEventListener('message', event => resolve(JSON.parse(String(event.data))), { once: true })
  )

// opens a socket and says hello, answered by welcome
const connect = async (token: string) => {
  const socket = await open(token)
  const welcome = nextFrame(socket)
  socket.send(JSON.stringify(HELLO))
  return { socket, welcome: await welcome }
}

describe('GET /uhp/runner', () => {
  test('without the uhp-runner.1 subprotocol the upgrade is refused with 400', async () => {
    const { token } = await newRunner()

    const res = await app.inject({
      method: 'GET',
      url: '/uhp/runner',
      headers: { authorization: `Bearer ${token}`, 'sec-websocket-protocol': 'something-else' },
    })

    expect(res.statusCode).toBe(400)
  })

  test('an unknown token is upgraded, then closed with 4401', async () => {
    const socket = await open('rnr_unknown')

    expect(await closed(socket)).toBe(4401)
  })

  test('hello is answered with welcome, stored, and claims uhp:runner', async () => {
    const { name, token, id } = await newRunner()

    const { socket, welcome } = await connect(token)

    expect(welcome).toEqual({ type: 'welcome', runner_id: id, name })
    const [row] = await app.db.select().from(runners).where(eq(runners.id, id))
    expect(row).toMatchObject({ hostname: 'build-mac-1', slots: 2, bases: HELLO.bases })
    expect(await app.redis.hget(`uhp:runner:${id}`, 'pod')).toBe(hostname())
    expect(await app.runnerRegistry.live([id])).toEqual(new Set([id]))
    socket.close()
  })

  test('a status updates the stored bases and slots', async () => {
    const { token, id } = await newRunner()
    const { socket } = await connect(token)

    socket.send(JSON.stringify({ type: 'status', slots: 4, bases: [] }))

    await Bun.sleep(100)
    const [row] = await app.db.select().from(runners).where(eq(runners.id, id))
    expect(row).toMatchObject({ hostname: 'build-mac-1', slots: 4, bases: [] })
    socket.close()
  })

  test('a status sent right behind hello is stored over it', async () => {
    const { token, id } = await newRunner()
    const socket = await open(token)
    const welcome = nextFrame(socket)

    socket.send(JSON.stringify(HELLO))
    socket.send(JSON.stringify({ type: 'status', slots: 4, bases: [] }))

    await welcome
    await Bun.sleep(100)
    const [row] = await app.db.select().from(runners).where(eq(runners.id, id))
    expect(row).toMatchObject({ slots: 4, bases: [] })
    socket.close()
  })

  test('a hello the server fails to handle closes the socket with 1011', async () => {
    const { token } = await newRunner()
    const recordHello = app.runnerRegistry.recordHello
    app.runnerRegistry.recordHello = async () => {
      throw new Error('db down')
    }

    try {
      const socket = await open(token)
      socket.send(JSON.stringify(HELLO))
      expect(await closed(socket)).toBe(1011)
    } finally {
      app.runnerRegistry.recordHello = recordHello
    }
  })

  test('a malformed frame closes the socket with 4400', async () => {
    const { token } = await newRunner()
    const socket = await open(token)

    socket.send('{"type":"hello"}')

    expect(await closed(socket)).toBe(4400)
  })

  test('a status before hello closes the socket with 4400', async () => {
    const { token } = await newRunner()
    const socket = await open(token)

    socket.send(JSON.stringify({ type: 'status', slots: 1, bases: [] }))

    expect(await closed(socket)).toBe(4400)
  })

  test('a second connection of the runner closes the first with 4409 and holds uhp:runner', async () => {
    const { token, id } = await newRunner()
    const first = await connect(token)
    const firstClosed = closed(first.socket)

    const second = await connect(token)

    expect(await firstClosed).toBe(4409)
    expect(await app.runnerRegistry.live([id])).toEqual(new Set([id]))
    second.socket.close()
  })

  test('a closed socket releases uhp:runner and sets last_seen_at', async () => {
    const { token, id } = await newRunner()
    const { socket } = await connect(token)

    socket.close()
    await Bun.sleep(100)

    expect(await app.runnerRegistry.live([id])).toEqual(new Set())
    const [row] = await app.db.select().from(runners).where(eq(runners.id, id))
    expect(row!.lastSeenAt).toBeInstanceOf(Date)
  })

  test("the sweep closes a deleted runner's socket with 4401", async () => {
    const { token, id } = await newRunner()
    const { socket } = await connect(token)
    const socketClosed = closed(socket)

    await app.runnerRegistry.delete(id)
    await app.runnerRegistry.sweepConnections()

    expect(await socketClosed).toBe(4401)
  })
})
