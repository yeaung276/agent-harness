import { randomBytes } from 'node:crypto'

import { and, desc, eq, isNull, sql } from 'drizzle-orm'
import type { Redis } from 'ioredis'

import { runners, uhpHarnesses, users } from '../../db/schema.ts'
import type { Db } from '../../db/type.ts'
import { logger } from '../../logger.ts'
import { HttpError } from '../http-error.ts'
import { presenceKey } from '../uhp-runners/utils/runners.utils.ts'
import { decrypt } from '../workspaces/crypto.ts'
import type { createWorkspaceService } from '../workspaces/index.ts'
import {
  assertBase,
  assertHarnessFields,
  assertMcpServers,
  assertModelOffered,
  assertNoPlugins,
  assertSkills,
  BASE_LABELS,
  encryptMcpServers,
  invalid,
  isHostedSandbox,
  type McpServerInput,
  newHarnessId,
  notFound,
  sandboxUrlOf,
} from './utils/uhp-harnesses.utils.ts'

const log = logger('uhp-harnesses')

type Row = typeof uhpHarnesses.$inferSelect

export type HarnessInput = {
  name: string
  base: string
  runnerGroup: string
  defaultModel?: string | null
  default_model?: string | null
  systemPrompt?: string
  mcpServers?: McpServerInput[]
  skills?: Row['skills']
  plugins?: unknown[]
  disabledTools?: string[]
  maxStep?: number | null
  timeoutSeconds?: number | null
}

export const createUhpHarnessService = ({
  db,
  redis,
  dataEncryptionKey,
  workspaceService,
  publicUrl,
}: {
  db: Db
  redis: Redis
  dataEncryptionKey: string
  workspaceService: ReturnType<typeof createWorkspaceService>
  publicUrl: string
}) => {
  const syncHostedSandbox = async (
    mcpServers: McpServerInput[],
    existing: McpServerInput[],
    { userId }: { userId: string }
  ) => {
    const hosted = mcpServers.find(server => isHostedSandbox(publicUrl, server))
    const existingHosted = existing.find(server => isHostedSandbox(publicUrl, server))

    if (!hosted && existingHosted)
      await workspaceService.delete(existingHosted.url!.slice(sandboxUrlOf(publicUrl, '').length)).catch(err => {
        if (!(err instanceof HttpError && err.status === 404)) throw err
      })

    const url = hosted
      ? (existingHosted?.url ??
        sandboxUrlOf(
          publicUrl,
          (await workspaceService.create(userId, `sandbox-${randomBytes(4).toString('hex')}`)).id
        ))
      : ''
    return mcpServers.map(server => ({ ...server, url: server === hosted ? url : server.url! }))
  }

  // the columns of a create or replace body, or a 422 for the first rule it breaks
  const columnsOf = async (body: HarnessInput) => {
    assertHarnessFields(body)
    assertBase(body.base)
    assertNoPlugins(body.plugins)
    const mcpServers = body.mcpServers ?? []
    assertMcpServers(mcpServers, body.base)
    const skills = body.skills ?? []
    assertSkills(skills)

    const defaultModel = body.defaultModel ?? body.default_model ?? null
    if (defaultModel !== null) {
      const group = await db.select({ bases: runners.bases }).from(runners).where(eq(runners.group, body.runnerGroup))
      assertModelOffered(group, { base: body.base, runnerGroup: body.runnerGroup, model: defaultModel })
    }

    return {
      name: body.name,
      base: body.base,
      runnerGroup: body.runnerGroup,
      defaultModel,
      systemPrompt: body.systemPrompt ?? '',
      mcpServers: encryptMcpServers(mcpServers, dataEncryptionKey),
      skills,
      disabledTools: body.disabledTools ?? [],
      maxStep: body.maxStep ?? null,
      timeoutSeconds: body.timeoutSeconds ?? null,
    }
  }

  const getOrThrow = async (id: string) => {
    const [row] = await db
      .select()
      .from(uhpHarnesses)
      .where(and(eq(uhpHarnesses.id, id), isNull(uhpHarnesses.deletedAt)))
    if (!row) throw notFound(id)
    return row
  }

  const toHarness = (row: Row) => ({
    id: row.id,
    object: 'harness',
    name: row.name,
    base: row.base,
    baseLabel: BASE_LABELS[row.base],
    runnerGroup: row.runnerGroup,
    defaultModel: row.defaultModel ?? undefined,
    systemPrompt: row.systemPrompt,
    mcpServers: row.mcpServers.map(server => ({
      ...server,
      headers:
        server.headers &&
        Object.fromEntries(
          Object.entries(server.headers).map(([key, value]) => [key, decrypt(dataEncryptionKey, value)])
        ),
      auth: server.auth && decrypt(dataEncryptionKey, server.auth),
    })),
    skills: row.skills,
    plugins: [],
    disabledTools: row.disabledTools,
    maxStep: row.maxStep,
    timeoutSeconds: row.timeoutSeconds,
    createdAt: row.createdAt.getTime(),
  })

  return {
    // the harnesses that are not retired, newest first, one page at a time
    list: async ({ limit, offset }: { limit: number; offset: number }) => {
      const [items, total] = await Promise.all([
        db
          .select({
            id: uhpHarnesses.id,
            name: uhpHarnesses.name,
            base: uhpHarnesses.base,
            runnerGroup: uhpHarnesses.runnerGroup,
            defaultModel: uhpHarnesses.defaultModel,
            mcpServerNames: sql<string[]>`array(select jsonb_array_elements(${uhpHarnesses.mcpServers})->>'name')`,
            skillNames: sql<string[]>`array(select jsonb_array_elements(${uhpHarnesses.skills})->>'name')`,
            disabledTools: uhpHarnesses.disabledTools,
            createdBy: users.email,
            createdAt: uhpHarnesses.createdAt,
          })
          .from(uhpHarnesses)
          .innerJoin(users, eq(users.id, uhpHarnesses.userId))
          .where(isNull(uhpHarnesses.deletedAt))
          .orderBy(desc(uhpHarnesses.createdAt), desc(uhpHarnesses.id))
          .limit(limit)
          .offset(offset),
        db.$count(uhpHarnesses, isNull(uhpHarnesses.deletedAt)),
      ])
      return { items, total }
    },

    get: async (id: string) => toHarness(await getOrThrow(id)),

    create: async (userId: string, body: HarnessInput) => {
      const columns = await columnsOf(body)
      const mcpServers = await syncHostedSandbox(columns.mcpServers, [], { userId })
      const [row] = await db
        .insert(uhpHarnesses)
        .values({ id: newHarnessId(), userId, ...columns, mcpServers })
        .returning()
      log.info({ harnessId: row!.id, userId, base: row!.base, runnerGroup: row!.runnerGroup }, 'harness created')

      return toHarness(row!)
    },

    replace: async (id: string, body: HarnessInput) => {
      const existing = await getOrThrow(id)
      const columns = await columnsOf(body)
      if (columns.base !== existing.base) throw invalid('base', `This harness's base stays '${existing.base}'.`)
      const mcpServers = await syncHostedSandbox(columns.mcpServers, existing.mcpServers, { userId: existing.userId })

      const [row] = await db
        .update(uhpHarnesses)
        .set({ ...columns, mcpServers, updatedAt: sql`now()` })
        .where(and(eq(uhpHarnesses.id, id), isNull(uhpHarnesses.deletedAt)))
        .returning()
      if (!row) throw notFound(id)
      log.info({ harnessId: id, runnerGroup: row.runnerGroup }, 'harness changed')

      return toHarness(row)
    },

    retire: async (id: string) => {
      const [row] = await db
        .update(uhpHarnesses)
        .set({ deletedAt: sql`now()` })
        .where(and(eq(uhpHarnesses.id, id), isNull(uhpHarnesses.deletedAt)))
        .returning({ id: uhpHarnesses.id })
      if (!row) throw notFound(id)
      log.info({ harnessId: id }, 'harness retired')
    },

    models: async (id: string) => {
      const harness = await getOrThrow(id)

      const group = await db
        .select({ id: runners.id, bases: runners.bases })
        .from(runners)
        .where(eq(runners.group, harness.runnerGroup))

      const live = await Promise.all(group.map(runner => redis.exists(presenceKey(runner.id))))

      const available = new Map<string, boolean>()
      group.forEach((runner, i) => {
        const base = runner.bases.find(entry => entry.base === harness.base)
        if (!base) return
        for (const model of base.models)
          available.set(model.id, available.get(model.id) === true || (live[i] === 1 && base.ready))
      })

      return {
        harness_id: harness.id,
        default: harness.defaultModel ?? undefined,
        fallback: harness.defaultModel ?? undefined,
        models: Array.from(available, ([model, isAvailable]) => ({
          id: model,
          available: isAvailable,
          default: model === harness.defaultModel,
        })),
      }
    },
  }
}
