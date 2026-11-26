import { Module } from '@nestjs/common'
import { DispatchModule } from '../dispatch/dispatch.module'
import { HealthController } from '../health.controller'
import { ChangesController } from './changes.controller'

@Module({
  imports: [DispatchModule],
  controllers: [ChangesController, HealthController],
})
export class ChangesModule {}
