import { randomBytes } from 'node:crypto'

import { UhpError } from '../../http-error.ts'

const ID_PREFIX = 'chrn_'

export const newHarnessId = () => ID_PREFIX + randomBytes(16).toString('hex')

export const invalid = (param: string, message: string) => new UhpError(422, 'invalid_input', message, param)

export const notFound = (id: string) => new UhpError(404, 'harness_not_found', `No harness with id '${id}'.`)
