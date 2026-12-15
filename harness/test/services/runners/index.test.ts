import { afterAll, describe, expect, mock, test } from 'bun:test'
import { hostname } from 'node:os'

import { eq } from 'drizzle-orm'

import { loadConfig } from '../../../src/config.ts'
import { runners, users } from '../../../src/db/schema.ts'
import { HttpError } from '../../../src/services/http-error.ts'
import { createUHPRunnerRegistry } from '../../../src/services/uhp-runners/index.ts'
import type { RunnerChannel } from '../../../src/services/uhp-runners/channels.ts'
import { buildTestApp } from '../../test-app.ts'

// a socket that records what the registry does to it
const fakeSocket = () => ({ close: mock(), terminate: mock(), ping: mock() })

const connectionOf = (socket: ReturnType<typeof fakeSocket>) => {
  const connId = crypto.randomUUID()
  const lastPongAt = Date.now()
  return {
    ...socket,
    connId: () => connId,
    lastPongAt: () => lastPongAt,
    slots: () => 2,
  } as unknown as RunnerChannel & ReturnType<typeof fakeSocket>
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
await app.ready()
const registry = app.runnerRegistry
// the same runners, seen from another server pod
const otherPod = createUHPRunnerRegistry({ db: app.db, redis: app.redis, pod: 'server-other' })

const [user] = await app.db
  .insert(users)
  .values({ email: `${crypto.randomUUID()}@example.com`, passwordHash: 'x' })
  .returning({ id: users.id })
const userId = user!.id

afterAll(async () => {
  otherPod.closeAll()
  await app.close()
})

const newRunner = async (group = 'macs') => {
  const name = `runner-${crypto.randomUUID()}`
  const { token } = await registry.create(userId, group, name)
  const runner = await registry.verify(token)
  return { name, token, id: runner!.id }
}

describe('runner tokens', () => {
  test('a new token is rnr_ and 32 random bytes; only its hash is stored', async () => {
    const { token, id } = await newRunner()

    expect(token).toMatch(/^rnr_[\w-]{43}$/)
    const [row] = await app.db.select().from(runners).where(eq(runners.id, id))
    expect(row!.tokenHash).not.toContain(token)
    expect(row!.tokenStart).toBe(token.slice(0, 8))
  })

  test('verify finds the runner of a token and nothing for an unknown one', async () => {
    const { name, token, id } = await newRunner()

    expect(await registry.verify(token)).toEqual({ id, name })
    expect(await registry.verify('rnr_unknown')).toBeNull()
  })

  test('a second runner with the same name in the same group is refused with 409', async () => {
    const { name } = await newRunner()

    const err = await registry.create(userId, 'macs', name).catch(e => e)
    expect(err).toBeInstanceOf(HttpError)
    expect((err as HttpError).status).toBe(409)
  })

  test('the same name in another group is a second runner, listed with its group', async () => {
    const { name, id } = await newRunner()

    const { token } = await registry.create(userId, 'linux', name)

    const other = await registry.verify(token)
    expect(other!.id).not.toBe(id)
    const { items } = await registry.list({ limit: 1_000, offset: 0 })
    expect(items.find(item => item.id === other!.id)).toMatchObject({ group: 'linux', name })
  })

  test('a deleted runner is gone from the list and its token no longer verifies', async () => {
    const { token, id } = await newRunner()

    await registry.delete(id)

    const { items } = await registry.list({ limit: 1_000, offset: 0 })
    expect(items.some(runner => runner.id === id)).toBe(false)
    expect(await registry.verify(token)).toBeNull()
  })

  test('list pages newest first and counts every runner', async () => {
    const older = await newRunner()
    const newer = await newRunner()
    // two runners made in the same clock tick have no order, so theirs is set
    await app.db
      .update(runners)
      .set({ createdAt: new Date(Date.now() + 60_000) })
      .where(eq(runners.id, older.id))
    await app.db
      .update(runners)
      .set({ createdAt: new Date(Date.now() + 120_000) })
      .where(eq(runners.id, newer.id))

    const { items, total } = await registry.list({ limit: 2, offset: 0 })

    expect(items.map(item => item.id)).toEqual([newer.id, older.id])
    expect(total).toBeGreaterThanOrEqual(2)
  })

  test('recordHello stores the hello and a status keeps the hostname', async () => {
    const { id } = await newRunner()
    const bases = [{ base: 'claude-code', version: '2.1.261', ready: true, models: [{ id: 'm', default: true }] }]

    await registry.recordHello(id, { hostname: 'build-mac-1', slots: 2, bases })
    await registry.recordHello(id, { slots: 3, bases: [] })

    const runner = (await registry.list({ limit: 1_000, offset: 0 })).items.find(item => item.id === id)!
    expect(runner).toMatchObject({ hostname: 'build-mac-1', slots: 3, bases: [] })
    expect(runner.lastSeenAt).toBeInstanceOf(Date)
  })
})

describe('uhp:runner presence', () => {
  test('a connected runner is live with its pod and connection, and disconnected it is not', async () => {
    const { id } = await newRunner()
    const connection = connectionOf(fakeSocket())

    await registry.connect(id, connection)
    expect(await app.redis.hgetall(`uhp:runner:${id}`)).toEqual({
      pod: hostname(),
      connectionId: connection.connId(),
      slots: '2',
      running: '0',
    })
    expect(await app.redis.pttl(`uhp:runner:${id}`)).toBeGreaterThan(29_000)
    expect(await registry.live([id])).toEqual(new Set([id]))

    expect(await registry.disconnect(id, connection)).toBe(true)
    expect(await registry.live([id])).toEqual(new Set())
  })

  test('a newer connection on another pod wins: the sweep closes the older with 4409, and its disconnect leaves the key', async () => {
    const { id } = await newRunner()
    const older = connectionOf(fakeSocket())
    const newer = connectionOf(fakeSocket())

    await registry.connect(id, older)
    await otherPod.connect(id, newer)
    await registry.sweepConnections()

    expect(older.close).toHaveBeenCalledWith(4409, 'replaced by a newer connection')
    await registry.disconnect(id, older)
    expect(await app.redis.hgetall(`uhp:runner:${id}`)).toEqual({
      pod: 'server-other',
      connectionId: newer.connId(),
      slots: '2',
      running: '0',
    })
    await otherPod.disconnect(id, newer)
  })

  test('the sweep claims an expired key again and pings', async () => {
    const { id } = await newRunner()
    const connection = connectionOf(fakeSocket())
    await registry.connect(id, connection)

    await app.redis.del(`uhp:runner:${id}`)
    await registry.sweepConnections()

    expect(await app.redis.hget(`uhp:runner:${id}`, 'connectionId')).toBe(connection.connId())
    expect(connection.ping).toHaveBeenCalled()
    await registry.disconnect(id, connection)
  })
})
