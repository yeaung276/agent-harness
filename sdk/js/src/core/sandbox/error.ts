import { HarnessError } from '../error'

export class SandboxError extends HarnessError {
  override readonly name: string = 'SandboxError'
}
