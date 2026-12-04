import type { FastifyInstance } from 'fastify'
import type { Static } from 'typebox'
import type { z } from 'zod'

import { forward } from '../api/forward.ts'
import type { BrowserSession, Screenshot } from '../api/schemas/browser.ts'
import {
  ClickArgs,
  NavigateArgs,
  ReadArgs,
  RunArgs,
  ScreenshotArgs,
  TypeArgs,
  type WaitFor,
} from './schemas/browser.ts'
import { type Session, toolResult } from './utils/tool-result.utils.ts'

const waitForOf = (waitFor: z.infer<typeof WaitFor>) =>
  waitFor && { selector: waitFor.selector, text: waitFor.text, timeoutMs: waitFor.timeout_ms }

// a workspace's browser tools, on the browser the MCP session keeps, or a new one
export const browser = (app: FastifyInstance) => {
  const createBrowser = async (id: string) => {
    const workspace = await app.services.workspaces.get(id)
    const browser = (await forward(app, await app.services.placement.session(null, id), '/internal/chromium/session', {
      userId: workspace.createdBy.id,
      workspaceId: id,
      record: false,
    })) as Static<typeof BrowserSession>
    return browser.id
  }

  const call = async (id: string, path: string, body: Record<string, unknown>, session: Session) => {
    let { browserId } = (await session.get()) as { browserId?: string }
    if (!browserId) {
      browserId = await createBrowser(id)
      await session.update({ browserId })
    }
    const worker = await app.services.placement.session(browserId, id)
    return forward(app, worker, path, { ...body, sessionId: browserId })
  }

  return {
    browser_navigate: {
      description:
        "Open a URL in the workspace's browser and answer the page: title, URL, status, text and numbered refs. A path like / opens the app launch_app started. With until, it waits after loading until the page shows it.",
      input: NavigateArgs,
      run: toolResult(async (id: string, { url, until }: z.infer<typeof NavigateArgs>, { session }) =>
        JSON.stringify(await call(id, '/internal/chromium/navigate', { url, until: waitForOf(until) }, session))
      ),
    },

    browser_read: {
      description:
        "Read the browser's page: title, URL, text, cut at max_chars, and numbered refs. With wait_for, it waits until the page shows it first.",
      input: ReadArgs,
      run: toolResult(async (id: string, { max_chars, wait_for }: z.infer<typeof ReadArgs>, { session }) =>
        JSON.stringify(
          await call(id, '/internal/chromium/read', { maxChars: max_chars, waitFor: waitForOf(wait_for) }, session)
        )
      ),
    },

    browser_click: {
      description:
        'Click the element with this ref and answer the page after. With wait_for, it waits after the click until the page shows it; error says when it never did.',
      input: ClickArgs,
      run: toolResult(async (id: string, { ref, wait_for }: z.infer<typeof ClickArgs>, { session }) =>
        JSON.stringify(await call(id, '/internal/chromium/click', { ref, waitFor: waitForOf(wait_for) }, session))
      ),
    },

    browser_type: {
      description:
        'Type text into the field with this ref, or pick the option with this text in a select, and answer the page after. With wait_for, it waits after typing until the page shows it; error says when it never did.',
      input: TypeArgs,
      run: toolResult(async (id: string, { ref, text, submit, wait_for }: z.infer<typeof TypeArgs>, { session }) =>
        JSON.stringify(
          await call(id, '/internal/chromium/type', { ref, text, submit, waitFor: waitForOf(wait_for) }, session)
        )
      ),
    },

    browser_run: {
      description:
        "Run Playwright code against the browser's page: code is the body of async (page) => { … }, and what it returns is the result. Answers result, error and durationMs; code that throws or runs out of time answers its error.",
      input: RunArgs,
      run: toolResult(async (id: string, { code, timeout_ms }: z.infer<typeof RunArgs>, { session }) =>
        JSON.stringify(await call(id, '/internal/chromium/run', { code, timeoutMs: timeout_ms }, session))
      ),
    },

    browser_screenshot: {
      description: "Take a PNG screenshot of the browser's page. It is also saved in the workspace, at the path given.",
      input: ScreenshotArgs,
      run: toolResult(async (id: string, _args: z.infer<typeof ScreenshotArgs>, { session }) => {
        const { png, path } = (await call(id, '/internal/chromium/screenshot', {}, session)) as Static<
          typeof Screenshot
        >
        return [
          { type: 'image' as const, data: png, mimeType: 'image/png' },
          ...(path ? [{ type: 'text' as const, text: `Saved to ${path}` }] : []),
        ]
      }),
    },
  }
}
