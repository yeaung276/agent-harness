import type { Redis } from 'ioredis'

import type { Session } from './tool-result.utils.ts'

const SESSION_TTL_SECONDS = 7200

// an MCP session's state, a Redis hash with a JSON value per key; update merges its keys in
export const createSessionStore = (redis: Redis, sessionId: string): Session => {
  const key = `mcp:session:${sessionId}`
  return {
    get: async () =>
      Object.fromEntries(Object.entries(await redis.hgetall(key)).map(([field, value]) => [field, JSON.parse(value)])),
    update: async patch => {
      await redis
        .multi()
        .hset(key, Object.fromEntries(Object.entries(patch).map(([field, value]) => [field, JSON.stringify(value)])))
        .expire(key, SESSION_TTL_SECONDS)
        .exec()
    },
  }
}
