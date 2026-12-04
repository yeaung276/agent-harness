import { afterAll, expect, mock, test } from 'bun:test'
import type { AddressInfo } from 'node:net'

import { z } from 'zod'

import { loadConfig } from '../../../src/config.ts'
import { toolResult } from '../../../src/routes/mcp/utils/tool-result.utils.ts'

// a tool on the session in place of the browser tools: it merges count or tag into the session and answers the session
mock.module('../../../src/routes/mcp/browser.ts', () => ({
  browser: () => ({
    session_touch: {
      description: 'Count a call, or set a tag, in the session.',
      input: z.object({ tag: z.string().optional() }),
      run: toolResult(async (_id: string, { tag }: { tag?: string }, { session }) => {
        if (tag) await session.update({ tag })
        else await session.update({ count: (((await session.get()).count as number | undefined) ?? 0) + 1 })
        return JSON.stringify(await session.get())
      }),
    },
  }),
}))

const { buildTestApp } = await import('../../test-app.ts')

const config = loadConfig({ ...process.env, NODE_ENV: 'test', LOG_LEVEL: 'silent' })

// two server pods; their Redis clients share one Redis, as ioredis-mock shares data on the same host and port
const startPod = async () => {
  const app = await buildTestApp(config)
  await app.listen({ port: 0, host: '127.0.0.1' })
  return { app, origin: `http://127.0.0.1:${(app.server.address() as AddressInfo).port}` }
}
const podA = await startPod()
const podB = await startPod()

afterAll(async () => {
  await podA.app.close()
  await podB.app.close()
})

const workspaceId = crypto.randomUUID()
const token = await podA.app.services.tokens.issueTemporaryToken({
  subject: `resp_${crypto.randomUUID()}`,
  workspaceId,
  expiresInSeconds: 900,
})

const post = (origin: string, body: Record<string, unknown>, sessionId?: string) =>
  fetch(`${origin}/mcp/sandboxes/${workspaceId}`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'mcp-protocol-version': '2025-06-18',
      ...(sessionId ? { 'mcp-session-id': sessionId } : {}),
    },
    body: JSON.stringify(body),
  })

const initialize = async (origin: string) => {
  const response = await post(origin, {
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'agent', version: '1.0.0' } },
  })
  expect(response.status).toBe(200)
  const sessionId = response.headers.get('mcp-session-id')!
  expect(sessionId).toBeString()
  return sessionId
}

const touch = async (origin: string, sessionId: string, args: Record<string, unknown> = {}) => {
  const response = await post(
    origin,
    { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'session_touch', arguments: args } },
    sessionId
  )
  expect(response.status).toBe(200)
  const { result } = (await response.json()) as { result: { content: { text: string }[] } }
  return JSON.parse(result.content[0]!.text)
}

test('a session pod A opens is served by pod B, and each update merges into it', async () => {
  const sessionId = await initialize(podA.origin)
  expect((await post(podB.origin, { jsonrpc: '2.0', method: 'notifications/initialized' }, sessionId)).status).toBe(202)

  expect(await touch(podB.origin, sessionId)).toEqual({ count: 1 })
  expect(await touch(podA.origin, sessionId, { tag: 'x' })).toEqual({ count: 1, tag: 'x' })
  expect(await touch(podB.origin, sessionId)).toEqual({ count: 2, tag: 'x' })
  expect(await podA.app.redis.ttl(`mcp:session:${sessionId}`)).toBeGreaterThan(0)
})

test('two sessions keep their own state', async () => {
  const first = await initialize(podA.origin)
  const second = await initialize(podB.origin)

  expect(await touch(podA.origin, first)).toEqual({ count: 1 })
  expect(await touch(podA.origin, second)).toEqual({ count: 1 })
  expect(await touch(podB.origin, first)).toEqual({ count: 2 })
})

test('a request other than initialize without Mcp-Session-Id answers 400', async () => {
  const response = await post(podB.origin, {
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/call',
    params: { name: 'session_touch', arguments: {} },
  })
  expect(response.status).toBe(400)
})
