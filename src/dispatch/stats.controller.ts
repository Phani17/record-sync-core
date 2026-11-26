import { Controller, Get, Query } from '@nestjs/common'
import { DeadLetters } from './dead-letters'
import { Dispatcher } from './dispatcher'
import { Stats } from './stats'

@Controller()
export class StatsController {
  constructor(
    private stats: Stats,
    private deadLetters: DeadLetters,
    private dispatcher: Dispatcher,
  ) {}

  @Get('stats')
  get() {
    const lanes = this.dispatcher
      .lanesSnapshot()
      .sort((a, b) => b.waiting - a.waiting)
      .slice(0, 20)
    return { ...this.stats.snapshot(), deadLetters: this.deadLetters.count, busiestLanes: lanes }
  }

  @Get('dead-letters')
  list(@Query('limit') limit?: string) {
    return this.deadLetters.list(Math.min(1_000, limit ? Number(limit) : 100))
  }
}
