import { afterAll, describe, expect, test } from 'bun:test'

import { loadConfig } from '../../../../src/config.ts'
import { users } from '../../../../src/db/schema.ts'
import { buildTestApp } from '../../../test-app.ts'

const app = await buildTestApp(loadConfig({ ...process.env, NODE_ENV: 'test', LOG_LEVEL: 'silent' }))

const [user] = await app.db
  .insert(users)
  .values({ email: `${crypto.randomUUID()}@example.com`, passwordHash: 'x' })
  .returning({ id: users.id })
const token = await app.services.tokens.create(user!.id, { name: 'ci', expiresInDays: null })

afterAll(async () => {
  await app.close()
})

const call = (url: string, headers: Record<string, string> = {}) =>
  app.inject({ url: `/api/v1${url}`, headers: { authorization: `Bearer ${token}`, ...headers } })

describe('UHP discovery, versions and errors', () => {
  test('discovery names 2026-10-19 as its only version and the core capabilities', async () => {
    const res = await call('/uhp')

    expect(res.statusCode).toBe(200)
    expect(res.headers['uhp-version']).toBe('2026-10-19')
    const discovery = res.json()
    expect(discovery).toMatchObject({
      object: 'uhp.discovery',
      protocol: 'uhp',
      versions: ['2026-10-19'],
      default_version: '2026-10-19',
      conformance_class: 'core',
      implementation: { name: 'Code-Harness' },
    })
    expect(discovery.capabilities).toMatchObject({
      streaming: true,
      sessions: true,
      cancellation: true,
      harness_management: true,
    })
  })

  test('a call asking for 2026-10-19 is served as it', async () => {
    const res = await call('/uhp', { 'uhp-version': '2026-10-19' })

    expect(res.statusCode).toBe(200)
    expect(res.headers['uhp-version']).toBe('2026-10-19')
  })

  test('a call asking for another version is refused with 400 and the supported versions', async () => {
    const res = await call('/uhp', { 'uhp-version': '1999-01-01' })

    expect(res.statusCode).toBe(400)
    expect(res.headers['uhp-version']).toBe('2026-10-19')
    expect(res.json()).toEqual({
      error: {
        type: 'invalid_request_error',
        code: 'unsupported_protocol_version',
        message: 'This server speaks UHP 2026-10-19 only.',
        param: null,
        detail: { supported: ['2026-10-19'] },
      },
    })
  })

  test('a call without a token, or with a bad one, is refused with 401 in a UHP error body', async () => {
    const none = await app.inject({ url: '/api/v1/uhp' })
    const bad = await app.inject({ url: '/api/v1/uhp', headers: { authorization: 'Bearer pat_wrong' } })

    for (const [res, code] of [
      [none, 'missing_credential'],
      [bad, 'invalid_credential'],
    ] as const) {
      expect(res.statusCode).toBe(401)
      expect(res.headers['uhp-version']).toBe('2026-10-19')
      expect(res.headers['www-authenticate']).toBe('Bearer')
      expect(res.json().error).toMatchObject({ type: 'authentication_error', code, param: null, detail: null })
    }
  })

  test('an unknown harness answers 404 harness_not_found in a UHP error body', async () => {
    const res = await call('/harnesses/chrn_uhpconformancenosuchharness00')

    expect(res.statusCode).toBe(404)
    expect(res.headers['uhp-version']).toBe('2026-10-19')
    expect(res.json()).toEqual({
      error: {
        type: 'invalid_request_error',
        code: 'harness_not_found',
        message: "No harness with id 'chrn_uhpconformancenosuchharness00'.",
        param: null,
        detail: null,
      },
    })
  })

  test('a field of the wrong type answers 400 invalid_input naming the field', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/harnesses',
      headers: { authorization: `Bearer ${token}` },
      payload: { name: 'Web dev', base: 'codex', runnerGroup: 'macs', maxStep: 'many' },
    })

    expect(res.statusCode).toBe(400)
    expect(res.json().error).toMatchObject({ type: 'invalid_request_error', code: 'invalid_input', param: 'maxStep' })
  })

  test('a body that is not JSON answers 400 invalid_input', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/harnesses',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      payload: '{"name":',
    })

    expect(res.statusCode).toBe(400)
    expect(res.json().error).toMatchObject({ code: 'invalid_input' })
  })
})
