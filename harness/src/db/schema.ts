import { sql } from 'drizzle-orm'
import {
  boolean,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core'

import type { SessionState } from '../services/chromium/session.ts'

export const users = pgTable('users', {
  id: uuid('id').primaryKey().defaultRandom(),
  email: text('email').notNull().unique(),
  passwordHash: text('password_hash').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
})

export const apiTokens = pgTable('api_tokens', {
  id: uuid('id').primaryKey().defaultRandom(),
  userId: uuid('user_id')
    .notNull()
    .references(() => users.id, { onDelete: 'cascade' }),
  name: text('name').notNull(),
  tokenHash: text('token_hash').notNull().unique(),
  tokenStart: text('token_start').notNull(),
  expiresAt: timestamp('expires_at', { withTimezone: true }),
  lastUsedAt: timestamp('last_used_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
})

export const workspaces = pgTable('workspaces', {
  id: uuid('id').primaryKey().defaultRandom(),
  name: text('name').notNull().unique(),
  // limited in code only, so a new status needs no migration
  status: text('status', { enum: ['starting', 'running', 'stopped'] })
    .notNull()
    .default('stopped'),
  defaultEnv: jsonb('default_env').$type<Record<string, string>>().notNull().default({}),
  network: jsonb('network').$type<{ allow?: string[]; deny?: string[] }>().notNull().default({}),
  launchOptions: jsonb('launch_options').$type<{
    command: string
    port: number
    env: Record<string, string>
  }>(),
  userId: uuid('user_id')
    .notNull()
    .references(() => users.id, { onDelete: 'restrict' }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
})

export const sandboxActivities = pgTable(
  'sandbox_activities',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    kind: text('kind', { enum: ['launch', 'exec'] }).notNull(),
    command: text('command').notNull(),
    status: text('status', { enum: ['succeeded', 'failed'] }).notNull(),
    exitCode: integer('exit_code'),
    output: text('output').notNull().default(''),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  table => [index('sandbox_activities_workspace_created_idx').on(table.workspaceId, table.createdAt)]
)

export const workers = pgTable('workers', {
  hostname: text('hostname').primaryKey(),
  address: text('address').notNull(),
  registeredAt: timestamp('registered_at', { withTimezone: true }).notNull().defaultNow(),
})

export const browsers = pgTable('browsers', {
  id: uuid('id').primaryKey().defaultRandom(),
  workspaceId: uuid('workspace_id').references(() => workspaces.id, { onDelete: 'cascade' }),
  record: boolean('record').notNull().default(false),
  status: text('status', { enum: ['alive', 'closed'] })
    .notNull()
    .default('alive'),
  url: text('url'),
  storageState: jsonb('storage_state').$type<NonNullable<SessionState['storageState']>>(),
  userId: uuid('user_id')
    .notNull()
    .references(() => users.id, { onDelete: 'restrict' }),
  lastUsedAt: timestamp('last_used_at', { withTimezone: true }).notNull().defaultNow(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
})

export const browserActivities = pgTable(
  'browser_activities',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    browserId: uuid('browser_id')
      .notNull()
      .references(() => browsers.id, { onDelete: 'cascade' }),
    kind: text('kind', { enum: ['navigate', 'read', 'click', 'type', 'screenshot', 'run'] }).notNull(),
    command: text('command').notNull(),
    status: text('status', { enum: ['succeeded', 'failed'] }).notNull(),
    output: text('output').notNull().default(''),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  table => [index('browser_activities_browser_created_idx').on(table.browserId, table.createdAt)]
)

export const runners = pgTable(
  'runners',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    group: text('group').notNull(),
    name: text('name').notNull(),
    tokenHash: text('token_hash').notNull().unique(),
    tokenStart: text('token_start').notNull(),
    hostname: text('hostname'),
    slots: integer('slots'),
    bases: jsonb('bases')
      .$type<
        {
          base: string
          version: string | null
          ready: boolean
          reason?: string
          models: { id: string; default: boolean }[]
        }[]
      >()
      .notNull()
      .default([]),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'restrict' }),
    lastSeenAt: timestamp('last_seen_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  table => [unique('runners_group_name_unique').on(table.group, table.name)]
)

export const uhpHarnesses = pgTable(
  'uhp_harnesses',
  {
    id: text('id').primaryKey(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    base: text('base').notNull(),
    runnerGroup: text('runner_group').notNull(),
    defaultModel: text('default_model'),
    systemPrompt: text('system_prompt').notNull().default(''),
    // each header value and auth is encrypted with DATA_ENCRYPTION_KEY
    mcpServers: jsonb('mcp_servers')
      .$type<
        {
          name: string
          url: string
          transport?: 'http' | 'sse'
          enabled?: boolean
          headers?: Record<string, string>
          auth?: string
        }[]
      >()
      .notNull()
      .default([]),
    skills: jsonb('skills')
      .$type<{ name: string; enabled?: boolean; files: { path: string; content?: string; content_b64?: string }[] }[]>()
      .notNull()
      .default([]),
    disabledTools: jsonb('disabled_tools').$type<string[]>().notNull().default([]),
    maxStep: integer('max_step'),
    timeoutSeconds: integer('timeout_seconds'),
    deletedAt: timestamp('deleted_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  table => [index('uhp_harnesses_user_created_idx').on(table.userId, table.createdAt)]
)

export const uhpSessions = pgTable('uhp_sessions', {
  id: text('id').primaryKey(),
  userId: uuid('user_id')
    .notNull()
    .references(() => users.id, { onDelete: 'cascade' }),
  harnessId: text('harness_id')
    .notNull()
    .references(() => uhpHarnesses.id),
  runnerId: uuid('runner_id').references(() => runners.id, { onDelete: 'set null' }),
  nativeRef: text('native_ref'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
})

export const uhpResponses = pgTable(
  'uhp_responses',
  {
    id: text('id').primaryKey(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    sessionId: text('session_id')
      .notNull()
      .references(() => uhpSessions.id, { onDelete: 'cascade' }),
    previousResponseId: text('previous_response_id'),
    status: text('status').$type<'in_progress' | 'completed' | 'failed' | 'incomplete' | 'cancelled'>().notNull(),
    model: text('model').notNull(),
    input: jsonb('input').$type<Record<string, unknown>[]>().notNull(),
    instructions: text('instructions'),
    output: jsonb('output').$type<Record<string, unknown>[]>().notNull().default([]),
    error: jsonb('error').$type<{
      type: string
      code: string
      message: string
      param?: string | null
      detail?: Record<string, unknown> | null
    }>(),
    incompleteDetails: jsonb('incomplete_details').$type<{ reason: string }>(),
    usage: jsonb('usage').$type<{ input_tokens: number; output_tokens: number; total_tokens: number }>(),
    metadata: jsonb('metadata').$type<Record<string, unknown>>().notNull().default({}),
    runnerId: uuid('runner_id').references(() => runners.id, { onDelete: 'set null' }),
    maxStep: integer('max_step'),
    timeoutSeconds: integer('timeout_seconds'),
    lastSequence: integer('last_sequence'),
    idempotencyKey: text('idempotency_key'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    completedAt: timestamp('completed_at', { withTimezone: true }),
    deletedAt: timestamp('deleted_at', { withTimezone: true }),
  },
  table => [
    index('uhp_responses_session_created_idx').on(table.sessionId, table.createdAt),
    uniqueIndex('uhp_responses_user_idempotency_key_idx').on(table.userId, table.idempotencyKey),
    // one in_progress response a session
    uniqueIndex('uhp_responses_running_session_idx')
      .on(table.sessionId)
      .where(sql`${table.status} = 'in_progress'`),
  ]
)
