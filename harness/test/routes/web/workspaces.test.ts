import { afterAll, describe, expect, test } from 'bun:test'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import { eq } from 'drizzle-orm'
import { strToU8, zipSync } from 'fflate'

import { loadConfig } from '../../../src/config.ts'
import { sandboxActivities, users, workspaces } from '../../../src/db/schema.ts'
import { createPlacementService } from '../../../src/services/placement/index.ts'
import { decrypt } from '../../../src/services/workspaces/crypto.ts'
import { buildTestApp } from '../../test-app.ts'

const dir = await mkdtemp(join(tmpdir(), 'workspaces-'))
const depsDir = await mkdtemp(join(tmpdir(), 'deps-'))
const app = await buildTestApp(
  loadConfig({
    ...process.env,
    NODE_ENV: 'test',
    LOG_LEVEL: 'silent',
    WORKSPACES_DIR: dir,
    SANDBOX_DEPS_ROOT: depsDir,
  })
)

const sent: { worker: string; path: string; body: Record<string, unknown> }[] = []

// the worker's internal API, as the server reaches it over mTLS
app.decorate('workerRegistry', {
  call: async (worker: string, path: string, init: RequestInit) => {
    sent.push({ worker, path, body: JSON.parse(String(init.body)) })
    return Response.json({ lines: ['listening on 3000'] })
  },
} as never)

afterAll(async () => {
  await app.close()
  await rm(dir, { recursive: true })
  await rm(depsDir, { recursive: true })
})

const form = { 'content-type': 'application/x-www-form-urlencoded' }

// a new user, logged in
const signIn = async () => {
  const email = `${crypto.randomUUID()}@example.com`
  const [user] = await app.db
    .insert(users)
    .values({ email, passwordHash: await Bun.password.hash('secret-password', 'argon2id') })
    .returning({ id: users.id })
  const res = await app.inject({
    method: 'POST',
    url: '/login',
    headers: form,
    payload: new URLSearchParams({ email, password: 'secret-password' }).toString(),
  })
  return { email, cookies: { sid: res.cookies.find(cookie => cookie.name === 'sid')!.value } }
}

const createWorkspace = (
  cookies: { sid: string },
  name: string,
  zip?: Uint8Array,
  defaultEnv?: Record<string, string>,
  network?: { allow: string; deny: string }
) => {
  const payload = new FormData()
  payload.append('name', name)
  if (zip) payload.append('file', new File([zip as Uint8Array<ArrayBuffer>], 'site.zip'))
  if (defaultEnv) payload.append('defaultEnv', JSON.stringify(defaultEnv))
  if (network) for (const [key, value] of Object.entries(network)) payload.append(key, value)
  return app.inject({ method: 'POST', url: '/workspaces', cookies, payload })
}

const storedNetwork = async (name: string) => {
  const [row] = await app.db.select({ network: workspaces.network }).from(workspaces).where(eq(workspaces.name, name))
  return row!.network
}

const storedEnv = async (name: string) => {
  const [row] = await app.db
    .select({ defaultEnv: workspaces.defaultEnv })
    .from(workspaces)
    .where(eq(workspaces.name, name))
  return Object.fromEntries(
    Object.entries(row!.defaultEnv).map(([key, value]) => [key, decrypt(app.config.DATA_ENCRYPTION_KEY, value)])
  )
}

const uniqueName = () => `ws-${crypto.randomUUID().slice(0, 8)}`

const workspaceWithFiles = async (cookies: { sid: string }, files: Record<string, string>) => {
  const name = uniqueName()
  await createWorkspace(cookies, name)
  const [row] = await app.db.select({ id: workspaces.id }).from(workspaces).where(eq(workspaces.name, name))
  for (const [path, content] of Object.entries(files)) {
    await mkdir(dirname(join(dir, row!.id, path)), { recursive: true })
    await writeFile(join(dir, row!.id, path), content)
  }
  return { id: row!.id, name }
}

describe('workspaces page', () => {
  test('a workspace created on the page shows up for everyone, with who created it', async () => {
    const alice = await signIn()
    const bob = await signIn()
    const name = uniqueName()

    const res = await createWorkspace(alice.cookies, name)
    expect(res.statusCode).toBe(302)

    const list = await app.inject({ url: '/workspaces', cookies: bob.cookies })
    expect(list.body).toContain(name)
    expect(list.body).toContain(alice.email)
  })

  test("anyone can delete anyone's workspace, and its folder and installed deps go", async () => {
    const alice = await signIn()
    const bob = await signIn()
    const name = uniqueName()
    await createWorkspace(alice.cookies, name)
    const [row] = await app.db.select({ id: workspaces.id }).from(workspaces).where(eq(workspaces.name, name))
    await mkdir(join(depsDir, row!.id, 'node_modules', 'react'), { recursive: true })

    const res = await app.inject({ method: 'POST', url: `/workspaces/${row!.id}/delete`, cookies: bob.cookies })
    expect(res.statusCode).toBe(302)

    const list = await app.inject({ url: '/workspaces', cookies: bob.cookies })
    expect(list.body).not.toContain(name)
    expect(existsSync(join(dir, row!.id))).toBe(false)
    for (let i = 0; i < 100 && existsSync(join(depsDir, row!.id)); i++) await Bun.sleep(10)
    expect(existsSync(join(depsDir, row!.id))).toBe(false)
  })

  test('deleting a workspace that is already gone just reloads the list', async () => {
    const { cookies } = await signIn()

    const res = await app.inject({ method: 'POST', url: `/workspaces/${crypto.randomUUID()}/delete`, cookies })

    expect(res.statusCode).toBe(302)
    expect(res.headers.location).toBe('/workspaces')
  })

  test('a taken name is shown as an error', async () => {
    const { cookies } = await signIn()
    const name = uniqueName()
    await createWorkspace(cookies, name)

    const res = await createWorkspace(cookies, name)

    expect(res.statusCode).toBe(409)
    expect(res.body).toContain('A workspace already has this name')
  })

  test('a workspace created with a zip has its files', async () => {
    const { cookies } = await signIn()
    const name = uniqueName()

    const res = await createWorkspace(cookies, name, zipSync({ 'index.html': strToU8('<h1>hi</h1>') }))
    expect(res.statusCode).toBe(302)

    const [row] = await app.db.select({ id: workspaces.id }).from(workspaces).where(eq(workspaces.name, name))
    const file = join(dir, row!.id, 'index.html')
    for (let i = 0; i < 100 && !existsSync(file); i++) await Bun.sleep(10)
    expect(await readFile(file, 'utf8')).toBe('<h1>hi</h1>')
  })

  test('a bad name is shown as an error, and kept in the box to fix', async () => {
    const { cookies } = await signIn()

    const res = await createWorkspace(cookies, 'My App')

    expect(res.statusCode).toBe(400)
    expect(res.body).toContain('Use 1–63 lowercase letters')
    expect(res.body).toContain('value="My App"')
  })

  test('a workspace created with environment variables stores them', async () => {
    const { cookies } = await signIn()
    const name = uniqueName()

    const res = await createWorkspace(cookies, name, undefined, { API_KEY: 'secret-value' })

    expect(res.statusCode).toBe(302)
    expect(await storedEnv(name)).toEqual({ API_KEY: 'secret-value' })
  })

  test('editing adds, replaces and removes environment variables, and keeps the rest', async () => {
    const { cookies } = await signIn()
    const name = uniqueName()
    await createWorkspace(cookies, name, undefined, { KEEP: 'a', REPLACE: 'b', REMOVE: 'x' })
    const [row] = await app.db.select({ id: workspaces.id }).from(workspaces).where(eq(workspaces.name, name))

    const res = await app.inject({
      method: 'POST',
      url: `/workspaces/${row!.id}/edit`,
      cookies,
      headers: form,
      payload: new URLSearchParams({ defaultEnv: JSON.stringify({ REPLACE: 'c', ADD: 'd', REMOVE: null }) }).toString(),
    })

    expect(res.statusCode).toBe(302)
    expect(await storedEnv(name)).toEqual({ KEEP: 'a', REPLACE: 'c', ADD: 'd' })
  })

  test('a workspace created with allow and deny hosts stores them, one per line', async () => {
    const { cookies } = await signIn()
    const name = uniqueName()

    const res = await createWorkspace(cookies, name, undefined, undefined, {
      allow: 'api.example.com\r\n *.npmjs.org \r\n\r\n',
      deny: '*',
    })

    expect(res.statusCode).toBe(302)
    expect(await storedNetwork(name)).toEqual({ allow: ['api.example.com', '*.npmjs.org'], deny: ['*'] })
  })

  test('a refused name keeps the allow and deny hosts typed', async () => {
    const { cookies } = await signIn()

    const res = await createWorkspace(cookies, 'My App', undefined, undefined, { allow: 'api.example.com', deny: '*' })

    expect(res.statusCode).toBe(400)
    expect(res.body).toContain('>api.example.com</textarea>')
  })

  test('editing replaces the allow and deny hosts and keeps the environment variables, and empty boxes clear them', async () => {
    const { cookies } = await signIn()
    const name = uniqueName()
    await createWorkspace(cookies, name, undefined, { KEEP: 'a' }, { allow: 'old.example.com', deny: '*' })
    const [row] = await app.db.select({ id: workspaces.id }).from(workspaces).where(eq(workspaces.name, name))
    const edit = (fields: Record<string, string>) =>
      app.inject({
        method: 'POST',
        url: `/workspaces/${row!.id}/edit`,
        cookies,
        headers: form,
        payload: new URLSearchParams({ defaultEnv: '{}', ...fields }).toString(),
      })

    expect((await edit({ allow: 'new.example.com\n*.npmjs.org', deny: '*' })).statusCode).toBe(302)
    expect(await storedNetwork(name)).toEqual({ allow: ['new.example.com', '*.npmjs.org'], deny: ['*'] })
    expect(await storedEnv(name)).toEqual({ KEEP: 'a' })

    expect((await edit({ allow: '', deny: '' })).statusCode).toBe(302)
    expect(await storedNetwork(name)).toEqual({ allow: [], deny: [] })
  })

  test("the edit button carries the workspace's network for the dialog", async () => {
    const { cookies } = await signIn()
    const name = uniqueName()
    await createWorkspace(cookies, name, undefined, undefined, { allow: 'api.example.com', deny: '*' })

    const res = await app.inject({ url: '/workspaces', cookies })

    const attribute = res.body.match(new RegExp(`data-name="${name}" data-keys="[^"]*" data-network="([^"]*)"`))![1]!
    expect(JSON.parse(attribute.replaceAll('&quot;', '"'))).toEqual({ allow: ['api.example.com'], deny: ['*'] })
  })
})

describe('workspace page', () => {
  test('a workspace in the list links to its page', async () => {
    const { cookies } = await signIn()
    const { id, name } = await workspaceWithFiles(cookies, {})

    const list = await app.inject({ url: '/workspaces', cookies })
    expect(list.body).toContain(`href="/workspaces/${id}"`)

    const page = await app.inject({ url: `/workspaces/${id}`, cookies })
    expect(page.statusCode).toBe(200)
    expect(page.body).toContain(name)
  })

  test('the tree lists one folder at a time, folders first', async () => {
    const { cookies } = await signIn()
    const { id } = await workspaceWithFiles(cookies, {
      'index.html': '<h1>hi</h1>',
      'src/app.ts': 'export {}',
      'src/lib/util.ts': '',
    })

    const root = await app.inject({ url: `/workspaces/${id}/tree`, cookies })
    expect(root.json()).toMatchObject([
      { name: 'src', path: 'src/', type: 'directory' },
      { name: 'index.html', path: 'index.html', type: 'file', size: 11 },
    ])

    const src = await app.inject({ url: `/workspaces/${id}/tree?path=src`, cookies })
    expect(src.json()).toMatchObject([
      { name: 'lib', path: 'src/lib/', type: 'directory' },
      { name: 'app.ts', path: 'src/app.ts', type: 'file' },
    ])
  })

  test('the tree leaves out ignored folders and .env files, but shows .env.example', async () => {
    const { cookies } = await signIn()
    const { id } = await workspaceWithFiles(cookies, {
      'index.html': '',
      '.env': 'SECRET=1',
      '.env.local': 'SECRET=2',
      '.env.example': 'SECRET=',
      'node_modules/pkg/index.js': '',
      '.git/HEAD': '',
    })

    const res = await app.inject({ url: `/workspaces/${id}/tree`, cookies })

    expect(res.json().map((entry: { path: string }) => entry.path)).toEqual(['.env.example', 'index.html'])
  })

  test('a file comes back as it is, sandboxed', async () => {
    const { cookies } = await signIn()
    const { id } = await workspaceWithFiles(cookies, { 'src/app.ts': 'export {}' })

    const res = await app.inject({ url: `/workspaces/${id}/files/src/app.ts`, cookies })

    expect(res.statusCode).toBe(200)
    expect(res.body).toBe('export {}')
    expect(res.headers['content-security-policy']).toBe('sandbox')
  })

  test('nothing outside the workspace can be listed or read, even through a link', async () => {
    const { cookies } = await signIn()
    const { id } = await workspaceWithFiles(cookies, {})
    await writeFile(join(dir, 'secret.txt'), 'secret')
    await symlink(join(dir, 'secret.txt'), join(dir, id, 'secret.txt'))

    const up = await app.inject({ url: `/workspaces/${id}/tree?path=..`, cookies })
    const link = await app.inject({ url: `/workspaces/${id}/files/secret.txt`, cookies })

    expect(up.statusCode).toBe(404)
    expect(link.statusCode).toBe(404)
  })

  test('the page has files, sandbox activity and launch logs tabs, with files open', async () => {
    const { cookies } = await signIn()
    const { id } = await workspaceWithFiles(cookies, {})

    const page = await app.inject({ url: `/workspaces/${id}`, cookies })

    for (const view of ['files', 'activity', 'logs']) expect(page.body).toContain(`data-view="${view}"`)
    expect(page.body).toContain('Sandbox activity')
    expect(page.body).toContain('Launch logs')
    expect(page.body).toContain('data-view="files" aria-selected="true"')
    for (const panel of ['activity', 'logs']) expect(page.body).toContain(`data-panel="${panel}" hidden`)
    expect(page.body).not.toContain('data-view="browsers"')
  })

  test('sandbox activity lists launches and execs newest first, 20 to a page, and goes with the workspace', async () => {
    const { cookies } = await signIn()
    const { id } = await workspaceWithFiles(cookies, {})
    await app.db.insert(sandboxActivities).values(
      Array.from({ length: 25 }, (_, index) => ({
        workspaceId: id,
        kind: index % 2 ? ('launch' as const) : ('exec' as const),
        command: `command ${index + 1}`,
        status: 'succeeded' as const,
        exitCode: 0,
        output: `output ${index + 1}`,
        createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, index)),
      }))
    )

    const first = (await app.inject({ url: `/workspaces/${id}/activities`, cookies })).json()
    const second = (await app.inject({ url: `/workspaces/${id}/activities?page=2`, cookies })).json()

    expect(first.items).toHaveLength(20)
    expect(first.items[0]).toMatchObject({
      kind: 'exec',
      command: 'command 25',
      status: 'succeeded',
      exitCode: 0,
      output: 'output 25',
    })
    expect(first.pagination).toEqual({ from: 1, to: 20, total: 25, prev: null, next: 2 })
    expect(second.items.map((item: { command: string }) => item.command)).toEqual([
      'command 5',
      'command 4',
      'command 3',
      'command 2',
      'command 1',
    ])
    expect(second.pagination).toEqual({ from: 21, to: 25, total: 25, prev: 1, next: null })

    await app.inject({ method: 'POST', url: `/workspaces/${id}/delete`, cookies })
    expect(await app.db.$count(sandboxActivities, eq(sandboxActivities.workspaceId, id))).toBe(0)
    expect((await app.inject({ url: `/workspaces/${id}/activities`, cookies })).statusCode).toBe(404)
  })

  test('an activity whose command or output holds a NUL byte is recorded without it', async () => {
    const { cookies } = await signIn()
    const { id } = await workspaceWithFiles(cookies, {})

    await app.services.sandboxActivities.record(id, 'exec', 'printf "a\0b"', {
      status: 'succeeded',
      exitCode: 0,
      output: '\0\x89PNG\0done',
    })

    const { items } = (await app.inject({ url: `/workspaces/${id}/activities`, cookies })).json()
    expect(items[0]).toMatchObject({ command: 'printf "ab"', output: '\x89PNGdone' })
  })

  test('logs are empty with nothing running, and an unknown workspace or a bad tail is refused', async () => {
    const { cookies } = await signIn()
    const { id } = await workspaceWithFiles(cookies, {})

    const logs = await app.inject({ url: `/workspaces/${id}/logs`, cookies })
    const unknown = await app.inject({ url: `/workspaces/${crypto.randomUUID()}/logs`, cookies })
    const badTail = await app.inject({ url: `/workspaces/${id}/logs?tail=0`, cookies })

    expect(logs.json()).toEqual({ lines: [] })
    expect(sent).toEqual([])
    expect(unknown.statusCode).toBe(404)
    expect(badTail.statusCode).toBe(400)
  })

  test('logs of a running workspace come from its launch log in Redis, with the tail asked for, and call no worker', async () => {
    const { cookies } = await signIn()
    const { id } = await workspaceWithFiles(cookies, {})
    // worker-0's stats reporter writes pods:worker-0, and its sandbox manager claims the workspace
    const placement = createPlacementService({
      redis: app.redis,
      workerName: 'worker-0',
      sandboxIdleMs: 15 * 60 * 1000,
      browserIdleMs: 5 * 60 * 1000,
      minFreeMemoryMb: 300,
    })
    await app.redis.hset('pods:worker-0', {
      hostname: 'worker-0',
      address: '10.0.0.1:3000',
      bootId: placement.bootId,
      reportedAt: Date.now(),
      sandboxes: 1,
      sandboxSlots: 50,
      sessions: 0,
    })
    await placement.claimWorkspace(id)
    await app.redis.rpush(`launch-log:${id}`, 'listening on 3000', 'GET / 200', 'GET /about 200')

    const logs = await app.inject({ url: `/workspaces/${id}/logs?tail=2`, cookies })

    expect(logs.json()).toEqual({ lines: ['GET / 200', 'GET /about 200'] })
    expect(sent).toEqual([])
  })
})
