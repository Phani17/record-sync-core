import { Module } from '@nestjs/common'
import { CrmModule } from '../crm/crm.module'
import { SyncState } from '../sync-state/sync-state'
import { DeadLetters } from './dead-letters'
import { Dispatcher } from './dispatcher'
import { Stats } from './stats'
import { StatsController } from './stats.controller'

@Module({
  imports: [CrmModule],
  providers: [
    Dispatcher,
    SyncState,
    { provide: Stats, useFactory: () => new Stats() },
    { provide: DeadLetters, useFactory: () => new DeadLetters() },
  ],
  controllers: [StatsController],
  exports: [Dispatcher, DeadLetters, CrmModule],
})
export class DispatchModule {}
