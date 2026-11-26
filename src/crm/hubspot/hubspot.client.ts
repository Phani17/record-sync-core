import { Caller, caller, ignoreNotFound } from '../client-helpers'
import { CrmName } from '../../changes/change'
import { CrmClient } from '../crm-client'
import { Contact } from '../contact'
import { FakeCrm } from '../fake/fake-crm'
import { classify, requireId } from '../http'
import { validator } from '../validate'
import { toHubspot } from './hubspot.mapper'
import { HubspotContact, hubspotContactSchema } from './hubspot.schema'

const check = validator<HubspotContact>(hubspotContactSchema, 'HubSpot contact')

// HubSpot's errors follow HTTP conventions (429 + Retry-After for its rolling 10 second
// limit), so the default classify() is enough; no translate of our own like Salesforce's.
export class HubspotClient implements CrmClient<HubspotContact> {
  readonly name = CrmName.Hubspot
  private call: Caller

  constructor(
    private api: FakeCrm,
    timeoutMs = 10_000,
  ) {
    this.call = caller(timeoutMs, classify)
  }

  // Pure, no network: map our Contact to HubSpot's shape and validate it against
  // hubspotContactSchema. Returns the payload; throws Rejected if it wouldn't be accepted.
  prepare(contact: Contact) {
    return check(toHubspot(contact))
  }

  // Create-or-update keyed on the ops_id unique property. Returns HubSpot's numeric id as a
  // string; throws Retryable if the response has none (requireId).
  upsert(tenant: string, ourId: string, payload: HubspotContact) {
    // POST /crm/v3/objects/contacts/batch/upsert with idProperty=ops_id (a batch of one)
    return this.call(() => this.api.upsert(tenant, ourId, payload)).then(requireId)
  }

  // PATCH /crm/v3/objects/contacts/{id}. Throws NotFound if it was deleted on their side.
  update(tenant: string, crmId: string, payload: HubspotContact) {
    return this.call(() => this.api.update(tenant, crmId, payload))
  }

  // DELETE /crm/v3/objects/contacts/{id}. Already gone (404) counts as done.
  remove(tenant: string, crmId: string) {
    return ignoreNotFound(this.call(() => this.api.remove(tenant, crmId)))
  }

  // GET /crm/v3/objects/contacts/{ourId}?idProperty=ops_id; undefined if there's no such record.
  findId(tenant: string, ourId: string) {
    return this.call(() => this.api.findByOurId(tenant, ourId))
  }
}
