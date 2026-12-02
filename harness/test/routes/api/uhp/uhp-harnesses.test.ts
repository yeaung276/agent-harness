import { afterAll, describe, expect, test } from 'bun:test'

import { loadConfig } from '../../../../src/config.ts'
import { users, workspaces } from '../../../../src/db/schema.ts'
import { buildTestApp } from '../../../test-app.ts'

const app = await buildTestApp(loadConfig({ ...process.env, NODE_ENV: 'test', LOG_LEVEL: 'silent' }))

const signUp = async () => {
  const [user] = await app.db
    .insert(users)
    .values({ email: `${crypto.randomUUID()}@example.com`, passwordHash: 'x' })
    .returning({ id: users.id })
  const token = await app.services.tokens.create(user!.id, { name: 'ci', expiresInDays: null })
  return { id: user!.id, headers: { authorization: `Bearer ${token}` } }
}

const alice = await signUp()

const [workspace] = await app.db
  .insert(workspaces)
  .values({ name: `ws-${crypto.randomUUID().slice(0, 8)}`, userId: alice.id })
  .returning({ id: workspaces.id })

// a group with one runner that last offered claude-sonnet-5-5 for claude-code
const newGroup = async () => {
  const group = `macs-${crypto.randomUUID().slice(0, 8)}`
  const token = await app.runnerRegistry.create(alice.id, group, 'mac-1')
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
})

const harnessBody = () => ({
  name: 'Web dev',
  base: 'claude-code',
  runnerGroup: group,
  defaultModel: 'claude-sonnet-5-5',
  systemPrompt: 'Use bun.',
  mcpServers: [
    { name: 'sandbox', url: `http://localhost/sandboxes/${workspace!.id}/mcp` },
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
  test('a harness is created with its group, sandbox, MCP servers and skills, and read back as sent', async () => {
    const body = harnessBody()

    const harness = await create(body)

    expect(harness).toEqual({
      ...body,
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

  test('a runnerGroup over 64 characters answers 400', async () => {
    const res = await send('POST', '/harnesses', alice.headers, { ...harnessBody(), runnerGroup: 'g'.repeat(65) })

    expect(res.statusCode).toBe(400)
    expect(res.json().error).toMatchObject({ code: 'invalid_input', param: 'runnerGroup' })
  })

  const sandbox = () => harnessBody().mcpServers[0]!
  const skill = () => harnessBody().skills[0]!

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
    [
      'a sandbox url of another form',
      { mcpServers: [{ name: 'sandbox', url: 'http://localhost/mcp' }] },
      'invalid_input',
      'mcpServers.0.url',
    ],
    [
      'a sandbox no workspace has',
      { mcpServers: [{ name: 'sandbox', url: `http://localhost/sandboxes/${crypto.randomUUID()}/mcp` }] },
      'ch_sandbox_not_found',
      'mcpServers.0.url',
    ],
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
    ['skills without the sandbox', { mcpServers: [] }, 'invalid_input', 'skills'],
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
