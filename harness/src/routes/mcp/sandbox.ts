import type { FastifyInstance } from 'fastify'
import type { Static } from 'typebox'
import type { z } from 'zod'

import { HttpError } from '../../services/http-error.ts'
import type { Need } from '../../services/placement/index.ts'
import { readRedisLog } from '../../services/sandbox/log.ts'
import { launchLogKey } from '../../services/sandbox/manager.ts'
import { forward } from '../api/forward.ts'
import type { ExecResult } from '../api/schemas/sandbox.ts'
import { AppLogsArgs, ExecArgs, LaunchAppArgs, StopAppArgs } from './schemas/sandbox.ts'
import { toolResult } from './utils/tool-result.utils.ts'

const APP_LOG_LINES = 200

export const sandbox = (app: FastifyInstance) => {
  // the worker running the workspace, or the one to run it on, as the call needs
  const workerOf = async (workspaceId: string, need: Need) => {
    await app.services.workspaces.get(workspaceId)

    return app.services.placement.workspace(workspaceId, need)
  }

  return {
    exec: {
      description:
        "Run a shell command with bash in the workspace root, inside the workspace's sandbox. Answers its exit code and output. It stops after timeout_ms, 2 minutes by default.",
      input: ExecArgs,
      run: toolResult(async (id: string, { command, timeout_ms, env }: z.infer<typeof ExecArgs>) => {
        const { exitCode, output, timedOut } = (await forward(
          app,
          await workerOf(id, 'any'),
          '/internal/sandbox/exec',
          {
            command,
            timeoutMs: timeout_ms,
            env,
            workspaceId: id,
          }
        )) as Static<typeof ExecResult>
        return `exit code ${exitCode ?? 'none'}${timedOut ? ', timed out' : ''}\n${output}`
      }),
    },

    launch_app: {
      description:
        "Start the workspace's app in the background with command, listening on port (PORT is set to it). Answers once it listens, with the URL a person opens it at.",
      input: LaunchAppArgs,
      run: toolResult(async (id: string, { command, port, env }: z.infer<typeof LaunchAppArgs>) => {
        await forward(app, await workerOf(id, 'new'), '/internal/sandbox/launch', {
          command,
          port,
          env,
          workspaceId: id,
        })
        return `The app is running at ${app.proxy.urlOf(id)}`
      }),
    },

    app_logs: {
      description: "The last lines of the app's output, 200 by default.",
      input: AppLogsArgs,
      run: toolResult(async (id: string, { tail }: z.infer<typeof AppLogsArgs>) => {
        await app.services.workspaces.get(id)
        return (await readRedisLog(app.redis, launchLogKey(id), tail ?? APP_LOG_LINES)).join('\n')
      }),
    },

    stop_app: {
      description: "Stop the workspace's app.",
      input: StopAppArgs,
      run: toolResult(async (id: string, _args: z.infer<typeof StopAppArgs>) => {
        const worker = await workerOf(id, 'running').catch(err => {
          if (err instanceof HttpError && err.status === 409) return null
          throw err
        })

        if (worker) await forward(app, worker, '/internal/sandbox/stop', { workspaceId: id })
        else await app.services.workspaces.setStatus(id, 'stopped')
        return 'Done'
      }),
    },
  }
}
