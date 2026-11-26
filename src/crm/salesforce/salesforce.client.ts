import { Caller, caller, ignoreNotFound } from '../client-helpers'
import { CrmName } from '../../changes/change'
import { CrmClient } from '../crm-client'
import { Contact } from '../contact'
import { RateLimited } from '../errors'
import { FakeCrm, HttpError } from '../fake/fake-crm'
import { classify, requireId } from '../http'
import { validator } from '../validate'
import { toSalesforce } from './salesforce.mapper'
import { SalesforceContact, salesforceContactSchema } from './salesforce.schema'

const check = validator<SalesforceContact>(salesforceContactSchema, 'Salesforce contact')

export class SalesforceClient implements CrmClient<SalesforceContact> {
  readonly name = CrmName.Salesforce
  private call: Caller

  constructor(
    private api: FakeCrm,
    timeoutMs = 10_000,
  ) {
    this.call = caller(timeoutMs, translate)
  }

  // Pure, no network: map our Contact to Salesforce's shape and validate it against
  // salesforceContactSchema. Returns the payload; throws Rejected if it wouldn't be accepted.
  prepare(contact: Contact) {
    return check(toSalesforce(contact))
  }

  // Create-or-update keyed on our external id. Returns the Salesforce id ('003…'); throws
  // Retryable if the response has none (requireId).
  upsert(tenant: string, ourId: string, payload: SalesforceContact) {
    // PATCH /sobjects/Contact/Ops_Id__c/{ourId}
    return this.call(() => this.api.upsert(tenant, ourId, payload)).then(requireId)
  }

  // Update by Salesforce id. Throws NotFound if it was deleted on their side.
  update(tenant: string, crmId: string, payload: SalesforceContact) {
    return this.call(() => this.api.update(tenant, crmId, payload))
  }

  // Delete by Salesforce id. Already gone (404) counts as done.
  remove(tenant: string, crmId: string) {
    return ignoreNotFound(this.call(() => this.api.remove(tenant, crmId)))
  }

  // Look up the Salesforce id by our external id; undefined if there's no such record.
  // Used to delete a record whose create we sent but never heard back about.
  findId(tenant: string, ourId: string) {
    return this.call(() => this.api.findByOurId(tenant, ourId))
  }
}

// An exhausted API quota comes back as a 403 with this error code, not a 429. Treat it as a
// rate limit, or every record during a quota squeeze would be dead lettered as "forbidden".
// Returns RateLimited(1s) for that case; everything else goes through the generic classify().
const translate = (err: unknown) => {
  if (err instanceof HttpError && err.status === 403) {
    const codes = Array.isArray(err.body) ? err.body.map((e: any) => e?.errorCode) : []
    if (codes.includes('REQUEST_LIMIT_EXCEEDED'))
      return new RateLimited(1_000, 'REQUEST_LIMIT_EXCEEDED')
  }
  return classify(err)
}
