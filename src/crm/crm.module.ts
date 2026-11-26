import { Module } from '@nestjs/common'
import { CrmName } from '../changes/change'
import { CONFIG, Config } from '../config'
import { CRM_CLIENTS, CrmClients } from './crm-client'
import { FakeCrm, fakeHubspot, fakeSalesforce } from './fake/fake-crm'
import { HubspotClient } from './hubspot/hubspot.client'
import { SalesforceClient } from './salesforce/salesforce.client'

export const SALESFORCE_API = Symbol('SALESFORCE_API')
export const HUBSPOT_API = Symbol('HUBSPOT_API')

const fakeFailureRate = () => Number(process.env.FAKE_FAILURE_RATE ?? 0)

// Everything provider-specific is wired here. The *_API providers are MOCKS (crm/fake); real
// HTTP clients would replace them and nothing above this module changes. CrmClients is a
// Record<CrmName, CrmClient>, so adding a name to CrmName without a client here won't compile.
@Module({
  providers: [
    {
      provide: SALESFORCE_API,
      useFactory: () => fakeSalesforce({ latencyMs: [20, 80], failureRate: fakeFailureRate() }),
    },
    {
      provide: HUBSPOT_API,
      useFactory: () => fakeHubspot({ latencyMs: [30, 120], failureRate: fakeFailureRate() }),
    },
    {
      provide: CRM_CLIENTS,
      inject: [CONFIG, SALESFORCE_API, HUBSPOT_API],
      useFactory: (config: Config, sf: FakeCrm, hs: FakeCrm): CrmClients => ({
        [CrmName.Salesforce]: new SalesforceClient(sf, config.callTimeoutMs),
        [CrmName.Hubspot]: new HubspotClient(hs, config.callTimeoutMs),
      }),
    },
  ],
  exports: [CRM_CLIENTS, SALESFORCE_API, HUBSPOT_API],
})
export class CrmModule {}
