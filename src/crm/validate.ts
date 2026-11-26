import Ajv from 'ajv'
import addFormats from 'ajv-formats'
import { Rejected } from './errors'

const ajv = new Ajv({ allErrors: true })
addFormats(ajv)

// Compile once, throw Rejected with the ajv errors attached so they end up in the dead letter.
// Returns a check function: given data, returns it typed as T, or throws Rejected.
// `input` names what's being checked in the error message ('change', 'Salesforce contact').
export const validator = <T>(schema: object, input: string) => {
  const check = ajv.compile(schema)
  return (data: unknown): T => {
    if (!check(data)) {
      throw new Rejected(
        `${input} failed validation: ${ajv.errorsText(check.errors)}`,
        check.errors,
      )
    }
    return data as T
  }
}
