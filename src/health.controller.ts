import { Controller, Get, HttpException } from '@nestjs/common'
import { Dispatcher } from './dispatch/dispatcher'
import { ChangeResult } from './dispatch/dispatcher-helpers'

// Readiness for the load balancer / k8s. Goes unready as soon as we start draining
@Controller('health')
export class HealthController {
  constructor(private dispatcher: Dispatcher) {}

  @Get()
  check() {
    if (this.dispatcher.draining) throw new HttpException({ status: ChangeResult.Draining }, 503)
    return { status: 'ok', lanes: this.dispatcher.laneCount }
  }
}
