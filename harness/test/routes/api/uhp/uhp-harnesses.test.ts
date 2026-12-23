import { afterAll, describe, expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { loadConfig } from '../../../../src/config.ts'
import { users } from '../../../../src/db/schema.ts'
import { buildTestApp } from '../../../test-app.ts'

// a harness's own sandbox is a workspace made for it, so its folder lands here
const dir = await mkdtemp(join(tmpdir(), 'uhp-harnesses-'))
const app = await buildTestApp(
  loadConfig({ ...process.env, NODE_ENV: 'test', LOG_LEVEL: 'silent', WORKSPACES_DIR: dir })
)

const signUp = async () => {
  const [user] = await app.db
    .insert(users)
    .values({ email: `${crypto.randomUUID()}@example.com`, passwordHash: 'x' })
    .returning({ id: users.id })
  const token = await app.services.tokens.create(user!.id, { name: 'ci', expiresInDays: null })
  return { id: user!.id, headers: { authorization: `Bearer ${token}` } }
}

const alice = await signUp()

// a group with one runner that last offered claude-sonnet-5-5 for claude-code
const newGroup = async () => {
  const group = `macs-${crypto.randomUUID().slice(0, 8)}`
  const { token } = await app.runnerRegistry.create(alice.id, group, 'mac-1')
  const runner = await app.runnerRegistry.verify(token)
  await app.runnerRegistry.recordHello(runner!.id, {
    hostname: 'mac-1',
    slots: 2,
    bases: [
      { base: 'claude-code', version: '2.1.261', ready: true, models: [{ id: 'claude-sonnet-5-5', default: true }] },
    ],
  })
  return group
}

const group = await newGroup()

afterAll(async () => {
  await app.close()
  await rm(dir, { recursive: true })
})

// this server's MCP endpoint of a workspace's sandbox
const sandboxUrl = (workspaceId: string) => `${app.config.PUBLIC_URL}/mcp/sandboxes/${workspaceId}`
const sandboxUrlPattern = new RegExp(`^${sandboxUrl('')}[0-9a-f-]{36}$`)

const harnessBody = () => ({
  name: 'Web dev',
  base: 'claude-code',
  runnerGroup: group,
  defaultModel: 'claude-sonnet-5-5',
  systemPrompt: 'Use bun.',
  mcpServers: [
    { name: 'sandbox' },
    {
      name: 'linear',
      url: 'https://mcp.linear.app/mcp',
      transport: 'http',
      enabled: true,
      headers: { 'X-Team': 'web' },
      auth: 'lin_api_secret',
    },
  ],
  skills: [
    {
      name: 'release-notes',
      enabled: true,
      files: [
        {
          path: 'SKILL.md',
          content: '---\nname: release-notes\ndescription: Write release notes.\n---\nRead the log.',
        },
        { path: 'assets/logo.png', content_b64: 'iVBORw0KGgo=' },
      ],
    },
  ],
  disabledTools: ['delete_file'],
  maxStep: 200,
  timeoutSeconds: 3600,
})

const send = (
  method: 'GET' | 'POST' | 'PUT' | 'DELETE',
  url: string,
  headers: Record<string, string>,
  payload?: object
) => app.inject({ method, url: `/api/v1${url}`, headers, payload })

const create = async (body: object = harnessBody()) => {
  const res = await send('POST', '/harnesses', alice.headers, body)
  expect(res.statusCode).toBe(200)
  return res.json()
}

describe('UHP harnesses', () => {
  test('a harness is created with its group, sandbox, MCP servers and skills, and read back as sent with its sandbox url', async () => {
    const body = harnessBody()

    const harness = await create(body)

    expect(harness).toEqual({
      ...body,
      mcpServers: [{ name: 'sandbox', url: expect.stringMatching(sandboxUrlPattern) }, body.mcpServers[1]],
      id: expect.stringMatching(/^chrn_[0-9a-f]{32}$/),
      object: 'harness',
      baseLabel: 'Claude Code',
      plugins: [],
      createdAt: expect.any(Number),
    })
    expect((await send('GET', `/harnesses/${harness.id}`, alice.headers)).json()).toEqual(harness)
  })

  test('default_model reads as defaultModel, and a harness without one has none', async () => {
    const { defaultModel, ...body } = harnessBody()

    expect((await create({ ...body, default_model: defaultModel })).defaultModel).toBe('claude-sonnet-5-5')
    expect((await create(body)).defaultModel).toBeUndefined()
  })

  test('a harness read and sent back with PUT saves, and PUT moves it to another group', async () => {
    const harness = await create()
    const otherGroup = await newGroup()

    const res = await send('PUT', `/harnesses/${harness.id}`, alice.headers, { ...harness, runnerGroup: otherGroup })

    expect(res.statusCode).toBe(200)
    expect(res.json()).toEqual({ ...harness, runnerGroup: otherGroup })
    expect((await send('GET', `/harnesses/${harness.id}`, alice.headers)).json()).toEqual(res.json())
  })

  test('PUT may not change the base', async () => {
    const harness = await create()

    const res = await send('PUT', `/harnesses/${harness.id}`, alice.headers, {
      ...harness,
      base: 'codex',
      defaultModel: undefined,
    })

    expect(res.statusCode).toBe(422)
    expect(res.json().error).toMatchObject({ code: 'invalid_input', param: 'base' })
  })

  test('a retired harness answers 404, and its retirement keeps its sessions', async () => {
    const harness = await create()

    const res = await send('DELETE', `/harnesses/${harness.id}`, alice.headers)

    expect(res.json()).toEqual({ id: harness.id, object: 'harness', deleted: true, sessions: 'kept' })
    expect((await send('GET', `/harnesses/${harness.id}`, alice.headers)).statusCode).toBe(404)
    expect((await send('DELETE', `/harnesses/${harness.id}`, alice.headers)).statusCode).toBe(404)
  })

  test('a runnerGroup over 255 characters answers 400', async () => {
    const res = await send('POST', '/harnesses', alice.headers, { ...harnessBody(), runnerGroup: 'g'.repeat(256) })

    expect(res.statusCode).toBe(400)
    expect(res.json().error).toMatchObject({ code: 'invalid_input', param: 'runnerGroup' })
  })

  const sandbox = () => harnessBody().mcpServers[0]!
  const skill = () => harnessBody().skills[0]!

  test('a sandbox without a url gets a workspace of its own, and keeps it when saved again without a url', async () => {
    const harness = await create({ ...harnessBody(), mcpServers: [{ name: 'sandbox' }] })

    const workspaceId = harness.mcpServers[0].url.split('/').at(-1)
    expect(harness.mcpServers).toEqual([{ name: 'sandbox', url: sandboxUrl(workspaceId) }])
    expect((await app.services.workspaces.get(workspaceId)).name).toMatch(/^sandbox-[0-9a-f]{8}$/)

    const res = await send('PUT', `/harnesses/${harness.id}`, alice.headers, {
      ...harness,
      mcpServers: [{ name: 'sandbox' }],
    })
    expect(res.json().mcpServers).toEqual(harness.mcpServers)
  })

  test('removing the sandbox keeps its workspace, and a sandbox added later gets a new one', async () => {
    const harness = await create({ ...harnessBody(), mcpServers: [{ name: 'sandbox' }] })
    const workspaceId = harness.mcpServers[0].url.split('/').at(-1)

    const removed = await send('PUT', `/harnesses/${harness.id}`, alice.headers, {
      ...harness,
      mcpServers: [],
      skills: [],
    })
    expect(removed.json().mcpServers).toEqual([])
    expect((await app.services.workspaces.get(workspaceId)).id).toBe(workspaceId)

    const added = await send('PUT', `/harnesses/${harness.id}`, alice.headers, {
      ...harness,
      mcpServers: [{ name: 'sandbox' }],
    })
    expect(added.json().mcpServers[0].url).toMatch(sandboxUrlPattern)
    expect(added.json().mcpServers[0].url).not.toBe(harness.mcpServers[0].url)
  })

  test('a sandbox url is used as sent, on create and on save, and the workspace it replaces is kept', async () => {
    const other = await create({ ...harnessBody(), mcpServers: [{ name: 'sandbox' }] })

    const harness = await create({ ...harnessBody(), mcpServers: [other.mcpServers[0]] })
    expect(harness.mcpServers[0].url).toBe(other.mcpServers[0].url)

    const own = await create({ ...harnessBody(), mcpServers: [{ name: 'sandbox' }] })
    const ownWorkspaceId = own.mcpServers[0].url.split('/').at(-1)
    const saved = await send('PUT', `/harnesses/${own.id}`, alice.headers, {
      ...own,
      mcpServers: [other.mcpServers[0]],
    })
    expect(saved.json().mcpServers[0].url).toBe(other.mcpServers[0].url)
    expect((await app.services.workspaces.get(ownWorkspaceId)).id).toBe(ownWorkspaceId)
  })

  test('a sandbox url on another host is used as sent, and one that names no workspace answers 422', async () => {
    const mcpServers = [
      { name: 'sandbox', url: 'https://x.example/mcp/sandboxes/7b1e4c2a-5d6f-4a8b-9c0d-1e2f3a4b5c6d' },
    ]
    expect((await create({ ...harnessBody(), mcpServers, skills: [] })).mcpServers).toEqual(mcpServers)

    const res = await send('POST', '/harnesses', alice.headers, {
      ...harnessBody(),
      mcpServers: [{ name: 'sandbox', url: 'https://x.example/mcp' }],
    })
    expect(res.statusCode).toBe(422)
    expect(res.json().error).toMatchObject({ code: 'invalid_input', param: 'mcpServers.0.url' })
  })

  test("disabledTools takes the base's own tool names and the sandbox tools' names as they are", async () => {
    const harness = await create({ ...harnessBody(), disabledTools: ['WebSearch', 'Bash', 'exec'] })

    expect(harness.disabledTools).toEqual(['WebSearch', 'Bash', 'exec'])
    expect((await send('GET', `/harnesses/${harness.id}`, alice.headers)).json().disabledTools).toEqual([
      'WebSearch',
      'Bash',
      'exec',
    ])
  })

  test('a harness without disabledTools disables nothing, and PUT replaces the list', async () => {
    const { disabledTools, ...body } = harnessBody()
    const harness = await create(body)
    expect(harness.disabledTools).toEqual([])

    const res = await send('PUT', `/harnesses/${harness.id}`, alice.headers, { ...harness, disabledTools: ['Write'] })

    expect(res.json().disabledTools).toEqual(['Write'])
  })

  test('an SSE server on codex names the transport and the base it cannot run', async () => {
    const res = await send('POST', '/harnesses', alice.headers, {
      ...harnessBody(),
      base: 'codex',
      defaultModel: null,
      mcpServers: [sandbox(), { name: 'docs', url: 'https://x.example/sse', transport: 'sse' }],
    })

    expect(res.statusCode).toBe(422)
    expect(res.json().error).toMatchObject({
      code: 'unsupported_transport',
      param: 'mcpServers.1.transport',
      detail: { transport: 'sse', base: 'codex' },
    })
  })

  test('an MCP server or skill name the agent sees in another form is kept as written', async () => {
    const harness = await create({
      ...harnessBody(),
      mcpServers: [sandbox(), { name: 'Linear Issues', url: 'https://mcp.linear.app/mcp' }],
      skills: [{ ...skill(), name: 'Release Notes' }],
    })

    expect(harness.mcpServers[1].name).toBe('Linear Issues')
    expect(harness.skills[0].name).toBe('Release Notes')
  })

  test.each([
    ['a field the harness object does not have', { environment: 'docs' }, 'invalid_input', 'environment'],
    ['a base this server has not', { base: 'aider', defaultModel: null }, 'unsupported_base', 'base'],
    ['a plugin', { plugins: [{ name: 'p' }] }, 'invalid_input', 'plugins'],
    ['a model no runner of the group offers', { defaultModel: 'claude-opus-0' }, 'model_not_available', 'defaultModel'],
    [
      'two MCP server names the agent sees as one',
      {
        mcpServers: [
          sandbox(),
          { name: 'my server', url: 'https://x.example/mcp' },
          { name: 'my_server', url: 'https://y.example/mcp' },
        ],
      },
      'invalid_input',
      'mcpServers.2.name',
    ],
    [
      'two MCP servers of one name',
      { mcpServers: [sandbox(), { name: 'sandbox', url: 'https://x.example/mcp' }] },
      'invalid_input',
      'mcpServers.1.name',
    ],
    ['an MCP server without a url', { mcpServers: [sandbox(), { name: 'docs' }] }, 'invalid_input', 'mcpServers.1.url'],
    [
      'sse on codex',
      {
        base: 'codex',
        defaultModel: null,
        mcpServers: [sandbox(), { name: 'docs', url: 'https://x.example/sse', transport: 'sse' }],
      },
      'unsupported_transport',
      'mcpServers.1.transport',
    ],
    [
      'two skills of one folder',
      { skills: [skill(), { ...skill(), name: 'release notes' }] },
      'invalid_input',
      'skills.1.name',
    ],
    [
      'a skill without SKILL.md',
      { skills: [{ ...skill(), files: [{ path: 'README.md', content: 'x' }] }] },
      'invalid_input',
      'skills.0.files',
    ],
    [
      "a file path out of the skill's folder",
      { skills: [{ ...skill(), files: [...skill().files, { path: '../escape.sh', content: 'x' }] }] },
      'invalid_input',
      'skills.0.files.2.path',
    ],
    [
      'a file with both content and content_b64',
      { skills: [{ ...skill(), files: [...skill().files, { path: 'a.txt', content: 'x', content_b64: 'eA==' }] }] },
      'invalid_input',
      'skills.0.files.2',
    ],
  ])('%s answers 422', async (_, change, code, param) => {
    const res = await send('POST', '/harnesses', alice.headers, { ...harnessBody(), ...change })

    expect(res.statusCode).toBe(422)
    expect(res.json().error).toMatchObject({ type: 'invalid_request_error', code, param })
  })
})
