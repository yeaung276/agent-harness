import { and, desc, eq, isNull, sql } from 'drizzle-orm'
import type { Redis } from 'ioredis'

import { runners, uhpHarnesses, users, workspaces } from '../../db/schema.ts'
import type { Db } from '../../db/type.ts'
import { logger } from '../../logger.ts'
import { UhpError } from '../http-error.ts'
import { presenceKey } from '../uhp-runners/utils/runners.utils.ts'
import { decrypt, encrypt } from '../workspaces/crypto.ts'
import { invalid, newHarnessId, notFound } from './utils/uhp-harnesses.utils.ts'

const log = logger('uhp-harnesses')

const BASE_LABELS: Record<string, string> = { 'claude-code': 'Claude Code', codex: 'Codex' }
const FIELDS = new Set([
  'id',
  'object',
  'name',
  'base',
  'baseLabel',
  'runnerGroup',
  'defaultModel',
  'default_model',
  'systemPrompt',
  'mcpServers',
  'skills',
  'plugins',
  'disabledTools',
  'maxStep',
  'timeoutSeconds',
  'createdAt',
])
const NOT_IN_MCP_NAME = /[^A-Za-z0-9_]+/g
const NOT_IN_SKILL_FOLDER = /[^A-Za-z0-9_-]+/g
const SANDBOX_URL =
  /^http:\/\/localhost\/sandboxes\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/mcp$/

type Row = typeof uhpHarnesses.$inferSelect

export type HarnessInput = {
  name: string
  base: string
  runnerGroup: string
  defaultModel?: string | null
  default_model?: string | null
  systemPrompt?: string
  mcpServers?: Row['mcpServers']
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
}: {
  db: Db
  redis: Redis
  dataEncryptionKey: string
}) => {
  // the columns of a create or replace body, or a 422 for the first rule it breaks
  const columnsOf = async (body: HarnessInput) => {
    const field = Object.keys(body).find(key => !FIELDS.has(key))
    if (field) throw invalid(field, `A harness has no field '${field}'.`)
    if (!(body.base in BASE_LABELS))
      throw new UhpError(422, 'unsupported_base', `This server has no base '${body.base}'.`, 'base')
    if (body.plugins?.length) throw invalid('plugins', 'This server does not install plugins.')

    const mcpServers = body.mcpServers ?? []
    const serverNames = new Set<string>()
    for (const [i, server] of mcpServers.entries()) {
      const cliName = server.name.replace(NOT_IN_MCP_NAME, '_').replace(/^_+|_+$/g, '') || 'mcp'
      if (serverNames.has(cliName))
        throw invalid(
          `mcpServers.${i}.name`,
          `'${server.name}' is the same server as another to the agent: '${cliName}'.`
        )
      serverNames.add(cliName)
      if (server.transport === 'sse' && body.base === 'codex')
        throw new UhpError(
          422,
          'unsupported_transport',
          'Codex runs MCP servers over streamable HTTP, not SSE.',
          `mcpServers.${i}.transport`,
          { transport: 'sse', base: 'codex' }
        )
      if (server.name !== 'sandbox') continue

      const workspaceId = SANDBOX_URL.exec(server.url)?.[1]
      if (!workspaceId)
        throw invalid(`mcpServers.${i}.url`, 'The sandbox url is http://localhost/sandboxes/<workspace id>/mcp.')
      const [workspace] = await db.select({ id: workspaces.id }).from(workspaces).where(eq(workspaces.id, workspaceId))
      if (!workspace)
        throw new UhpError(422, 'ch_sandbox_not_found', `No sandbox with id '${workspaceId}'.`, `mcpServers.${i}.url`)
    }

    const skills = body.skills ?? []
    if (skills.length && !mcpServers.some(server => server.name === 'sandbox'))
      throw invalid('skills', 'Skills are written into the sandbox, so they need the sandbox MCP server.')
    const skillFolders = new Set<string>()
    for (const [i, skill] of skills.entries()) {
      const folder = skill.name.replace(NOT_IN_SKILL_FOLDER, '-').replace(/^[-_]+|[-_]+$/g, '') || 'skill'
      if (skillFolders.has(folder))
        throw invalid(`skills.${i}.name`, `'${skill.name}' would share the folder '${folder}' with another skill.`)
      skillFolders.add(folder)
      if (!skill.files.some(file => file.path === 'SKILL.md'))
        throw invalid(`skills.${i}.files`, `Skill '${skill.name}' has no SKILL.md.`)
      skill.files.forEach((file, j) => {
        if (file.path.split('/').some(part => part === '' || part === '.' || part === '..'))
          throw invalid(
            `skills.${i}.files.${j}.path`,
            "A skill file's path is relative and stays in the skill's folder."
          )
        if ((file.content === undefined) === (file.content_b64 === undefined))
          throw invalid(`skills.${i}.files.${j}`, 'A skill file has either content or content_b64.')
      })
    }

    const defaultModel = body.defaultModel ?? body.default_model ?? null
    if (defaultModel !== null) {
      const group = await db.select({ bases: runners.bases }).from(runners).where(eq(runners.group, body.runnerGroup))
      const offered = group.some(runner =>
        runner.bases.some(base => base.base === body.base && base.models.some(model => model.id === defaultModel))
      )
      if (!offered)
        throw new UhpError(
          422,
          'model_not_available',
          `No runner in group '${body.runnerGroup}' offers '${defaultModel}' for ${body.base}.`,
          'defaultModel'
        )
    }

    return {
      name: body.name,
      base: body.base,
      runnerGroup: body.runnerGroup,
      defaultModel,
      systemPrompt: body.systemPrompt ?? '',
      mcpServers: mcpServers.map(server => ({
        ...server,
        headers:
          server.headers &&
          Object.fromEntries(
            Object.entries(server.headers).map(([key, value]) => [key, encrypt(dataEncryptionKey, value)])
          ),
        auth: server.auth && encrypt(dataEncryptionKey, server.auth),
      })),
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
      const [row] = await db
        .insert(uhpHarnesses)
        .values({ id: newHarnessId(), userId, ...columns })
        .returning()
      log.info({ harnessId: row!.id, userId, base: row!.base, runnerGroup: row!.runnerGroup }, 'harness created')

      return toHarness(row!)
    },

    replace: async (id: string, body: HarnessInput) => {
      const { base } = await getOrThrow(id)
      const columns = await columnsOf(body)
      if (columns.base !== base) throw invalid('base', `This harness's base stays '${base}'.`)

      const [row] = await db
        .update(uhpHarnesses)
        .set({ ...columns, updatedAt: sql`now()` })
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
