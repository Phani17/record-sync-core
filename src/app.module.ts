import { Module } from '@nestjs/common'
import { ChangesModule } from './changes/changes.module'
import { ConfigModule } from './config.module'

// changes/     POST /changes - stands in for the CDC / Kafka consumer
// dispatch/    the scheduler: lanes, queues, token buckets, retries, dead letters, stats
// crm/         CrmClient + Salesforce adapter (mapping, schemas). Fake CRM APIs live
//              in crm/fake and are wired in crm.module.ts - the only place real clients would go
// rules/       per-tenant rules that decide create / update / delete / skip
// sync-state/  our id <-> crm id, last pushed hash, last version (in memory)
@Module({
  imports: [ConfigModule, ChangesModule],
})
export class AppModule {}
