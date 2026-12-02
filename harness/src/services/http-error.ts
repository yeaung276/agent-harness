export class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string
  ) {
    super(message)
  }
}

// a UHP error: answered as { error: { type, code, message, param, detail } }
export class UhpError extends HttpError {
  constructor(
    status: number,
    readonly code: string,
    message: string,
    readonly param: string | null = null,
    readonly detail: Record<string, unknown> | null = null
  ) {
    super(status, message)
  }
}
