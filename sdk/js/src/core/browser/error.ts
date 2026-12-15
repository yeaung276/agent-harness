import { HarnessError } from '../error'

export class BrowserError extends HarnessError {
  override readonly name: string = 'BrowserError'
}
