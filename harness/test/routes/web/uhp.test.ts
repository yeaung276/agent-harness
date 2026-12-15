import { afterAll, describe, expect, test } from 'bun:test'
import type { AddressInfo } from 'node:net'

import { loadConfig } from '../../../src/config.ts'
import { users } from '../../../src/db/schema.ts'
import { SUBPROTOCOL } from '../../../src/plugins/runner-registry.ts'
import { buildTestApp } from '../../test-app.ts'

type Frame = Record<string, any>

const MODEL = 'claude-sonnet-5-5'

const app = await buildTestApp(loadConfig({ ...process.env, NODE_ENV: 'test', LOG_LEVEL: 'silent' }))
await app.listen({ port: 0, host: '127.0.0.1' })

const origin = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`

afterAll(async () => {
  await app.close()
})

// a new user, logged in: the cookie the UHP page's calls carry
const email = `${crypto.randomUUID()}@example.com`
const [user] = await app.db
  .insert(users)
  .values({ email, passwordHash: await Bun.password.hash('secret-password', 'argon2id') })
  .returning({ id: users.id })
const login = await app.inject({
  method: 'POST',
  url: '/login',
  headers: { 'content-type': 'application/x-www-form-urlencoded' },
  payload: new URLSearchParams({ email, password: 'secret-password' }).toString(),
})
const cookie = `sid=${login.cookies.find(each => each.name === 'sid')!.value}`

// a runner of a new group, connected and welcomed; the turn.start frames it gets arrive through nextStart()
const group = `macs-${crypto.randomUUID().slice(0, 8)}`
const socket = new WebSocket(`${origin.replace('http', 'ws')}/uhp/runner`, {
  headers: { authorization: `Bearer ${(await app.runnerRegistry.create(user!.id, group, 'mac-1')).token}` },
  protocols: [SUBPROTOCOL],
})
const starts: ((frame: Frame) => void)[] = []
const welcomed = new Promise(resolve =>
  socket.addEventListener('message', event => {
    const frame = JSON.parse(String(event.data))
    if (frame.type === 'welcome') resolve(frame)
    if (frame.type === 'turn.start') starts.shift()?.(frame)
  })
)
await new Promise(resolve => socket.addEventListener('open', resolve, { once: true }))
socket.send(
  JSON.stringify({
    type: 'hello',
    runner_version: '0.1.0',
    hostname: 'mac-1',
    os: 'darwin-arm64',
    slots: 1,
    bases: [{ base: 'claude-code', version: '2.1.261', ready: true, models: [{ id: MODEL, default: true }] }],
  })
)
await welcomed
const nextStart = () => new Promise<Frame>(resolve => starts.push(resolve))

const harness = await app.uhp.harnesses.create(user!.id, {
  name: 'Web dev',
  base: 'claude-code',
  runnerGroup: group,
  defaultModel: MODEL,
})

// the page's create: the dialog's fields as POST /uhp/responses takes them
const create = (body: Record<string, unknown>) =>
  fetch(`${origin}/uhp/responses`, {
    method: 'POST',
    headers: { cookie, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })

const getJson = async (path: string) =>
  (await fetch(`${origin}${path}`, { headers: { cookie } })).json() as Promise<Frame>

describe('UHP page, Responses tab', () => {
  test('a user picks a harness and model, watches the response stream in, and opens its details', async () => {
    const { models } = await getJson(`/uhp/harnesses/${harness.id}/models`)
    expect(models).toEqual([{ id: MODEL, available: true, default: true }])

    const pending = create({
      input: 'Say hello',
      model: MODEL,
      instructions: 'Be brief.',
      metadata: { harness_id: harness.id, ticket: 'ENG-1' },
      stream: true,
      store: true,
    })
    const { turn_id } = await nextStart()
    socket.send(JSON.stringify({ type: 'turn.accepted', turn_id, seq: 0 }))
    socket.send(
      JSON.stringify({
        type: 'turn.event',
        turn_id,
        seq: 1,
        event: {
          kind: 'item.done',
          index: 0,
          item: { type: 'message', content: [{ type: 'output_text', text: 'Hi' }] },
        },
      })
    )
    socket.send(JSON.stringify({ type: 'turn.ended', turn_id, seq: 2, outcome: 'completed', model: MODEL }))

    const res = await pending
    expect(res.headers.get('content-type')).toBe('text/event-stream')
    const events = (await res.text())
      .split('\n')
      .filter(line => line.startsWith('data: '))
      .map(line => JSON.parse(line.slice(6)) as Frame)
    expect(events[0]!.type).toBe('response.created')
    const terminal = events.at(-1)!
    expect(terminal).toMatchObject({
      type: 'response.completed',
      response: { id: turn_id, metadata: { harness_id: harness.id, ticket: 'ENG-1' } },
    })

    expect(await getJson(`/uhp/responses/${turn_id}`)).toEqual({
      response: terminal.response,
      input_items: {
        object: 'list',
        data: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Say hello' }] }],
      },
    })
    const tab = await (await fetch(`${origin}/uhp/responses`, { headers: { cookie } })).text()
    expect(tab).toContain(`data-show="${turn_id}"`)
  })

  test('a refused create answers its status and the message the dialog shows', async () => {
    const res = await create({ input: 'Say hello', metadata: {}, stream: true })

    expect(res.status).toBe(400)
    expect(((await res.json()) as Frame).message).toBe('A first task names its harness in metadata.harness_id.')
  })
})
