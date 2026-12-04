import { z } from 'zod'

const Command = z.string().min(1)
const Env = z.record(z.string(), z.string()).describe('Extra environment variables').optional()

export const ExecArgs = z.object({
  command: Command,
  timeout_ms: z.int().min(1).max(240_000).optional(),
  env: Env,
})

export const LaunchAppArgs = z.object({
  command: Command,
  port: z.int().min(1).max(65_535),
  env: Env,
})

export const AppLogsArgs = z.object({ tail: z.int().min(1).max(1000).optional() })

export const StopAppArgs = z.object({})
