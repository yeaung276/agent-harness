import { z } from 'zod'

const Ref = z.int().min(1).describe('A ref from the last page read')

export const WaitFor = z
  .object({
    selector: z.string().min(1).describe('CSS selector of an element to wait for').optional(),
    text: z.string().min(1).describe('Text to wait for on the page').optional(),
    timeout_ms: z.int().min(1).max(60_000).describe('How long to wait, 10000 by default').optional(),
  })
  .optional()

export const NavigateArgs = z.object({
  url: z.string().min(1).max(4000).describe('A URL, or a path like / of the app launch_app started'),
  until: WaitFor,
})

export const ReadArgs = z.object({
  max_chars: z.int().min(1).max(100_000).optional(),
  wait_for: WaitFor,
})

export const ClickArgs = z.object({ ref: Ref, wait_for: WaitFor })

export const TypeArgs = z.object({
  ref: Ref,
  text: z.string().max(10_000),
  submit: z.boolean().describe('Press Enter after typing').optional(),
  wait_for: WaitFor,
})

export const ScreenshotArgs = z.object({})

export const RunArgs = z.object({
  code: z.string().min(1).max(100_000).describe("The body of async (page) => { … }, with Playwright's page"),
  timeout_ms: z.int().min(1000).max(120_000).describe('How long it may run, 60000 by default').optional(),
})
