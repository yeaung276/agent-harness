import { afterAll, describe, expect, test } from 'bun:test'

import { loadConfig } from '../../../src/config.ts'
import { users } from '../../../src/db/schema.ts'
import { buildTestApp } from '../../test-app.ts'

const app = await buildTestApp(loadConfig({ ...process.env, NODE_ENV: 'test', LOG_LEVEL: 'silent' }))

afterAll(async () => {
  await app.close()
})

const email = `${crypto.randomUUID()}@example.com`
const [user] = await app.db.insert(users).values({ email, passwordHash: 'x' }).returning({ id: users.id })
const headers = {
  authorization: `Bearer ${await app.services.tokens.create(user!.id, { name: 'ci', expiresInDays: null })}`,
}

const register = (body: Record<string, unknown>) =>
  app.inject({ method: 'POST', url: '/api/v1/uhp-runners', headers, payload: body })

const newRunner = async (group = 'macs') => {
  const name = `runner-${crypto.randomUUID()}`
  const res = await register({ group, name })
  return { ...(res.json() as { id: string; token: string }), name }
}

describe('POST /api/v1/uhp-runners', () => {
  test('registers a runner, not yet connected, with a token that verifies', async () => {
    const res = await register({ group: ' macs ', name: ' build-mac-1 ' })

    expect(res.statusCode).toBe(201)
    const { id, token, ...rest } = res.json()
    expect(rest).toEqual({})
    expect(token).toMatch(/^rnr_[\w-]{43}$/)
    expect(await app.runnerRegistry.verify(token)).toEqual({ id, name: 'build-mac-1' })
    expect(await app.runnerRegistry.get(id)).toMatchObject({
      group: 'macs',
      name: 'build-mac-1',
      online: false,
      hostname: null,
      slots: null,
      bases: [],
      createdBy: { id: user!.id, email },
      lastSeenAt: null,
    })
  })

  test('a name already in the group answers 409', async () => {
    const { name } = await newRunner()

    expect((await register({ group: 'macs', name })).statusCode).toBe(409)
  })

  test.each([
    ['a blank group', { group: '   ', name: 'a' }],
    ['a group over 255 characters', { group: 'g'.repeat(256), name: 'a' }],
    ['a name over 100 characters', { group: 'macs', name: 'n'.repeat(101) }],
    ['no name', { group: 'macs' }],
  ])('%s answers 400', async (_, body) => {
    expect((await register(body)).statusCode).toBe(400)
  })

  test('a group of 255 characters is taken', async () => {
    expect((await register({ group: 'g'.repeat(255), name: crypto.randomUUID() })).statusCode).toBe(201)
  })

  test('without a token answers 401', async () => {
    const res = await app.inject({ method: 'POST', url: '/api/v1/uhp-runners', payload: { group: 'macs', name: 'a' } })

    expect(res.statusCode).toBe(401)
  })
})

describe('GET /api/v1/uhp-runners/:id', () => {
  test('answers the runner as it last said hello, online while it holds uhp:runner', async () => {
    const { id } = await newRunner()
    const bases = [
      { base: 'claude-code', version: '2.1.12', ready: true, models: [{ id: 'claude-sonnet-5-5', default: true }] },
      { base: 'codex', version: null, ready: false, reason: 'codex not logged in', models: [] },
    ]
    await app.runnerRegistry.recordHello(id, { hostname: 'build-mac-1.local', slots: 2, bases })
    await app.redis.hset(`uhp:runner:${id}`, { pod: 'server-a', connectionId: 'conn-a' })

    const res = await app.inject({ url: `/api/v1/uhp-runners/${id}`, headers })

    expect(res.statusCode).toBe(200)
    const runner = res.json()
    expect(runner).toMatchObject({ id, online: true, hostname: 'build-mac-1.local', slots: 2, bases })
    expect(runner.token).toBeUndefined()
    expect(new Date(runner.lastSeenAt).toISOString()).toBe(runner.lastSeenAt)
  })

  test('an unknown id answers 404', async () => {
    expect((await app.inject({ url: `/api/v1/uhp-runners/${crypto.randomUUID()}`, headers })).statusCode).toBe(404)
  })
})

describe('DELETE /api/v1/uhp-runners/:id', () => {
  test('deletes the runner: it answers 404 and its token no longer verifies', async () => {
    const { id, token } = await newRunner()

    const res = await app.inject({ method: 'DELETE', url: `/api/v1/uhp-runners/${id}`, headers })

    expect(res.statusCode).toBe(204)
    expect((await app.inject({ url: `/api/v1/uhp-runners/${id}`, headers })).statusCode).toBe(404)
    expect(await app.runnerRegistry.verify(token)).toBeNull()
  })

  test('an unknown id answers 404', async () => {
    const res = await app.inject({ method: 'DELETE', url: `/api/v1/uhp-runners/${crypto.randomUUID()}`, headers })

    expect(res.statusCode).toBe(404)
  })
})
