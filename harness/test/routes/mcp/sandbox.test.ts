import { afterAll, beforeEach, describe, expect, setSystemTime, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'

import { loadConfig } from '../../../src/config.ts'
import { users } from '../../../src/db/schema.ts'
import { proxy } from '../../../src/plugins/proxy.ts'
import { createTokenService } from '../../../src/services/tokens/index.ts'
import { buildTestApp } from '../../test-app.ts'

type ToolText = { content: { type: string; text: string }[]; isError?: boolean }

const dir = await mkdtemp(join(tmpdir(), 'mcp-sandbox-'))
const config = loadConfig({
  ...process.env,
  NODE_ENV: 'test',
  LOG_LEVEL: 'silent',
  WORKSPACES_DIR: dir,
})
const app = await buildTestApp(config)

// the worker's internal API, as the server reaches it over mTLS
type Sent = { worker: string; path: string; body: Record<string, unknown> }
let sent: Sent[] = []
app.decorate('workerRegistry', {
  call: async (worker: string, path: string, init: RequestInit) => {
    sent.push({ worker, path, body: JSON.parse(String(init.body)) })
    if (path === '/internal/sandbox/exec') return Response.json({ exitCode: 0, output: 'ok', timedOut: false })
    return new Response(null, { status: 204 })
  },
} as never)
await app.register(proxy)
await app.listen({ port: 0, host: '127.0.0.1' })
const origin = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`

const [user] = await app.db
  .insert(users)
  .values({ email: `${crypto.randomUUID()}@example.com`, passwordHash: await Bun.password.hash('secret-password') })
  .returning({ id: users.id })
const apiToken = await app.services.tokens.create(user!.id, { name: 'agent', expiresInDays: null })

afterAll(async () => {
  await app.close()
  await rm(dir, { recursive: true })
})

const newWorkspace = async () =>
  (await app.services.workspaces.create(user!.id, `ws-${crypto.randomUUID().slice(0, 8)}`)).id

// an MCP client of a workspace's sandbox, as Claude Code or another agent connects to it
const connect = async (workspaceId: string, token: string) => {
  const client = new Client({ name: 'agent', version: '1.0.0' })
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${origin}/mcp/sandboxes/${workspaceId}`), {
      requestInit: { headers: { authorization: `Bearer ${token}` } },
    })
  )
  return client
}

const call = async (client: Client, name: string, args: Record<string, unknown> = {}) =>
  (await client.callTool({ name, arguments: args })) as ToolText

const textOf = (result: ToolText) => result.content.map(part => part.text).join('\n')

// the first MCP request a client sends, raw, to see what the route answers a token
const initialize = (workspaceId: string, token?: string) =>
  fetch(`${origin}/mcp/sandboxes/${workspaceId}`, {
    method: 'POST',
    headers: {
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'agent', version: '1.0.0' } },
    }),
  })

beforeEach(() => {
  sent = []
})

describe('sandbox MCP server, with an API token', () => {
  test('an agent lists the tools, then writes, edits, reads, lists and deletes files of the workspace', async () => {
    const id = await newWorkspace()
    const client = await connect(id, apiToken)

    expect((await client.listTools()).tools.map(tool => tool.name)).toEqual([
      'list_files',
      'read_file',
      'write_file',
      'edit_file',
      'delete_file',
      'exec',
      'launch_app',
      'app_logs',
      'stop_app',
    ])

    expect(
      textOf(await call(client, 'write_file', { path: 'src/app.ts', content: 'const a = 1\nconst b = 2\n' }))
    ).toBe('Wrote 24 bytes to src/app.ts')
    expect(textOf(await call(client, 'edit_file', { path: 'src/app.ts', search: 'b = 2', replace: 'b = 3' }))).toBe(
      'Done'
    )
    expect(textOf(await call(client, 'read_file', { path: 'src/app.ts' }))).toBe(
      '1\tconst a = 1\n2\tconst b = 3\n(2 lines)'
    )
    expect(textOf(await call(client, 'read_file', { path: 'src/app.ts', offset: 1, limit: 1 }))).toBe(
      '2\tconst b = 3\n(2 lines)'
    )
    expect(textOf(await call(client, 'list_files'))).toContain('src/app.ts')

    expect(textOf(await call(client, 'delete_file', { path: 'src/app.ts' }))).toBe('Done')
    const gone = await call(client, 'read_file', { path: 'src/app.ts' })
    expect(gone.isError).toBe(true)
    expect(textOf(gone)).toContain('not found')

    await client.close()
  })

  test("a tool that fails answers its reason as an error, and the agent's next call still runs", async () => {
    const id = await newWorkspace()
    const client = await connect(id, apiToken)
    await call(client, 'write_file', { path: 'a.txt', content: 'x x' })

    const twice = await call(client, 'edit_file', { path: 'a.txt', search: 'x', replace: 'y' })
    expect(twice).toEqual({ content: [{ type: 'text', text: 'search is in a.txt 2 times' }], isError: true })

    const noCommand = await call(client, 'exec', {})
    expect(noCommand.isError).toBe(true)
    expect(textOf(noCommand)).toContain('command')

    const unknown = await call(client, 'rm_rf')
    expect(unknown).toEqual({
      content: [{ type: 'text', text: 'MCP error -32602: Tool rm_rf not found' }],
      isError: true,
    })

    expect(textOf(await call(client, 'read_file', { path: 'a.txt' }))).toBe('1\tx x\n(1 line)')
    await client.close()
  })

  test("an agent runs a command and launches the app on the workspace's worker", async () => {
    const id = await newWorkspace()
    await app.redis.hset('pods:worker-0', {
      hostname: 'worker-0',
      address: '10.0.0.1:3000',
      bootId: crypto.randomUUID(),
      reportedAt: Date.now(),
      sandboxes: 0,
      sandboxSlots: 50,
      sessions: 0,
    })
    const client = await connect(id, apiToken)

    expect(textOf(await call(client, 'exec', { command: 'bun test', timeout_ms: 60_000, env: { CI: '1' } }))).toBe(
      'exit code 0\nok'
    )
    expect(sent).toEqual([
      {
        worker: 'worker-0',
        path: '/internal/sandbox/exec',
        body: { workspaceId: id, command: 'bun test', timeoutMs: 60_000, env: { CI: '1' } },
      },
    ])

    expect(textOf(await call(client, 'launch_app', { command: 'bun run dev', port: 3000 }))).toBe(
      `The app is running at ${app.proxy.urlOf(id)}`
    )
    expect(sent.at(-1)).toEqual({
      worker: 'worker-0',
      path: '/internal/sandbox/launch',
      body: { workspaceId: id, command: 'bun run dev', port: 3000 },
    })
    await client.close()
  })

  test('an agent reads a long file in parts, and is told where a long listing stops', async () => {
    const id = await newWorkspace()
    await Bun.write(join(dir, id, 'big.txt'), Array.from({ length: 2500 }, (_, i) => `line ${i + 1}`).join('\n'))
    await Promise.all(Array.from({ length: 1003 }, (_, i) => Bun.write(join(dir, id, 'many', `${i}.txt`), '')))
    const client = await connect(id, apiToken)

    const first = textOf(await call(client, 'read_file', { path: 'big.txt' })).split('\n')
    expect(first).toHaveLength(2001)
    expect(first.at(-2)).toBe('2000\tline 2000')
    expect(first.at(-1)).toBe('(lines 1–2000 of 2500; read on with offset 2000)')

    const rest = textOf(await call(client, 'read_file', { path: 'big.txt', offset: 2000 })).split('\n')
    expect(rest[0]).toBe('2001\tline 2001')
    expect(rest.at(-1)).toBe('(2500 lines)')

    const listing = textOf(await call(client, 'list_files')).split('\n')
    expect(listing).toHaveLength(1001)
    expect(listing.at(-1)).toBe('… 5 more; list a folder with path, or raise limit')
    await client.close()
  })

  test('a deleted workspace answers each tool with an error', async () => {
    const id = await newWorkspace()
    const client = await connect(id, apiToken)
    await app.services.workspaces.delete(id)

    const result = await call(client, 'app_logs')
    expect(result.isError).toBe(true)
    await client.close()
  })
})

describe('sandbox MCP server, with a temporary token', () => {
  const turnId = `resp_${crypto.randomUUID()}`
  const expiresInSeconds = 15 * 60

  test("the turn's agent uses the sandbox of the workspace its token names", async () => {
    const id = await newWorkspace()
    const client = await connect(
      id,
      await app.services.tokens.issueTemporaryToken({ subject: turnId, workspaceId: id, expiresInSeconds })
    )

    expect(textOf(await call(client, 'write_file', { path: 'notes.md', content: 'hi' }))).toBe(
      'Wrote 2 bytes to notes.md'
    )
    await client.close()
  })

  test('a token is refused on another workspace, when another key signed it, and once it expires', async () => {
    const id = await newWorkspace()
    const other = await newWorkspace()
    const token = await app.services.tokens.issueTemporaryToken({ subject: turnId, workspaceId: id, expiresInSeconds })

    expect((await initialize(id, token)).status).toBe(200)
    expect((await initialize(other, token)).status).toBe(401)
    expect((await initialize(id)).status).toBe(401)

    const otherKey = createTokenService({ db: app.db, dataEncryptionKey: '0'.repeat(64) })
    expect(
      (await initialize(id, await otherKey.issueTemporaryToken({ subject: turnId, workspaceId: id, expiresInSeconds })))
        .status
    ).toBe(401)

    setSystemTime(new Date(Date.now() + 16 * 60 * 1000))
    try {
      expect((await initialize(id, token)).status).toBe(401)
    } finally {
      setSystemTime()
    }
  })
})

test('the server keeps no session: GET and DELETE answer 405', async () => {
  const id = await newWorkspace()
  const headers = { authorization: `Bearer ${apiToken}` }

  expect((await fetch(`${origin}/mcp/sandboxes/${id}`, { headers })).status).toBe(405)
  expect((await fetch(`${origin}/mcp/sandboxes/${id}`, { method: 'DELETE', headers })).status).toBe(405)
})
