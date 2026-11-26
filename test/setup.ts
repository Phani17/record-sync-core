import { ConsoleLogger } from '@nestjs/common'

// the dispatcher warns on purpose (outages, rate limits); keep test output readable
beforeAll(() => {
  for (const level of ['log', 'warn', 'error'] as const) {
    jest.spyOn(ConsoleLogger.prototype, level).mockImplementation(() => undefined)
  }
})
