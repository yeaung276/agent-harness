export const RENEW_UNLESS_TAKEN = `
local held = redis.call('hget', KEYS[1], 'connectionId')
if held and held ~= ARGV[1] then return 0 end
redis.call('hset', KEYS[1], 'pod', ARGV[2], 'connectionId', ARGV[1], 'slots', ARGV[4])
return redis.call('pexpire', KEYS[1], ARGV[3])`

export const DELETE_IF_HOLDS =
  "if redis.call('hget', KEYS[1], 'connectionId') == ARGV[1] then return redis.call('del', KEYS[1]) end return 0"

// raises running while it is below slots, and notes when
export const TAKE_SLOT = `
local slots = tonumber(redis.call('hget', KEYS[1], 'slots') or '0')
local running = tonumber(redis.call('hget', KEYS[1], 'running') or '0')
if running >= slots then return 0 end
redis.call('hincrby', KEYS[1], 'running', 1)
redis.call('hset', KEYS[1], 'lastTurnAt', ARGV[1])
return 1`

// lowers running while the key exists and it is above 0
export const RELEASE_SLOT = `
if tonumber(redis.call('hget', KEYS[1], 'running') or '0') > 0 then return redis.call('hincrby', KEYS[1], 'running', -1) end
return 0`
