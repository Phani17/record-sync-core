import { BadRequestException, PipeTransform } from '@nestjs/common'
import { Rejected } from '../crm/errors'
import { validator } from '../crm/validate'

// Reject bad input upfront, so it never takes a queue slot.
export class SchemaPipe<T> implements PipeTransform<unknown, T> {
  private check: (data: unknown) => T

  constructor(schema: object, input: string) {
    this.check = validator<T>(schema, input)
  }

  // Runs before the controller method. Returns the body typed as T if it matches the schema;
  // otherwise throws BadRequestException (HTTP 400) with every ajv error, and nothing reaches
  // the dispatcher.
  transform(value: unknown): T {
    try {
      return this.check(value)
    } catch (err) {
      if (err instanceof Rejected) {
        throw new BadRequestException({ message: err.message, errors: err.details })
      }
      throw err
    }
  }
}
