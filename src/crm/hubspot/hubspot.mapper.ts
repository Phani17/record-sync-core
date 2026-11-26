import { Contact, Lifecycle } from '../contact'
import { toE164 } from '../phone'
import { HubspotContact, HubspotStage } from './hubspot.schema'

// HubSpot has no churned stage. 'other' is the closest; on the way back we read 'other' as
// churned, which is wrong if someone set it by hand in HubSpot. Good enough until the tenant
// maps a custom property.
const stages: Record<Lifecycle, HubspotStage> = {
  [Lifecycle.Lead]: HubspotStage.Lead,
  [Lifecycle.Customer]: HubspotStage.Customer,
  [Lifecycle.Churned]: HubspotStage.Other,
}

// Stages someone may have set by hand in HubSpot, read back as the closest of ours.
const fromStage: Partial<Record<HubspotStage, Lifecycle>> = {
  [HubspotStage.Customer]: Lifecycle.Customer,
  [HubspotStage.Evangelist]: Lifecycle.Customer,
  [HubspotStage.Other]: Lifecycle.Churned,
}

// Returns the HubSpot contact payload for our contact. Differences from Salesforce: no
// required last name, email lowercased (HubSpot dedupes on it case-insensitively), company is
// a plain property rather than a related Account, our id goes in the ops_id property.
export const toHubspot = (c: Contact): HubspotContact => {
  const p: HubspotContact['properties'] = {
    email: c.email.toLowerCase(),
    lifecyclestage: stages[c.lifecycle],
    ops_id: c.id,
  }
  if (c.firstName) p.firstname = c.firstName
  if (c.lastName) p.lastname = c.lastName
  // a bad phone shouldn't block the rest of the record from syncing
  const phone = toE164(c.phone)
  if (phone) p.phone = phone
  if (c.company) p.company = c.company
  return { properties: p }
}

// Back to our shape (inbound sync). Unknown stages become a lead. HubSpot sends empty
// strings for cleared properties, so those become undefined.
export const fromHubspot = (raw: HubspotContact, modifiedAt: string): Contact => {
  const p = raw.properties
  return {
    id: p.ops_id,
    firstName: p.firstname || undefined,
    lastName: p.lastname || undefined,
    email: p.email,
    phone: p.phone || undefined,
    company: p.company || undefined,
    lifecycle: fromStage[p.lifecyclestage] ?? Lifecycle.Lead,
    updatedAt: modifiedAt,
  }
}
