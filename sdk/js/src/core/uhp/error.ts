import { HarnessError } from '../error'

export class UhpError extends HarnessError {
  override readonly name: string = 'UhpError'
}
