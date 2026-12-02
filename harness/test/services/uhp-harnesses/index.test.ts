import { afterAll, describe, expect, test } from 'bun:test'

import { eq } from 'drizzle-orm'

import { loadConfig } from '../../../src/config.ts'
import { uhpHarnesses, users } from '../../../src/db/schema.ts'
import type { RunnerBase } from '../../../src/services/runners/index.ts'
import { decrypt } from '../../../src/services/workspaces/crypto.ts'
import { buildTestApp } from '../../test-app.ts'

const KEY = '0'.repeat(64)

const app = await buildTestApp(
  loadConfig({
    NODE_ENV: 'test',
    LOG_LEVEL: 'silent',
    DATABASE_URL: 'postgres://unused',
    REDIS_URL: 'redis://unused',
    DATA_ENCRYPTION_KEY: KEY,
  })
)
const harnesses = app.services.uhpHarnesses

const [user] = await app.db
  .insert(users)
  .values({ email: `${crypto.randomUUID()}@example.com`, passwordHash: 'x' })
  .returning({ id: users.id })
const userId = user!.id

afterAll(async () => {
  await app.close()
})

const claude = (models: string[], ready = true): RunnerBase => ({
  base: 'claude-code',
  version: '2.1.261',
  ready,
  models: models.map((id, i) => ({ id, default: i === 0 })),
})

// a runner of the group that last said hello with these bases; live while it holds its uhp:runner key
const addRunner = async (group: string, bases: RunnerBase[], live: boolean) => {
  const token = await app.runnerRegistry.create(userId, group, `runner-${crypto.randomUUID()}`)
  const runner = await app.runnerRegistry.verify(token)
  await app.runnerRegistry.recordHello(runner!.id, { hostname: 'mac', slots: 1, bases })
  if (live) await app.redis.hset(`uhp:runner:${runner!.id}`, { pod: 'server-a', connectionId: 'conn-a' })
}

describe('uhp-harnesses service', () => {
  test('MCP header values and auth are stored encrypted and read back as sent', async () => {
    const server = {
      name: 'linear',
      url: 'https://mcp.linear.app/mcp',
      headers: { 'X-Team': 'web' },
      auth: 'lin_api_secret',
    }

    const harness = await harnesses.create(userId, {
      name: 'Web dev',
      base: 'claude-code',
      runnerGroup: 'macs',
      mcpServers: [server],
    })

    const [row] = await app.db.select().from(uhpHarnesses).where(eq(uhpHarnesses.id, harness.id))
    const stored = row!.mcpServers[0]!
    expect(stored.auth).not.toBe('lin_api_secret')
    expect(decrypt(KEY, stored.auth!)).toBe('lin_api_secret')
    expect(stored.headers!['X-Team']).not.toBe('web')
    expect(decrypt(KEY, stored.headers!['X-Team']!)).toBe('web')
    expect(harness.mcpServers).toEqual([server])
  })

  test("models are the group's for the base, each available while a live runner offers it with the base ready", async () => {
    const group = `macs-${crypto.randomUUID().slice(0, 8)}`
    await addRunner(group, [claude(['sonnet', 'opus'])], true)
    await addRunner(group, [claude(['haiku'])], false)
    await addRunner(group, [claude(['fable'], false)], true)
    await addRunner(group, [{ ...claude(['codex-1']), base: 'codex' }], true)
    await addRunner(`other-${group}`, [claude(['other'])], true)
    const harness = await harnesses.create(userId, {
      name: 'Web dev',
      base: 'claude-code',
      runnerGroup: group,
      defaultModel: 'opus',
    })

    const models = await harnesses.models(harness.id)

    expect(models).toEqual({
      harness_id: harness.id,
      default: 'opus',
      fallback: 'opus',
      models: [
        { id: 'sonnet', available: true, default: false },
        { id: 'opus', available: true, default: true },
        { id: 'haiku', available: false, default: false },
        { id: 'fable', available: false, default: false },
      ],
    })
  })

  test('a model offered by an offline runner and a live one is available', async () => {
    const group = `macs-${crypto.randomUUID().slice(0, 8)}`
    await addRunner(group, [claude(['sonnet'])], false)
    await addRunner(group, [claude(['sonnet'])], true)
    const harness = await harnesses.create(userId, { name: 'Web dev', base: 'claude-code', runnerGroup: group })

    const models = await harnesses.models(harness.id)

    expect(models.models).toEqual([{ id: 'sonnet', available: true, default: false }])
    expect(models.default).toBeUndefined()
  })
})
