import { afterAll, describe, expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import type { AddressInfo } from 'node:net'
import { hostname, tmpdir } from 'node:os'
import { join } from 'node:path'

import { and, eq, isNull } from 'drizzle-orm'
import { decodeJwt } from 'jose'

import { loadConfig } from '../../../../src/config.ts'
import { runners, uhpResponses, users } from '../../../../src/db/schema.ts'
import { SUBPROTOCOL } from '../../../../src/plugins/runner-registry.ts'
import { createUhpTurnRecorder } from '../../../../src/services/uhp-runners/recorder.ts'
import { buildTestApp } from '../../../test-app.ts'

type Frame = Record<string, any>
type Answer = Omit<Response, 'json'> & { json: () => Promise<Frame> }

const HELLO = {
  type: 'hello',
  runner_version: '0.1.0',
  hostname: 'mac-1',
  os: 'darwin-arm64',
  slots: 2,
  bases: [
    { base: 'claude-code', version: '2.1.261', ready: true, models: [{ id: 'claude-sonnet-5-5', default: true }] },
  ],
}

// a harness's own sandbox is a workspace made for it, so its folder lands here
const dir = await mkdtemp(join(tmpdir(), 'uhp-responses-'))
const app = await buildTestApp(
  loadConfig({ ...process.env, NODE_ENV: 'test', LOG_LEVEL: 'silent', WORKSPACES_DIR: dir })
)
await app.listen({ port: 0, host: '127.0.0.1' })

const origin = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`

const [user] = await app.db
  .insert(users)
  .values({ email: `${crypto.randomUUID()}@example.com`, passwordHash: 'x' })
  .returning({ id: users.id, email: users.email })
const headers = {
  authorization: `Bearer ${await app.services.tokens.create(user!.id, { name: 'ci', expiresInDays: null })}`,
  'content-type': 'application/json',
}

afterAll(async () => {
  await app.close()
  await rm(dir, { recursive: true, force: true })
})

// a runner of a new group, or the one of token reconnecting, connected and welcomed; its frames arrive in order
// through next(), and the acks it gets in acks
const connectRunner = async (group = `macs-${crypto.randomUUID().slice(0, 8)}`, token?: string) => {
  token ??= (await app.runnerRegistry.create(user!.id, group, 'mac-1')).token
  const socket = new WebSocket(`${origin.replace('http', 'ws')}/uhp/runner`, {
    headers: { authorization: `Bearer ${token}` },
    protocols: [SUBPROTOCOL],
  })
  const frames: Frame[] = []
  const acks: Frame[] = []
  const waiting: ((frame: Frame) => void)[] = []
  socket.addEventListener('message', event => {
    const frame = JSON.parse(String(event.data))
    if (frame.type === 'ack') return void acks.push(frame)
    const resolve = waiting.shift()
    if (resolve) resolve(frame)
    else frames.push(frame)
  })
  await new Promise(resolve => socket.addEventListener('open', resolve, { once: true }))

  const next = () =>
    frames.length ? Promise.resolve(frames.shift()!) : new Promise<Frame>(resolve => waiting.push(resolve))
  const send = (...sent: Frame[]) => {
    for (const frame of sent) socket.send(JSON.stringify(frame))
  }
  send(HELLO)
  const welcome = await next()
  expect(welcome).toMatchObject({ type: 'welcome' })
  return { group, token, socket, next, send, acks, welcome }
}

// a runner that last said hello, whose uhp:runner key names pod, with no socket on this pod
const registerRunner = async (group: string, pod: string) => {
  const { id } = await app.runnerRegistry.create(user!.id, group, 'mac-1')
  await app.runnerRegistry.recordHello(id, HELLO)
  await app.redis.hset(`uhp:runner:${id}`, { pod, connectionId: 'elsewhere', slots: 1, running: 0 })
  return id
}

const newHarness = async (group: string, fields: Record<string, unknown> = {}) =>
  (
    await app.uhp.harnesses.create(user!.id, {
      name: 'Web dev',
      base: 'claude-code',
      runnerGroup: group,
      defaultModel: 'claude-sonnet-5-5',
      systemPrompt: 'Use bun.',
      disabledTools: ['WebSearch'],
      ...fields,
    })
  ).id

const post = (body: Record<string, unknown>) =>
  fetch(`${origin}/api/v1/responses`, { method: 'POST', headers, body: JSON.stringify(body) }) as Promise<Answer>

const get = (path: string) => fetch(`${origin}/api/v1${path}`, { headers }) as Promise<Answer>

const postKeyed = (key: string, body: Record<string, unknown>, auth = headers) =>
  fetch(`${origin}/api/v1/responses`, {
    method: 'POST',
    headers: { ...auth, 'idempotency-key': key },
    body: JSON.stringify(body),
  }) as Promise<Answer>

// what a runner sends for a turn that answers text
const answer = (turnId: string, text: string, nativeRef = 'native-1') => [
  { type: 'turn.accepted', turn_id: turnId, seq: 0 },
  {
    type: 'turn.event',
    turn_id: turnId,
    seq: 1,
    event: { kind: 'session', native_ref: nativeRef, model: 'claude-sonnet-5-5' },
  },
  {
    type: 'turn.event',
    turn_id: turnId,
    seq: 2,
    event: { kind: 'item.added', index: 0, item: { type: 'message', content: [] } },
  },
  { type: 'turn.event', turn_id: turnId, seq: 3, event: { kind: 'text.delta', index: 0, delta: text.slice(0, 2) } },
  { type: 'turn.event', turn_id: turnId, seq: 4, event: { kind: 'text.delta', index: 0, delta: text.slice(2) } },
  {
    type: 'turn.event',
    turn_id: turnId,
    seq: 5,
    event: { kind: 'item.done', index: 0, item: { type: 'message', content: [{ type: 'output_text', text }] } },
  },
  {
    type: 'turn.ended',
    turn_id: turnId,
    seq: 6,
    outcome: 'completed',
    model: 'claude-sonnet-5-5',
    usage: { input_tokens: 10, output_tokens: 2, total_tokens: 12 },
  },
]

// the events of a Server-Sent Events body
const eventsOf = (body: string) =>
  body
    .split('\n')
    .filter(line => line.startsWith('data: '))
    .map(line => JSON.parse(line.slice(6)) as Frame)

const mac = await connectRunner()
const harnessId = await newHarness(mac.group)

// runs one task on mac, answering text, and returns the HTTP response and the turn.start mac got
const runTask = async (body: Record<string, unknown>, text = 'Hello') => {
  const pending = post({ metadata: { harness_id: harnessId }, ...body })
  const start = await mac.next()
  mac.send(...answer(start.turn_id, text))
  return { res: await pending, start }
}

// the turns running on mac now, as its uhp:runner key counts them
const macRunning = async () => {
  const [runner] = (await app.runnerRegistry.list({ limit: 1_000, offset: 0 })).items.filter(
    item => item.group === mac.group
  )
  return app.redis.hget(`uhp:runner:${runner!.id}`, 'running')
}

// every event a follower of the task gets, up to the terminal one
const followAll = async (id: string) => {
  const events: Frame[] = []
  for await (const event of app.uhp.responses.follow(id)) if (event) events.push(event)
  return events
}

describe('POST /api/v1/responses', () => {
  test('runs a task on a runner of the harness group and answers the terminal response', async () => {
    const { res, start } = await runTask({ input: 'Say hello', instructions: 'Be brief.' })

    expect(res.status).toBe(200)
    expect(res.headers.get('uhp-version')).toBe('2026-10-19')
    expect(start).toMatchObject({
      type: 'turn.start',
      base: 'claude-code',
      model: 'claude-sonnet-5-5',
      native_ref: null,
      instructions: 'Use bun.\n\nBe brief.',
      input: 'Say hello',
      mcp_servers: [],
      disabled_tools: ['WebSearch'],
    })
    const response = await res.json()
    expect(response).toMatchObject({
      id: start.turn_id,
      object: 'response',
      status: 'completed',
      error: null,
      previous_response_id: null,
      model: 'claude-sonnet-5-5',
      output: [
        {
          type: 'message',
          role: 'assistant',
          status: 'completed',
          content: [{ type: 'output_text', text: 'Hello', annotations: [] }],
        },
      ],
      store: true,
      usage: { input_tokens: 10, output_tokens: 2, total_tokens: 12 },
      metadata: { harness_id: harnessId, session_id: start.session_id, runner: 'mac-1' },
    })
    expect(response.id).toMatch(/^resp_[0-9a-f]{32}$/)
    expect(response.metadata.session_id).toMatch(/^hsess_[0-9a-f]{32}$/)
    expect(response.output[0].id).toMatch(/^msg_[0-9a-f]{24}$/)
    expect(response.metadata.ignored_fields).toBeUndefined()
  })

  test("turn.start carries the harness's enabled MCP servers, its own sandbox with a temporary token for the turn's time budget", async () => {
    const runner = await connectRunner()
    const harness = await app.uhp.harnesses.get(
      await newHarness(runner.group, {
        mcpServers: [
          { name: 'sandbox' },
          { name: 'linear', url: 'https://mcp.linear.app/mcp', headers: { 'X-Team': 'web' }, auth: 'lin_api_secret' },
          { name: 'docs', url: 'https://docs.example/sse', transport: 'sse', enabled: false },
        ],
        timeoutSeconds: 3600,
      })
    )

    const pending = post({ metadata: { harness_id: harness.id }, input: 'Say hello' })
    const start = await runner.next()
    runner.send(...answer(start.turn_id, 'Hello'))
    expect((await pending).status).toBe(200)

    const sandboxUrl = harness.mcpServers[0]!.url
    const token = start.mcp_servers[0].headers.Authorization.slice('Bearer '.length)
    expect(start.mcp_servers).toEqual([
      { name: 'sandbox', url: sandboxUrl, transport: 'http', headers: { Authorization: `Bearer ${token}` } },
      {
        name: 'linear',
        url: 'https://mcp.linear.app/mcp',
        transport: 'http',
        headers: { 'X-Team': 'web', Authorization: 'Bearer lin_api_secret' },
      },
    ])
    expect(await app.services.tokens.verifyTemporaryToken(token, sandboxUrl.split('/').at(-1)!)).toBe(start.turn_id)
    const { iat, exp } = decodeJwt(token)
    expect(exp! - iat!).toBe(3600)
  })

  test('a sandbox url sent with the harness gets a temporary token for the workspace it names, on any host', async () => {
    const runner = await connectRunner()
    const workspace = await app.services.workspaces.create(user!.id, `app-${crypto.randomUUID().slice(0, 8)}`)
    const sandboxUrl = `https://x.example/mcp/sandboxes/${workspace.id}`
    const harnessId = await newHarness(runner.group, { mcpServers: [{ name: 'sandbox', url: sandboxUrl }] })

    const pending = post({ metadata: { harness_id: harnessId }, input: 'Say hello' })
    const start = await runner.next()
    runner.send(...answer(start.turn_id, 'Hello'))
    expect((await pending).status).toBe(200)

    expect(start.mcp_servers[0]).toMatchObject({ name: 'sandbox', url: sandboxUrl })
    const token = start.mcp_servers[0].headers.Authorization.slice('Bearer '.length)
    expect(await app.services.tokens.verifyTemporaryToken(token, workspace.id)).toBe(start.turn_id)
  })

  test('streams the events from response.created, numbered from 0, ending with the one terminal event', async () => {
    const { res } = await runTask({ input: 'Say hello', stream: true })

    expect(res.headers.get('content-type')).toBe('text/event-stream')
    expect(res.headers.get('cache-control')).toBe('no-cache')
    expect(res.headers.get('uhp-version')).toBe('2026-10-19')
    const events = eventsOf(await res.text())
    expect(events.map(event => event.type)).toEqual([
      'response.created',
      'response.in_progress',
      'response.output_item.added',
      'response.content_part.added',
      'response.output_text.delta',
      'response.output_text.delta',
      'response.output_text.done',
      'response.content_part.done',
      'response.output_item.done',
      'response.completed',
    ])
    expect(events.map(event => event.sequence_number)).toEqual(events.map((_, i) => i))
    expect(events[0]!.response.status).toBe('in_progress')
    const final = events.at(-1)!.response
    expect(await (await get(`/responses/${final.id}`)).json()).toEqual(final)
  })

  test('maps a tool call, its output and reasoning to output items in the runner order', async () => {
    const pending = post({ metadata: { harness_id: harnessId }, input: 'List files' })
    const { turn_id } = await mac.next()
    const event = (seq: number, body: Frame) => ({ type: 'turn.event', turn_id, seq, event: body })
    mac.send(
      { type: 'turn.accepted', turn_id, seq: 0 },
      event(1, { kind: 'item.added', index: 0, item: { type: 'reasoning', summary: [] } }),
      event(2, { kind: 'reasoning.delta', index: 0, delta: 'Look first.' }),
      event(3, {
        kind: 'item.done',
        index: 0,
        item: { type: 'reasoning', summary: [{ type: 'summary_text', text: 'Look first.' }] },
      }),
      event(4, {
        kind: 'item.added',
        index: 1,
        item: { type: 'function_call', call_id: 'toolu_1', name: 'Bash', arguments: '' },
      }),
      event(5, { kind: 'arguments.delta', index: 1, delta: '{"command":"ls"}' }),
      event(6, {
        kind: 'item.done',
        index: 1,
        item: { type: 'function_call', call_id: 'toolu_1', name: 'Bash', arguments: '{"command":"ls"}' },
      }),
      event(7, {
        kind: 'item.added',
        index: 2,
        item: { type: 'function_call_output', call_id: 'toolu_1', output: 'a.ts' },
      }),
      event(8, {
        kind: 'item.done',
        index: 2,
        item: { type: 'function_call_output', call_id: 'toolu_1', output: 'a.ts' },
      }),
      { type: 'turn.ended', turn_id, seq: 9, outcome: 'completed' }
    )

    const response = await (await pending).json()
    expect(response.output).toMatchObject([
      { type: 'reasoning', status: 'completed', summary: [{ type: 'summary_text', text: 'Look first.' }] },
      { type: 'function_call', status: 'completed', call_id: 'toolu_1', name: 'Bash', arguments: '{"command":"ls"}' },
      { type: 'function_call_output', status: 'completed', call_id: 'toolu_1', output: 'a.ts' },
    ])
    expect(response.output.map((item: Frame) => item.id.split('_')[0])).toEqual(['rs', 'fc', 'fco'])
    expect(response.usage).toBeNull()
  })

  test('continues a session with previous_response_id: the same session, resumed from its native session', async () => {
    const first = await (await runTask({ input: 'Say hello' })).res.json()

    const { res, start } = await runTask({ input: 'Again', previous_response_id: first.id })

    expect(start).toMatchObject({ session_id: first.metadata.session_id, native_ref: 'native-1' })
    expect(await res.json()).toMatchObject({
      previous_response_id: first.id,
      metadata: { session_id: first.metadata.session_id, harness_id: harnessId },
    })
  })

  test('a second task while the session runs one answers 409 session_busy', async () => {
    const running = post({ metadata: { harness_id: harnessId }, input: 'Say hello' })
    const start = await mac.next()

    const res = await post({ input: 'Again', previous_response_id: start.turn_id })

    expect(res.status).toBe(409)
    expect((await res.json()).error).toMatchObject({ code: 'session_busy', param: 'previous_response_id' })
    mac.send(...answer(start.turn_id, 'Hello'))
    expect((await (await running).json()).status).toBe('completed')
  })

  test('a failed turn ends failed with the runner error', async () => {
    const pending = post({ metadata: { harness_id: harnessId }, input: 'Say hello' })
    const { turn_id } = await mac.next()
    mac.send(
      { type: 'turn.accepted', turn_id, seq: 0 },
      {
        type: 'turn.ended',
        turn_id,
        seq: 1,
        outcome: 'failed',
        error: { code: 'provider_error', message: 'overloaded' },
      }
    )

    expect(await (await pending).json()).toMatchObject({
      status: 'failed',
      error: { type: 'harness_error', code: 'provider_error', message: 'overloaded' },
      output: [],
    })
  })

  test('a runner gone past UHP_RUNNER_GRACE_MS fails the turn ch_runner_lost, keeping its output, and frees the session', async () => {
    const lost = await connectRunner()
    const pending = post({ metadata: { harness_id: await newHarness(lost.group) }, input: 'Say hello' })
    const { turn_id } = await lost.next()
    lost.send(...answer(turn_id, 'Hello').slice(0, 4))
    while (lost.acks.length < 4) await Bun.sleep(10)
    const { id: runnerId } = (await app.runnerRegistry.verify(lost.token))!
    const closedAt = new Date()

    lost.socket.close()
    // the closed socket sets last_seen_at; it is then set back past the grace
    const lastSeen = async () =>
      (await app.db.select({ at: runners.lastSeenAt }).from(runners).where(eq(runners.id, runnerId)))[0]!.at!
    while ((await lastSeen()) < closedAt) await Bun.sleep(10)
    await app.db
      .update(runners)
      .set({ lastSeenAt: new Date(Date.now() - app.config.UHP_RUNNER_GRACE_MS - 1_000) })
      .where(eq(runners.id, runnerId))
    await app.uhp.recorder.sweep()

    const response = await (await pending).json()
    expect(response).toMatchObject({
      status: 'failed',
      error: { type: 'server_error', code: 'ch_runner_lost' },
      output: [{ type: 'message', status: 'incomplete', content: [{ text: 'He' }] }],
    })
    const [row] = await app.db
      .select({ sessionId: uhpResponses.sessionId })
      .from(uhpResponses)
      .where(eq(uhpResponses.id, response.id))
    expect(
      await app.db.$count(
        uhpResponses,
        and(eq(uhpResponses.sessionId, row!.sessionId!), eq(uhpResponses.status, 'in_progress'))
      )
    ).toBe(0)
    // every pod sweeps: a second sweep leaves the failed response as it is
    await app.uhp.recorder.sweep()
    expect((await followAll(response.id)).filter(event => event.type === 'response.failed')).toHaveLength(1)
  })

  test("a deleted runner's turn fails ch_runner_lost at the next sweep, though its socket is still open", async () => {
    const deleted = await connectRunner()
    const pending = post({ metadata: { harness_id: await newHarness(deleted.group) }, input: 'Say hello' })
    const { turn_id } = await deleted.next()
    deleted.send(...answer(turn_id, 'Hello').slice(0, 1))
    while (deleted.acks.length < 1) await Bun.sleep(10)
    const { id } = (await app.runnerRegistry.verify(deleted.token))!

    await app.runnerRegistry.delete(id)
    await app.uhp.recorder.sweep()

    expect(await (await pending).json()).toMatchObject({
      status: 'failed',
      error: { type: 'server_error', code: 'ch_runner_lost' },
    })
    deleted.socket.close()
  })

  test('a runner still connected keeps its turn, though its last_seen_at is past UHP_RUNNER_GRACE_MS', async () => {
    const runner = await connectRunner()
    const pending = post({ metadata: { harness_id: await newHarness(runner.group) }, input: 'Say hello' })
    const { turn_id } = await runner.next()
    const frames = answer(turn_id, 'Hello')
    runner.send(...frames.slice(0, 4))
    while (runner.acks.length < 4) await Bun.sleep(10)
    const { id: runnerId } = (await app.runnerRegistry.verify(runner.token))!
    await app.db
      .update(runners)
      .set({ lastSeenAt: new Date(Date.now() - app.config.UHP_RUNNER_GRACE_MS - 1_000) })
      .where(eq(runners.id, runnerId))

    await app.uhp.recorder.sweep()
    runner.send(...frames.slice(4))

    expect(await (await pending).json()).toMatchObject({
      status: 'completed',
      output: [{ content: [{ text: 'Hello' }] }],
    })
    runner.socket.close()
  })

  test('a runner back within UHP_RUNNER_GRACE_MS keeps its turn: the sweep leaves it, and it ends with its whole output', async () => {
    const runner = await connectRunner()
    const pending = post({ metadata: { harness_id: await newHarness(runner.group) }, input: 'Say hello' })
    const { turn_id } = await runner.next()
    const frames = answer(turn_id, 'Hello')
    runner.send(...frames.slice(0, 4))
    while (runner.acks.length < 4) await Bun.sleep(10)
    const { id: runnerId } = (await app.runnerRegistry.verify(runner.token))!
    const closedAt = new Date()

    runner.socket.close()
    const lastSeen = async () =>
      (await app.db.select({ at: runners.lastSeenAt }).from(runners).where(eq(runners.id, runnerId)))[0]!.at!
    while ((await lastSeen()) < closedAt) await Bun.sleep(10)
    await app.uhp.recorder.sweep()
    const again = await connectRunner(runner.group, runner.token)
    again.send(...frames.slice(4))

    expect(await (await pending).json()).toMatchObject({
      status: 'completed',
      output: [{ content: [{ text: 'Hello' }] }],
    })
    again.socket.close()
  })

  test('gives the runner slot back when the turn ends', async () => {
    await runTask({ input: 'Say hello' })

    const [runner] = (await app.runnerRegistry.list({ limit: 1_000, offset: 0 })).items.filter(
      item => item.group === mac.group
    )
    expect(await app.redis.hget(`uhp:runner:${runner!.id}`, 'running')).toBe('0')
  })

  test('names the fields it does not act on in metadata.ignored_fields', async () => {
    const { res } = await runTask({ input: 'Say hello', tools: [], include: [], store: true, max_step: 5 })

    expect((await res.json()).metadata.ignored_fields).toEqual(['tools', 'include'])
  })

  test('takes messages: the last user message is the prompt, system messages join the instructions', async () => {
    const input = [
      { role: 'system', content: 'Answer in French.' },
      { role: 'user', content: 'Hi' },
      { role: 'assistant', content: 'Bonjour' },
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Say hello' }] },
    ]
    const { res, start } = await runTask({ input })

    expect(start).toMatchObject({ input: 'Say hello', instructions: 'Use bun.\n\nAnswer in French.' })
    const { id } = await res.json()
    expect(await (await get(`/responses/${id}/input_items`)).json()).toEqual({
      object: 'list',
      data: [
        { type: 'message', role: 'system', content: [{ type: 'input_text', text: 'Answer in French.' }] },
        { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Hi' }] },
        { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Bonjour' }] },
        { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Say hello' }] },
      ],
    })
  })

  test.each([
    ['no user text', { input: '' }, 400, { code: 'invalid_input', param: 'input' }],
    [
      'a file part',
      { input: [{ role: 'user', content: [{ type: 'input_file', file_id: 'file_1' }] }] },
      400,
      { code: 'invalid_input', param: 'input.0.content.0' },
    ],
    [
      'a first task without a harness',
      { input: 'Hi', metadata: {} },
      400,
      { code: 'invalid_input', param: 'metadata.harness_id' },
    ],
    [
      'an unknown harness',
      { input: 'Hi', metadata: { harness_id: 'chrn_unknown' } },
      404,
      { code: 'harness_not_found' },
    ],
    [
      'an unknown previous response',
      { input: 'Hi', previous_response_id: 'resp_unknown' },
      404,
      { code: 'response_not_found', param: 'previous_response_id' },
    ],
    [
      'a model no live runner of the group offers',
      { input: 'Hi', model: 'claude-opus-9' },
      422,
      { code: 'model_unavailable', param: 'model' },
    ],
  ])('refuses %s', async (_, body, status, error) => {
    const res = await post({ metadata: { harness_id: harnessId }, ...body })

    expect(res.status).toBe(status)
    expect((await res.json()).error).toMatchObject(error)
  })

  test("drops a runner's frames for another runner's turn", async () => {
    const other = await connectRunner()
    const pending = post({ metadata: { harness_id: harnessId }, input: 'Say hello' })
    const { turn_id } = await mac.next()

    other.send(...answer(turn_id, 'Hijacked'))
    mac.send(...answer(turn_id, 'Hello'))

    const response = await (await pending).json()
    expect(response).toMatchObject({ status: 'completed', output: [{ content: [{ text: 'Hello' }] }] })
    other.socket.close()
  })

  test('a turn.start whose runner never answers turn.accepted fails ch_runner_lost after 10 s', async () => {
    // this pod gets the frame but holds no socket of the runner, so it drops it
    const group = `macs-${crypto.randomUUID().slice(0, 8)}`
    const runnerId = await registerRunner(group, hostname())

    const pending = post({ input: 'Hi', metadata: { harness_id: await newHarness(group) } })
    // the response's created_at is set back past the 10 s
    const setBack = () =>
      app.db
        .update(uhpResponses)
        .set({ createdAt: new Date(Date.now() - 11_000) })
        .where(eq(uhpResponses.runnerId, runnerId))
        .returning({ id: uhpResponses.id })
    while (!(await setBack()).length) await Bun.sleep(10)
    await app.uhp.recorder.sweep()

    expect(await (await pending).json()).toMatchObject({
      status: 'failed',
      error: { type: 'server_error', code: 'ch_runner_lost' },
      output: [],
    })
    expect(await app.redis.hget(`uhp:runner:${runnerId}`, 'running')).toBe('0')
  })

  test('a turn whose runner answered turn.accepted is not failed after 10 s, though it sent nothing more', async () => {
    const pending = post({ metadata: { harness_id: harnessId }, input: 'Say hello' })
    const { turn_id } = await mac.next()
    mac.send({ type: 'turn.accepted', turn_id, seq: 0 })
    while (!(await app.redis.exists(`uhp:frame-seq:${turn_id}`))) await Bun.sleep(10)
    await app.db
      .update(uhpResponses)
      .set({ createdAt: new Date(Date.now() - 11_000) })
      .where(eq(uhpResponses.id, turn_id))
    await app.uhp.recorder.sweep()

    mac.send(...answer(turn_id, 'Hello').slice(1))
    expect(await (await pending).json()).toMatchObject({ status: 'completed' })
  })

  test('a runner back after its response failed gets turn.cancel, and its later turn.event is acked and dropped', async () => {
    const lost = await connectRunner()
    const pending = post({ metadata: { harness_id: await newHarness(lost.group) }, input: 'Say hello' })
    const { turn_id } = await lost.next()
    const frames = answer(turn_id, 'Hello')
    lost.send(...frames.slice(0, 4))
    while (lost.acks.length < 4) await Bun.sleep(10)
    const { id: runnerId } = (await app.runnerRegistry.verify(lost.token))!
    const closedAt = new Date()

    lost.socket.close()
    // the closed socket sets last_seen_at; it is then set back past the grace
    const lastSeen = async () =>
      (await app.db.select({ at: runners.lastSeenAt }).from(runners).where(eq(runners.id, runnerId)))[0]!.at!
    while ((await lastSeen()) < closedAt) await Bun.sleep(10)
    await app.db
      .update(runners)
      .set({ lastSeenAt: new Date(Date.now() - app.config.UHP_RUNNER_GRACE_MS - 1_000) })
      .where(eq(runners.id, runnerId))
    await app.uhp.recorder.sweep()
    expect(await (await pending).json()).toMatchObject({ status: 'failed', error: { code: 'ch_runner_lost' } })

    const back = await connectRunner(lost.group, lost.token)
    back.send(frames[4]!)

    expect(await back.next()).toEqual({ type: 'turn.cancel', turn_id })
    while (!back.acks.length) await Bun.sleep(10)
    expect(back.acks).toEqual([{ type: 'ack', turn_id, seq: 4 }])
    expect((await (await get(`/responses/${turn_id}`)).json()).output).toMatchObject([{ content: [{ text: 'He' }] }])
    expect((await app.uhp.responses.getUHPEvents(turn_id)).at(-1)).toMatchObject({ type: 'response.failed' })
    back.socket.close()
  })

  test('a runner that answers turn.accepted after its response failed gets turn.cancel', async () => {
    const pending = post({ metadata: { harness_id: harnessId }, input: 'Say hello' })
    const { turn_id } = await mac.next()
    await app.db
      .update(uhpResponses)
      .set({ createdAt: new Date(Date.now() - 11_000) })
      .where(eq(uhpResponses.id, turn_id))
    await app.uhp.recorder.sweep()
    expect(await (await pending).json()).toMatchObject({ status: 'failed', error: { code: 'ch_runner_lost' } })

    mac.send({ type: 'turn.accepted', turn_id, seq: 0 })

    expect(await mac.next()).toEqual({ type: 'turn.cancel', turn_id })
  })

  test('refuses a continued session named with another harness with 409 harness_mismatch', async () => {
    const first = await (await runTask({ input: 'Say hello' })).res.json()

    const res = await post({
      input: 'Again',
      previous_response_id: first.id,
      metadata: { harness_id: await newHarness(mac.group) },
    })

    expect(res.status).toBe(409)
    expect((await res.json()).error).toMatchObject({ code: 'harness_mismatch', param: 'metadata.harness_id' })
  })

  test('refuses a retired harness with 404 harness_not_found', async () => {
    const retired = await newHarness(mac.group)
    await app.uhp.harnesses.retire(retired)

    const res = await post({ input: 'Hi', metadata: { harness_id: retired } })

    expect(res.status).toBe(404)
    expect((await res.json()).error.code).toBe('harness_not_found')
  })

  test('refuses with 503 harness_unavailable when no runner of the group is live', async () => {
    const group = `macs-${crypto.randomUUID().slice(0, 8)}`
    await app.runnerRegistry.create(user!.id, group, 'mac-1')

    const res = await post({ input: 'Hi', metadata: { harness_id: await newHarness(group, { defaultModel: null }) } })

    expect(res.status).toBe(503)
    expect((await res.json()).error.code).toBe('harness_unavailable')
  })

  test('a client dropping the stream does not stop the task: it ends, is stored and gives its slot back', async () => {
    const dropped = new AbortController()
    const pending = fetch(`${origin}/api/v1/responses`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ metadata: { harness_id: harnessId }, input: 'Say hello', stream: true }),
      signal: dropped.signal,
    })
    const start = await mac.next()
    await pending
    dropped.abort()

    mac.send(...answer(start.turn_id, 'Hello'))

    expect((await followAll(start.turn_id)).at(-1)!.type).toBe('response.completed')
    expect(await (await get(`/responses/${start.turn_id}`)).json()).toMatchObject({
      status: 'completed',
      output: [{ content: [{ text: 'Hello' }] }],
    })
    expect(await macRunning()).toBe('0')
  })

  test('followers get the same events whether they start with the task, mid-task or after it ended', async () => {
    const pending = post({ metadata: { harness_id: harnessId }, input: 'Say hello', stream: true })
    const start = await mac.next()
    const frames = answer(start.turn_id, 'Hello')
    mac.send(...frames.slice(0, 3))
    const reader = (await pending).body!.pipeThrough(new TextDecoderStream()).getReader()
    let body = ''
    while (!body.includes('response.output_item.added')) body += (await reader.read()).value

    const midTask = followAll(start.turn_id)
    mac.send(...frames.slice(3))
    for (let read = await reader.read(); !read.done; read = await reader.read()) body += read.value

    const streamed = eventsOf(body)
    expect(streamed.map(event => event.sequence_number)).toEqual(streamed.map((_, i) => i))
    expect(await midTask).toEqual(streamed)
    expect(await followAll(start.turn_id)).toEqual(streamed)
  })

  test('two clients continuing one session at once: one task runs, the other is refused 409 with its slot back', async () => {
    const first = await (await runTask({ input: 'Say hello' })).res.json()

    const tasks = [
      post({ input: 'One', previous_response_id: first.id }),
      post({ input: 'Two', previous_response_id: first.id }),
    ]
    const start = await mac.next()
    const refused = await Promise.race(tasks)

    expect(refused.status).toBe(409)
    expect((await refused.json()).error.code).toBe('session_busy')
    expect(await macRunning()).toBe('1')
    mac.send(...answer(start.turn_id, 'Hello'))
    expect((await Promise.all(tasks)).map(res => res.status).sort()).toEqual([200, 409])
    expect(await macRunning()).toBe('0')
  })

  test('after a failed task, the next task of the session runs', async () => {
    const pending = post({ metadata: { harness_id: harnessId }, input: 'Say hello' })
    const { turn_id } = await mac.next()
    mac.send(
      { type: 'turn.accepted', turn_id, seq: 0 },
      {
        type: 'turn.ended',
        turn_id,
        seq: 1,
        outcome: 'failed',
        error: { code: 'provider_error', message: 'overloaded' },
      }
    )
    const failed = await (await pending).json()

    const { res, start } = await runTask({ input: 'Again', previous_response_id: failed.id })

    expect(start.session_id).toBe(failed.metadata.session_id)
    expect(await res.json()).toMatchObject({ status: 'completed', previous_response_id: failed.id })
  })

  test('two tasks on one runner at once each get only their own answer and native session', async () => {
    const one = post({ metadata: { harness_id: harnessId }, input: 'One' })
    const startOne = await mac.next()
    const two = post({ metadata: { harness_id: harnessId }, input: 'Two' })
    const startTwo = await mac.next()
    const answerOne = answer(startOne.turn_id, 'First', 'native-one')
    const answerTwo = answer(startTwo.turn_id, 'Second', 'native-two')

    mac.send(...answerOne.flatMap((frame, i) => [frame, answerTwo[i]!]))

    const [first, second] = await Promise.all([(await one).json(), (await two).json()])
    expect(first.output).toMatchObject([{ content: [{ text: 'First' }] }])
    expect(second.output).toMatchObject([{ content: [{ text: 'Second' }] }])
    const { res, start } = await runTask({ input: 'Again', previous_response_id: second.id })
    expect(start.native_ref).toBe('native-two')
    await res.json()
  })

  test('a runner with every slot taken refuses the next task 503, and takes one again once a task ends', async () => {
    const one = post({ metadata: { harness_id: harnessId }, input: 'One' })
    const startOne = await mac.next()
    const two = post({ metadata: { harness_id: harnessId }, input: 'Two' })
    const startTwo = await mac.next()

    const full = await post({ metadata: { harness_id: harnessId }, input: 'Three' })

    expect(full.status).toBe(503)
    expect((await full.json()).error.code).toBe('harness_unavailable')
    mac.send(...answer(startOne.turn_id, 'Hello'))
    await (await one).json()
    const { res } = await runTask({ input: 'Four' })
    expect((await res.json()).status).toBe('completed')
    mac.send(...answer(startTwo.turn_id, 'Hello'))
    await (await two).json()
  })
})

describe('stopping a turn', () => {
  const stopped = (id: string, seq: number, reason: string) => ({
    type: 'turn.ended',
    turn_id: id,
    seq,
    outcome: 'stopped',
    reason,
  })

  const cancel = (path: string) =>
    fetch(`${origin}/api/v1${path}`, {
      method: 'POST',
      headers: { authorization: headers.authorization },
    }) as Promise<Answer>

  // a turn on a runner of its own, accepted, with a message begun and stored
  const startTurn = async (body: Record<string, unknown> = {}) => {
    const runner = await connectRunner()
    const pending = post({ metadata: { harness_id: await newHarness(runner.group) }, input: 'Work', ...body })
    const start = await runner.next()
    const id = start.turn_id as string
    runner.send(
      { type: 'turn.accepted', turn_id: id, seq: 0 },
      {
        type: 'turn.event',
        turn_id: id,
        seq: 1,
        event: { kind: 'item.added', index: 0, item: { type: 'message', content: [] } },
      },
      { type: 'turn.event', turn_id: id, seq: 2, event: { kind: 'text.delta', index: 0, delta: 'Half' } }
    )
    while ((await app.redis.xlen(`uhp:events:${id}`)) < 4) await Bun.sleep(10)
    return { runner, pending, start, id }
  }

  const runningOf = async (group: string) => {
    const [runner] = (await app.runnerRegistry.list({ limit: 1_000, offset: 0 })).items.filter(
      item => item.group === group
    )
    return app.redis.hget(`uhp:runner:${runner!.id}`, 'running')
  }

  test('cancel sends turn.cancel and answers in_progress at once; the runner stopping the turn ends it cancelled with its output so far', async () => {
    const { runner, pending, id } = await startTurn()

    const res = await cancel(`/responses/${id}/cancel`)
    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({ id, status: 'in_progress' })
    expect(await runner.next()).toEqual({ type: 'turn.cancel', turn_id: id })
    runner.send(stopped(id, 3, 'cancelled'))

    expect(await (await pending).json()).toMatchObject({
      status: 'cancelled',
      error: null,
      incomplete_details: null,
      output: [{ type: 'message', content: [{ text: 'Half' }] }],
    })
    expect((await followAll(id)).at(-1)).toMatchObject({ type: 'response.failed', response: { status: 'cancelled' } })
    expect(await runningOf(runner.group)).toBe('0')
  })

  test('cancelling a finished response answers it unchanged; an unknown one answers 404 response_not_found', async () => {
    const done = await (await runTask({ input: 'Say hello' })).res.json()

    const res = await cancel(`/responses/${done.id}/cancel`)
    const unknown = await cancel('/responses/resp_unknown/cancel')

    expect(res.status).toBe(200)
    expect(await res.json()).toEqual(done)
    expect(unknown.status).toBe(404)
    expect((await unknown.json()).error.code).toBe('response_not_found')
  })

  test('a turn its runner stopped for a spent budget ends incomplete with that budget as the reason', async () => {
    for (const reason of ['max_steps', 'timeout']) {
      const { runner, pending, id } = await startTurn()
      runner.send(stopped(id, 3, reason))

      expect(await (await pending).json()).toMatchObject({
        status: 'incomplete',
        incomplete_details: { reason },
        error: null,
      })
      expect((await followAll(id)).at(-1)!.type).toBe('response.incomplete')
    }
  })

  test("budgets: the request's, else the harness's, else the defaults, stored and sent in turn.start; the sandbox token lasts the turn's timeout", async () => {
    const getResponseBudget = async (id: string) =>
      (
        await app.db
          .select({ maxStep: uhpResponses.maxStep, timeoutSeconds: uhpResponses.timeoutSeconds })
          .from(uhpResponses)
          .where(eq(uhpResponses.id, id))
      )[0]
    const runner = await connectRunner()
    const harness = await newHarness(runner.group, {
      mcpServers: [{ name: 'sandbox' }],
      maxStep: 5,
      timeoutSeconds: 60,
    })
    const run = async (body: Record<string, unknown>) => {
      const pending = post({ metadata: { harness_id: harness }, input: 'Say hello', ...body })
      const start = await runner.next()
      runner.send(...answer(start.turn_id, 'Hello'))
      await (await pending).json()
      return start
    }

    const fromDefaults = (await runTask({ input: 'Say hello' })).start
    const fromHarness = await run({})
    const fromRequest = await run({ max_step: 7, timeout_seconds: 120 })

    expect(await getResponseBudget(fromDefaults.turn_id)).toEqual({ maxStep: 400, timeoutSeconds: 7200 })
    expect(await getResponseBudget(fromHarness.turn_id)).toEqual({ maxStep: 5, timeoutSeconds: 60 })
    expect(await getResponseBudget(fromRequest.turn_id)).toEqual({ maxStep: 7, timeoutSeconds: 120 })
    expect(fromDefaults).toMatchObject({ max_step: 400, timeout_seconds: 7200 })
    expect(fromHarness).toMatchObject({ max_step: 5, timeout_seconds: 60 })
    expect(fromRequest).toMatchObject({ max_step: 7, timeout_seconds: 120 })
    const { iat, exp } = decodeJwt(fromRequest.mcp_servers[0].headers.Authorization.slice('Bearer '.length))
    expect(exp! - iat!).toBe(120)
  })

  test('cancelling a session cancels its running response; idle when none runs; an unknown one answers 404', async () => {
    const { runner, pending, start, id } = await startTurn()

    const answered = cancel(`/sessions/${start.session_id}/cancel`)
    expect(await runner.next()).toEqual({ type: 'turn.cancel', turn_id: id })
    runner.send(stopped(id, 3, 'cancelled'))

    expect(await (await answered).json()).toEqual({ id: start.session_id, status: 'cancelled' })
    expect((await (await pending).json()).status).toBe('cancelled')
    expect(await (await cancel(`/sessions/${start.session_id}/cancel`)).json()).toEqual({
      id: start.session_id,
      status: 'idle',
    })
    const unknown = await cancel('/sessions/hsess_unknown/cancel')
    expect(unknown.status).toBe(404)
    expect((await unknown.json()).error.code).toBe('session_not_found')
  })

  test('a budget that is not a whole number of at least 1 answers 400 invalid_input naming it', async () => {
    for (const [param, value] of [
      ['max_step', 0],
      ['max_step', 1.5],
      ['max_step', 'many'],
      ['timeout_seconds', 0],
      ['timeout_seconds', -1],
    ] as const) {
      const res = await post({ metadata: { harness_id: harnessId }, input: 'Hi', [param]: value })

      expect(res.status).toBe(400)
      expect((await res.json()).error).toMatchObject({ type: 'invalid_request_error', code: 'invalid_input', param })
    }
  })

  test('cancelling twice sends turn.cancel each time and ends the response once', async () => {
    const { runner, pending, id } = await startTurn()

    const first = await cancel(`/responses/${id}/cancel`)
    const second = await cancel(`/responses/${id}/cancel`)
    expect(await runner.next()).toEqual({ type: 'turn.cancel', turn_id: id })
    expect(await runner.next()).toEqual({ type: 'turn.cancel', turn_id: id })
    runner.send(stopped(id, 3, 'cancelled'))

    expect((await first.json()).status).toBe('in_progress')
    expect((await second.json()).status).toBe('in_progress')
    expect((await (await pending).json()).status).toBe('cancelled')
    expect((await followAll(id)).filter(event => event.type.startsWith('response.failed'))).toHaveLength(1)
  })

  test('a turn that ends completed after the cancel was sent stays completed', async () => {
    const { runner, pending, id } = await startTurn()

    await cancel(`/responses/${id}/cancel`)
    expect(await runner.next()).toEqual({ type: 'turn.cancel', turn_id: id })
    runner.send({ type: 'turn.ended', turn_id: id, seq: 3, outcome: 'completed', model: 'claude-sonnet-5-5' })

    expect((await (await pending).json()).status).toBe('completed')
    expect((await followAll(id)).at(-1)!.type).toBe('response.completed')
  })

  test('a turn stopped with no reason ends cancelled', async () => {
    const { runner, pending, id } = await startTurn()

    runner.send({ type: 'turn.ended', turn_id: id, seq: 3, outcome: 'stopped' })

    expect(await (await pending).json()).toMatchObject({ status: 'cancelled', incomplete_details: null })
  })

  test('after a cancelled response, the next task of the session runs on its runner from its native session', async () => {
    const { runner, pending, id } = await startTurn()
    runner.send(
      {
        type: 'turn.event',
        turn_id: id,
        seq: 3,
        event: { kind: 'session', native_ref: 'native-c', model: 'claude-sonnet-5-5' },
      },
      stopped(id, 4, 'cancelled')
    )
    expect((await (await pending).json()).status).toBe('cancelled')

    const next = post({ previous_response_id: id, input: 'Go on' })
    const start = await runner.next()
    runner.send(...answer(start.turn_id, 'Done', 'native-c'))

    expect(start).toMatchObject({ type: 'turn.start', native_ref: 'native-c' })
    expect(await (await next).json()).toMatchObject({ status: 'completed', previous_response_id: id })
  })
})

describe('a runner reconnecting', () => {
  const runningOf = async (group: string) => {
    const [runner] = (await app.runnerRegistry.list({ limit: 1_000, offset: 0 })).items.filter(
      item => item.group === group
    )
    return app.redis.hget(`uhp:runner:${runner!.id}`, 'running')
  }

  test('each turn frame the server handles is acked with its seq on the socket it came on', async () => {
    const runner = await connectRunner()
    const pending = post({ metadata: { harness_id: await newHarness(runner.group) }, input: 'Say hello' })
    const start = await runner.next()
    runner.send(...answer(start.turn_id, 'Hello'))
    await (await pending).json()

    while (runner.acks.length < 7) await Bun.sleep(10)
    expect(runner.acks).toEqual([0, 1, 2, 3, 4, 5, 6].map(seq => ({ type: 'ack', turn_id: start.turn_id, seq })))
  })

  test("a reconnected runner's turn goes on: a frame sent again is not stored twice, and it ends with its whole output", async () => {
    const runner = await connectRunner()
    const pending = post({ metadata: { harness_id: await newHarness(runner.group) }, input: 'Work' })
    const { turn_id: id } = await runner.next()
    runner.send(
      { type: 'turn.accepted', turn_id: id, seq: 0 },
      {
        type: 'turn.event',
        turn_id: id,
        seq: 1,
        event: { kind: 'item.added', index: 0, item: { type: 'message', content: [] } },
      },
      { type: 'turn.event', turn_id: id, seq: 2, event: { kind: 'text.delta', index: 0, delta: 'Half' } }
    )
    while (runner.acks.length < 3) await Bun.sleep(10)
    runner.socket.close()

    const again = await connectRunner(runner.group, runner.token)
    expect(await runningOf(runner.group)).toBe('1')
    again.send(
      { type: 'turn.event', turn_id: id, seq: 2, event: { kind: 'text.delta', index: 0, delta: 'Half' } },
      { type: 'turn.event', turn_id: id, seq: 3, event: { kind: 'text.delta', index: 0, delta: ' done' } },
      { type: 'turn.ended', turn_id: id, seq: 4, outcome: 'stopped', reason: 'cancelled' }
    )

    expect(await (await pending).json()).toMatchObject({
      status: 'cancelled',
      output: [{ type: 'message', status: 'incomplete', content: [{ text: 'Half done' }] }],
    })
    const events = await followAll(id)
    expect(events.map(event => event.sequence_number)).toEqual(events.map((_, i) => i))
    expect(events.filter(event => event.type === 'response.output_text.delta').map(event => event.delta)).toEqual([
      'Half',
      ' done',
    ])
    while (again.acks.length < 3) await Bun.sleep(10)
    expect(again.acks.map(ack => ack.seq)).toEqual([2, 3, 4])
    expect(await runningOf(runner.group)).toBe('0')
  })

  test('a frame sent again for a turn that has ended is acked and dropped', async () => {
    const runner = await connectRunner()
    const pending = post({ metadata: { harness_id: await newHarness(runner.group) }, input: 'Say hello' })
    const start = await runner.next()
    runner.send(...answer(start.turn_id, 'Hello'))
    const done = await (await pending).json()
    runner.socket.close()
    const stored = await app.redis.xlen(`uhp:events:${done.id}`)

    const again = await connectRunner(runner.group, runner.token)
    again.send({ type: 'turn.event', turn_id: done.id, seq: 4, event: { kind: 'text.delta', index: 0, delta: 'llo' } })

    while (!again.acks.length) await Bun.sleep(10)
    expect(again.acks).toEqual([{ type: 'ack', turn_id: done.id, seq: 4 }])
    expect(await app.redis.xlen(`uhp:events:${done.id}`)).toBe(stored)
    expect(await runningOf(runner.group)).toBe('0')
  })

  test('a turn whose turn.accepted was lost while the socket was down goes on with the frames sent again', async () => {
    const runner = await connectRunner()
    const pending = post({ metadata: { harness_id: await newHarness(runner.group) }, input: 'Say hello' })
    const { turn_id } = await runner.next()
    // the socket is down when the CLI starts, so nothing reaches the server
    runner.socket.close()

    // the runner sends every frame not acked again, turn.accepted first
    const again = await connectRunner(runner.group, runner.token)
    again.send(...answer(turn_id, 'Hello'))

    expect(await (await pending).json()).toMatchObject({
      status: 'completed',
      output: [{ content: [{ text: 'Hello' }] }],
    })
    again.socket.close()
  })

  test('a pod that did not start the turn adopts it from its stored events, and keeps uhp:frame-seq', async () => {
    const runner = await connectRunner()
    const { id: runnerId } = (await app.runnerRegistry.verify(runner.token))!
    const pending = post({ metadata: { harness_id: await newHarness(runner.group) }, input: 'Work' })
    const { turn_id: id } = await runner.next()
    runner.send(
      { type: 'turn.accepted', turn_id: id, seq: 0 },
      {
        type: 'turn.event',
        turn_id: id,
        seq: 1,
        event: { kind: 'item.added', index: 0, item: { type: 'message', content: [] } },
      },
      { type: 'turn.event', turn_id: id, seq: 2, event: { kind: 'text.delta', index: 0, delta: 'Half' } }
    )
    while (runner.acks.length < 3) await Bun.sleep(10)
    expect(await app.redis.get(`uhp:frame-seq:${id}`)).toBe('2')

    // the recorder of another pod, which never saw the turn start
    const other = createUhpTurnRecorder({
      db: app.db,
      responses: app.uhp.responses,
      redis: app.redis,
      runners: app.runnerRegistry,
      graceMs: app.config.UHP_RUNNER_GRACE_MS,
    })
    const acked: number[] = []
    const receive = (frame: Frame) =>
      other.receive(runnerId, { ...frame, reply: () => {}, ack: () => acked.push(frame.seq) } as never)
    receive({ type: 'turn.event', turn_id: id, seq: 2, event: { kind: 'text.delta', index: 0, delta: 'Half' } })
    receive({ type: 'turn.event', turn_id: id, seq: 3, event: { kind: 'text.delta', index: 0, delta: ' done' } })
    receive({ type: 'turn.ended', turn_id: id, seq: 4, outcome: 'stopped', reason: 'cancelled' })

    expect(await (await pending).json()).toMatchObject({
      status: 'cancelled',
      output: [{ type: 'message', content: [{ text: 'Half done' }] }],
    })
    while (acked.length < 3) await Bun.sleep(10)
    expect(acked).toEqual([2, 3, 4])
    const events = await followAll(id)
    const [added] = events.filter(event => event.type === 'response.output_item.added')
    expect(events.filter(event => event.type === 'response.output_text.delta')).toMatchObject([
      { item_id: added!.item.id, delta: 'Half' },
      { item_id: added!.item.id, delta: ' done' },
    ])
    expect(await app.redis.get(`uhp:frame-seq:${id}`)).toBeNull()
    runner.socket.close()
  })
})

describe('GET /api/v1/responses/{id}', () => {
  test('an unknown response answers 404 response_not_found', async () => {
    const res = await get('/responses/resp_unknown')

    expect(res.status).toBe(404)
    expect((await res.json()).error.code).toBe('response_not_found')
  })

  const follow = async (id: string, query = '', fields: Record<string, string> = {}) => {
    const res = await fetch(`${origin}/api/v1/responses/${id}?stream=true${query}`, {
      headers: { authorization: headers.authorization, ...fields },
    })
    expect(res.headers.get('content-type')).toBe('text/event-stream')
    return eventsOf(await res.text())
  }

  test('?stream=true streams the events from 0, after starting_after, or after Last-Event-ID, to the terminal one', async () => {
    const done = await (await runTask({ input: 'Say hello' })).res.json()

    const all = await follow(done.id)
    const fromQuery = await follow(done.id, '&starting_after=2')
    const fromHeader = await follow(done.id, '', { 'last-event-id': '2' })

    expect(all.map(event => event.sequence_number)).toEqual(all.map((_, i) => i))
    expect(all.at(-1)).toMatchObject({ type: 'response.completed', response: done })
    expect(fromQuery).toEqual(all.slice(3))
    expect(fromHeader).toEqual(all.slice(3))
    expect(await follow(done.id, `&starting_after=${all.at(-1)!.sequence_number}`)).toEqual([])
  })

  test('background: true answers in_progress at once; a follower then gets the events live, to the end', async () => {
    const res = await post({ metadata: { harness_id: harnessId }, input: 'Say hello', background: true })
    const start = await mac.next()
    const created = await res.json()
    const following = follow(created.id)
    mac.send(...answer(start.turn_id, 'Hello'))

    expect(created).toMatchObject({ id: start.turn_id, status: 'in_progress', output: [] })
    expect(created.metadata.ignored_fields).toBeUndefined()
    const events = await following
    expect(events[0]).toMatchObject({ type: 'response.created', sequence_number: 0 })
    expect(events.at(-1)).toMatchObject({ type: 'response.completed', response: { status: 'completed' } })
  })

  test("after a task's events expire, the stream is its terminal event alone, with its sequence_number", async () => {
    const done = await (await runTask({ input: 'Say hello' })).res.json()
    const terminal = (await follow(done.id)).at(-1)!
    await app.redis.del(`uhp:events:${done.id}`)

    expect(await follow(done.id)).toEqual([terminal])
    expect(await follow(done.id, `&starting_after=${terminal.sequence_number}`)).toEqual([])
  })

  test('streaming an unknown response answers 404; a starting_after or Last-Event-ID below 0 or not a number answers 400', async () => {
    const done = await (await runTask({ input: 'Say hello' })).res.json()

    const unknown = await get('/responses/resp_unknown?stream=true')
    const query = await get(`/responses/${done.id}?stream=true&starting_after=-1`)
    const header = (await fetch(`${origin}/api/v1/responses/${done.id}?stream=true`, {
      headers: { authorization: headers.authorization, 'last-event-id': 'abc' },
    })) as Answer

    expect(unknown.status).toBe(404)
    expect((await unknown.json()).error.code).toBe('response_not_found')
    expect(query.status).toBe(400)
    expect((await query.json()).error).toMatchObject({ code: 'invalid_input', param: 'starting_after' })
    expect(header.status).toBe(400)
    expect((await header.json()).error).toMatchObject({ code: 'invalid_input', param: 'last-event-id' })
  })
})

describe('POST /api/v1/responses with an Idempotency-Key', () => {
  const body = { metadata: { harness_id: harnessId }, input: 'Say hello' }

  test('a repeat of a key answers the first response and starts nothing: while it runs, streamed from 0, and after it ended', async () => {
    const key = crypto.randomUUID()
    const first = postKeyed(key, body)
    const start = await mac.next()

    const background = await (await postKeyed(key, { ...body, background: true })).json()
    const waiting = postKeyed(key, body)
    const streaming = postKeyed(key, { ...body, stream: true })
    mac.send(...answer(start.turn_id, 'Hello'))
    const done = await (await first).json()

    expect(background).toMatchObject({ id: start.turn_id, status: 'in_progress' })
    expect(await (await waiting).json()).toEqual(done)
    const streamed = eventsOf(await (await streaming).text())
    expect(streamed[0]).toMatchObject({ type: 'response.created', sequence_number: 0 })
    expect(streamed.at(-1)).toMatchObject({ type: 'response.completed', response: done })
    expect(await (await postKeyed(key, body)).json()).toEqual(done)
    expect(await macRunning()).toBe('0')
  })

  test('two requests with one key at once start one task', async () => {
    const key = crypto.randomUUID()
    const both = [postKeyed(key, body), postKeyed(key, body)]
    const start = await mac.next()
    mac.send(...answer(start.turn_id, 'Hello'))

    for (const res of both) expect((await (await res).json()).id).toBe(start.turn_id)
    expect(await macRunning()).toBe('0')
  })

  test('a request refused before its response was created keeps no key', async () => {
    const group = `macs-${crypto.randomUUID().slice(0, 8)}`
    const refusedBody = { metadata: { harness_id: await newHarness(group, { defaultModel: null }) }, input: 'Hi' }
    const key = crypto.randomUUID()

    expect((await postKeyed(key, refusedBody)).status).toBe(503)
    const runner = await connectRunner(group)
    const pending = postKeyed(key, refusedBody)
    const start = await runner.next()
    runner.send(...answer(start.turn_id, 'Hello'))

    expect(await (await pending).json()).toMatchObject({ id: start.turn_id, status: 'completed' })
    runner.socket.close()
  })

  test("another user's key is their own: the same key starts a new task", async () => {
    const [other] = await app.db
      .insert(users)
      .values({ email: `${crypto.randomUUID()}@example.com`, passwordHash: 'x' })
      .returning({ id: users.id })
    const otherHeaders = {
      ...headers,
      authorization: `Bearer ${await app.services.tokens.create(other!.id, { name: 'ci', expiresInDays: null })}`,
    }
    const key = crypto.randomUUID()
    const first = postKeyed(key, body)
    const firstStart = await mac.next()
    mac.send(...answer(firstStart.turn_id, 'Hello'))
    await first

    const second = postKeyed(key, body, otherHeaders)
    const secondStart = await mac.next()
    mac.send(...answer(secondStart.turn_id, 'Hello'))

    expect(secondStart.turn_id).not.toBe(firstStart.turn_id)
    expect((await (await second).json()).id).toBe(secondStart.turn_id)
  })

  test('a key over 255 characters answers 400 invalid_input', async () => {
    const res = await postKeyed('k'.repeat(256), body)

    expect(res.status).toBe(400)
    expect((await res.json()).error).toMatchObject({ code: 'invalid_input', param: 'idempotency-key' })
  })
})

describe('DELETE /api/v1/responses/{id}', () => {
  const remove = (id: string) =>
    fetch(`${origin}/api/v1/responses/${id}`, {
      method: 'DELETE',
      headers: { authorization: headers.authorization },
    }) as Promise<Answer>
  const postEmpty = (path: string) =>
    fetch(`${origin}/api/v1${path}`, {
      method: 'POST',
      headers: { authorization: headers.authorization },
    }) as Promise<Answer>

  test('a deleted response answers 404 to reads, cancel, its key and as a previous_response_id, and leaves the list', async () => {
    const key = crypto.randomUUID()
    const body = { metadata: { harness_id: harnessId }, input: 'Say hello' }
    const pending = postKeyed(key, body)
    const start = await mac.next()
    mac.send(...answer(start.turn_id, 'Hello'))
    const done = await (await pending).json()

    const deleted = await remove(done.id)

    expect(deleted.status).toBe(200)
    expect(await deleted.json()).toEqual({ id: done.id, object: 'response', deleted: true })
    const answers = [
      await get(`/responses/${done.id}`),
      await get(`/responses/${done.id}/input_items`),
      await get(`/responses/${done.id}?stream=true`),
      await postEmpty(`/responses/${done.id}/cancel`),
      await postKeyed(key, body),
      await post({ input: 'Again', previous_response_id: done.id }),
      await remove(done.id),
    ]
    for (const res of answers) {
      expect(res.status).toBe(404)
      expect((await res.json()).error.code).toBe('response_not_found')
    }
    const { items } = await app.uhp.responses.list({ limit: 1_000, offset: 0 })
    expect(items.map(item => item.id)).not.toContain(done.id)
  })

  test('a response deleted before its turn.accepted is cancelled: its runner gets turn.cancel, and the slot is given back', async () => {
    const pending = post({ metadata: { harness_id: harnessId }, input: 'Say hello' })
    const start = await mac.next()

    expect((await remove(start.turn_id)).status).toBe(200)
    mac.send(answer(start.turn_id, 'Hello')[0]!)

    expect(await mac.next()).toEqual({ type: 'turn.cancel', turn_id: start.turn_id })
    mac.send({ type: 'turn.ended', turn_id: start.turn_id, seq: 1, outcome: 'stopped', reason: 'cancelled' })
    expect(await (await pending).json()).toMatchObject({ status: 'cancelled' })
    expect(await macRunning()).toBe('0')
  })

  test('a running response deleted after its turn.accepted goes on to its end and gives its slot back; a session cancel answers idle', async () => {
    const pending = post({ metadata: { harness_id: harnessId }, input: 'Say hello' })
    const start = await mac.next()
    const frames = answer(start.turn_id, 'Hello')
    mac.send(frames[0]!)
    while (!(await app.redis.exists(`uhp:frame-seq:${start.turn_id}`))) await Bun.sleep(10)

    expect((await remove(start.turn_id)).status).toBe(200)
    expect(await (await postEmpty(`/sessions/${start.session_id}/cancel`)).json()).toEqual({
      id: start.session_id,
      status: 'idle',
    })
    mac.send(...frames.slice(1))

    expect(await (await pending).json()).toMatchObject({ status: 'completed' })
    const [row] = await app.db
      .select({ status: uhpResponses.status, output: uhpResponses.output })
      .from(uhpResponses)
      .where(eq(uhpResponses.id, start.turn_id))
    expect(row).toMatchObject({ status: 'completed', output: [{ content: [{ text: 'Hello' }] }] })
    expect(await macRunning()).toBe('0')
  })

  test('an unknown response answers 404 response_not_found', async () => {
    const res = await remove('resp_unknown')

    expect(res.status).toBe(404)
    expect((await res.json()).error.code).toBe('response_not_found')
  })
})

describe('app.uhp.responses.list', () => {
  test('lists responses newest first with their harness and creator, a page at a time, with the total', async () => {
    const first = await (await runTask({ input: 'One' })).res.json()
    const second = await (await runTask({ input: 'Two' })).res.json()

    const { items, total } = await app.uhp.responses.list({ limit: 2, offset: 0 })

    expect(items.map(item => item.id)).toEqual([second.id, first.id])
    expect(items[0]).toMatchObject({
      harness: 'Web dev',
      status: 'completed',
      model: 'claude-sonnet-5-5',
      sessionId: second.metadata.session_id,
      previousResponseId: null,
      createdBy: user!.email,
    })
    expect((await app.uhp.responses.list({ limit: 1, offset: 1 })).items.map(item => item.id)).toEqual([first.id])
    expect(total).toBe(await app.db.$count(uhpResponses, isNull(uhpResponses.deletedAt)))
  })
})
