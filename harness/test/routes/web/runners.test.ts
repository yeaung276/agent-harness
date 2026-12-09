import { afterAll, describe, expect, test } from 'bun:test'

import { loadConfig } from '../../../src/config.ts'
import { users } from '../../../src/db/schema.ts'
import { buildTestApp } from '../../test-app.ts'

const app = await buildTestApp(loadConfig({ ...process.env, NODE_ENV: 'test', LOG_LEVEL: 'silent' }))

afterAll(async () => {
  await app.close()
})

const form = { 'content-type': 'application/x-www-form-urlencoded' }

// a new user, logged in
const signIn = async () => {
  const email = `${crypto.randomUUID()}@example.com`
  await app.db.insert(users).values({ email, passwordHash: await Bun.password.hash('secret-password', 'argon2id') })
  const res = await app.inject({
    method: 'POST',
    url: '/login',
    headers: form,
    payload: new URLSearchParams({ email, password: 'secret-password' }).toString(),
  })
  return { email, cookies: { sid: res.cookies.find(cookie => cookie.name === 'sid')!.value } }
}

const addRunner = async (cookies: { sid: string }, name = `runner-${crypto.randomUUID()}`, group = 'macs') => {
  const res = await app.inject({
    method: 'POST',
    url: '/runners',
    cookies,
    headers: form,
    payload: new URLSearchParams({ group, name }).toString(),
  })
  return { res, name, token: res.body.match(/rnr_[\w-]{43}/)?.[0] }
}

describe('Runners page', () => {
  test('a new runner token is shown once, then only its start', async () => {
    const { cookies } = await signIn()

    const { res, token } = await addRunner(cookies)
    expect(res.statusCode).toBe(200)
    expect(token).toBeDefined()

    const list = await app.inject({ url: '/runners', cookies })
    expect(list.body).not.toContain(token)
    expect(list.body).toContain(token!.slice(0, 8))
  })

  test('adding a runner gives the commands that install it and that run it in a terminal, with its token and this server', async () => {
    const { cookies } = await signIn()

    const { res, token } = await addRunner(cookies)

    expect(res.body).toContain('bun add -g @code-harness/runner</code>')
    expect(res.body).toContain(
      `code-harness-runner install --server <span data-origin>&lt;this server&gt;</span> --token ${token}</code>`
    )
    expect(res.body).toContain(
      `bunx @code-harness/runner --server <span data-origin>&lt;this server&gt;</span> --token ${token}</code>`
    )
    expect(res.body).toContain('code-harness-runner uninstall')
    expect(res.body).toContain('element.textContent = location.origin')
  })

  test('more than 20 runners are split into pages', async () => {
    const { cookies } = await signIn()
    for (let i = 0; i < 21; i++) await addRunner(cookies)
    const { total } = await app.runnerRegistry.list({ limit: 1, offset: 0 })
    const rows = (html: string) => html.match(/\/delete"/g)?.length ?? 0

    const first = await app.inject({ url: '/runners', cookies })
    expect(rows(first.body)).toBe(20)
    expect(first.body).toContain(`1–20 of ${total}`)
    expect(first.body).toContain('href="/runners?page=2"')

    const second = await app.inject({ url: '/runners?page=2', cookies })
    expect(rows(second.body)).toBe(Math.min(20, total - 20))
    expect(second.body).toContain(`21–${Math.min(40, total)} of ${total}`)
  })

  test('a name already taken in the group is refused with 409 on the page', async () => {
    const { cookies } = await signIn()
    const { name } = await addRunner(cookies)

    const { res, token } = await addRunner(cookies, name)

    expect(res.statusCode).toBe(409)
    expect(res.body).toContain('A runner in this group already has this name')
    expect(token).toBeUndefined()
  })

  test('the same name in another group is added, and the list shows each group', async () => {
    const { cookies } = await signIn()
    const { name } = await addRunner(cookies)

    const { res, token } = await addRunner(cookies, name, 'linux')

    expect(res.statusCode).toBe(200)
    expect(token).toBeDefined()
    const list = (await app.inject({ url: '/runners', cookies })).body
    expect(list).toMatch(new RegExp(`macs</td>\\s*<td[^>]*>${name}</td>`))
    expect(list).toMatch(new RegExp(`linux</td>\\s*<td[^>]*>${name}</td>`))
  })

  test('a runner is offline until it holds uhp:runner, then live', async () => {
    const { cookies } = await signIn()
    const { name, token } = await addRunner(cookies)
    const row = async () =>
      (await app.inject({ url: '/runners', cookies })).body.match(new RegExp(`${name}</td>[\\s\\S]*?</tr>`))![0]
    expect(await row()).toContain('Offline')

    const runner = await app.runnerRegistry.verify(token!)
    await app.redis.hset(`uhp:runner:${runner!.id}`, { pod: 'server-a', connectionId: 'conn-a' })

    expect(await row()).toContain('Live')
  })

  test('a deleted runner is gone and its token no longer verifies', async () => {
    const alice = await signIn()
    const bob = await signIn()
    const { name, token } = await addRunner(alice.cookies)
    const runner = await app.runnerRegistry.verify(token!)

    await app.inject({ method: 'POST', url: `/runners/${runner!.id}/delete`, cookies: bob.cookies })

    expect((await app.inject({ url: '/runners', cookies: bob.cookies })).body).not.toContain(name)
    expect(await app.runnerRegistry.verify(token!)).toBeNull()
  })
})
