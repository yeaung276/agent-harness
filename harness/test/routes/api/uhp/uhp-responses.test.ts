import { afterAll, describe, expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import type { AddressInfo } from 'node:net'
import { hostname, tmpdir } from 'node:os'
import { join } from 'node:path'

import { eq } from 'drizzle-orm'
import { decodeJwt } from 'jose'

import { loadConfig } from '../../../../src/config.ts'
import { uhpResponses, users } from '../../../../src/db/schema.ts'
import { SUBPROTOCOL } from '../../../../src/plugins/runner-registry.ts'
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

// a runner of a new group, connected and welcomed; its frames arrive in order through next()
const connectRunner = async (group = `macs-${crypto.randomUUID().slice(0, 8)}`) => {
  const token = await app.runnerRegistry.create(user!.id, group, 'mac-1')
  const socket = new WebSocket(`${origin.replace('http', 'ws')}/uhp/runner`, {
    headers: { authorization: `Bearer ${token}` },
    protocols: [SUBPROTOCOL],
  })
  const frames: Frame[] = []
  const waiting: ((frame: Frame) => void)[] = []
  socket.addEventListener('message', event => {
    const frame = JSON.parse(String(event.data))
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
  expect(await next()).toMatchObject({ type: 'welcome' })
  return { group, socket, next, send }
}

// a runner that last said hello, whose uhp:runner key names pod, with no socket on this pod
const registerRunner = async (group: string, pod: string) => {
  const token = await app.runnerRegistry.create(user!.id, group, 'mac-1')
  const { id } = (await app.runnerRegistry.verify(token))!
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

// what a runner sends for a turn that answers text
const answer = (turnId: string, text: string, nativeRef = 'native-1') => [
  { type: 'turn.accepted', turn_id: turnId },
  {
    type: 'turn.event',
    turn_id: turnId,
    seq: 0,
    event: { kind: 'session', native_ref: nativeRef, model: 'claude-sonnet-5-5' },
  },
  {
    type: 'turn.event',
    turn_id: turnId,
    seq: 1,
    event: { kind: 'item.added', index: 0, item: { type: 'message', content: [] } },
  },
  { type: 'turn.event', turn_id: turnId, seq: 2, event: { kind: 'text.delta', index: 0, delta: text.slice(0, 2) } },
  { type: 'turn.event', turn_id: turnId, seq: 3, event: { kind: 'text.delta', index: 0, delta: text.slice(2) } },
  {
    type: 'turn.event',
    turn_id: turnId,
    seq: 4,
    event: { kind: 'item.done', index: 0, item: { type: 'message', content: [{ type: 'output_text', text }] } },
  },
  {
    type: 'turn.ended',
    turn_id: turnId,
    seq: 5,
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
      { type: 'turn.accepted', turn_id },
      event(0, { kind: 'item.added', index: 0, item: { type: 'reasoning', summary: [] } }),
      event(1, { kind: 'reasoning.delta', index: 0, delta: 'Look first.' }),
      event(2, {
        kind: 'item.done',
        index: 0,
        item: { type: 'reasoning', summary: [{ type: 'summary_text', text: 'Look first.' }] },
      }),
      event(3, {
        kind: 'item.added',
        index: 1,
        item: { type: 'function_call', call_id: 'toolu_1', name: 'Bash', arguments: '' },
      }),
      event(4, { kind: 'arguments.delta', index: 1, delta: '{"command":"ls"}' }),
      event(5, {
        kind: 'item.done',
        index: 1,
        item: { type: 'function_call', call_id: 'toolu_1', name: 'Bash', arguments: '{"command":"ls"}' },
      }),
      event(6, {
        kind: 'item.added',
        index: 2,
        item: { type: 'function_call_output', call_id: 'toolu_1', output: 'a.ts' },
      }),
      event(7, {
        kind: 'item.done',
        index: 2,
        item: { type: 'function_call_output', call_id: 'toolu_1', output: 'a.ts' },
      }),
      { type: 'turn.ended', turn_id, seq: 8, outcome: 'completed' }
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
      { type: 'turn.accepted', turn_id },
      {
        type: 'turn.ended',
        turn_id,
        seq: 0,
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

  test.skip('a runner socket closing mid-turn fails the turn ch_runner_lost, keeping its output, and frees the session', async () => {
    const lost = await connectRunner()
    const pending = post({ metadata: { harness_id: await newHarness(lost.group) }, input: 'Say hello' })
    const { turn_id } = await lost.next()
    lost.send(...answer(turn_id, 'Hello').slice(0, 4))
    await Bun.sleep(50)

    lost.socket.close()

    const response = await (await pending).json()
    expect(response).toMatchObject({
      status: 'failed',
      error: { type: 'server_error', code: 'ch_runner_lost' },
      output: [{ type: 'message', status: 'incomplete', content: [{ text: 'He' }] }],
    })
    expect(await app.redis.exists(`uhp:busy:${response.metadata.session_id}`)).toBe(0)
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

  test.skip("drops a runner's frames for another runner's turn", async () => {
    const other = await connectRunner()
    const pending = post({ metadata: { harness_id: harnessId }, input: 'Say hello' })
    const { turn_id } = await mac.next()

    other.send(...answer(turn_id, 'Hijacked'))
    mac.send(...answer(turn_id, 'Hello'))

    const response = await (await pending).json()
    expect(response).toMatchObject({ status: 'completed', output: [{ content: [{ text: 'Hello' }] }] })
    other.socket.close()
  })

  test.skip('a turn.start no pod can take fails ch_runner_lost at once', async () => {
    const group = `macs-${crypto.randomUUID().slice(0, 8)}`
    const runnerId = await registerRunner(group, 'gone-pod')

    const res = await post({ input: 'Hi', metadata: { harness_id: await newHarness(group) } })

    expect(await res.json()).toMatchObject({ status: 'failed', error: { code: 'ch_runner_lost' } })
    expect(await app.redis.hget(`uhp:runner:${runnerId}`, 'running')).toBe('0')
  })

  test.skip('a turn.start whose runner never answers turn.accepted fails ch_runner_lost after 10 s', async () => {
    // this pod gets the frame but holds no socket of the runner, so it drops it
    const group = `macs-${crypto.randomUUID().slice(0, 8)}`
    await registerRunner(group, hostname())

    const res = await post({ input: 'Hi', metadata: { harness_id: await newHarness(group) } })

    expect(await res.json()).toMatchObject({ status: 'failed', error: { code: 'ch_runner_lost' } })
  }, 15_000)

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
      { type: 'turn.accepted', turn_id },
      {
        type: 'turn.ended',
        turn_id,
        seq: 0,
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
      { type: 'turn.accepted', turn_id: id },
      {
        type: 'turn.event',
        turn_id: id,
        seq: 0,
        event: { kind: 'item.added', index: 0, item: { type: 'message', content: [] } },
      },
      { type: 'turn.event', turn_id: id, seq: 1, event: { kind: 'text.delta', index: 0, delta: 'Half' } }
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
    runner.send(stopped(id, 2, 'cancelled'))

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
      runner.send(stopped(id, 2, reason))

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
    runner.send(stopped(id, 2, 'cancelled'))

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
    runner.send(stopped(id, 2, 'cancelled'))

    expect((await first.json()).status).toBe('in_progress')
    expect((await second.json()).status).toBe('in_progress')
    expect((await (await pending).json()).status).toBe('cancelled')
    expect((await followAll(id)).filter(event => event.type.startsWith('response.failed'))).toHaveLength(1)
  })

  test('a turn that ends completed after the cancel was sent stays completed', async () => {
    const { runner, pending, id } = await startTurn()

    await cancel(`/responses/${id}/cancel`)
    expect(await runner.next()).toEqual({ type: 'turn.cancel', turn_id: id })
    runner.send({ type: 'turn.ended', turn_id: id, seq: 2, outcome: 'completed', model: 'claude-sonnet-5-5' })

    expect((await (await pending).json()).status).toBe('completed')
    expect((await followAll(id)).at(-1)!.type).toBe('response.completed')
  })

  test('a turn stopped with no reason ends cancelled', async () => {
    const { runner, pending, id } = await startTurn()

    runner.send({ type: 'turn.ended', turn_id: id, seq: 2, outcome: 'stopped' })

    expect(await (await pending).json()).toMatchObject({ status: 'cancelled', incomplete_details: null })
  })

  test('after a cancelled response, the next task of the session runs on its runner from its native session', async () => {
    const { runner, pending, id } = await startTurn()
    runner.send(
      {
        type: 'turn.event',
        turn_id: id,
        seq: 2,
        event: { kind: 'session', native_ref: 'native-c', model: 'claude-sonnet-5-5' },
      },
      stopped(id, 3, 'cancelled')
    )
    expect((await (await pending).json()).status).toBe('cancelled')

    const next = post({ previous_response_id: id, input: 'Go on' })
    const start = await runner.next()
    runner.send(...answer(start.turn_id, 'Done', 'native-c'))

    expect(start).toMatchObject({ type: 'turn.start', native_ref: 'native-c' })
    expect(await (await next).json()).toMatchObject({ status: 'completed', previous_response_id: id })
  })
})

describe('GET /api/v1/responses/{id}', () => {
  test('an unknown response answers 404 response_not_found', async () => {
    const res = await get('/responses/resp_unknown')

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
    expect(total).toBe(await app.db.$count(uhpResponses))
  })
})
