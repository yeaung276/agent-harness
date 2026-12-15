export type HarnessErrorCode =
  | 'INVALID_REQUEST'
  | 'AUTHENTICATION_FAILED'
  | 'NOT_FOUND'
  | 'CONFLICT'
  | 'TOO_LARGE'
  | 'RATE_LIMITED'
  | 'UPSTREAM_FAILED'
  | 'UNAVAILABLE'
  | 'TIMEOUT'
  | 'NETWORK_ERROR'
  | 'UNKNOWN'

export class HarnessError extends Error {
  override readonly name: string = 'HarnessError'

  constructor(
    message: string,
    readonly code: HarnessErrorCode,
    readonly status: number | null = null,
    options?: ErrorOptions
  ) {
    super(message, options)
  }
}
