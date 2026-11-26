import { Contact, Lifecycle } from '../contact'
import { toE164 } from '../phone'
import { SalesforceContact, SalesforceStage } from './salesforce.schema'

// Salesforce won't save a Contact without a LastName. Plenty of our contacts only have an
// email, so send a placeholder rather than dropping the whole record.
const NO_LAST_NAME = '[not provided]'

const stages: Record<Lifecycle, SalesforceStage> = {
  [Lifecycle.Lead]: SalesforceStage.Lead,
  [Lifecycle.Customer]: SalesforceStage.CustomerActive,
  [Lifecycle.Churned]: SalesforceStage.CustomerChurned,
}

// Returns the Salesforce Contact payload for our contact: placeholder LastName if missing,
// FirstName cut to 40, phone as E.164 (dropped if unparseable), company as Account.Name,
// lifecycle mapped to a stage, our id as Ops_Id__c (the upsert key).
export const toSalesforce = (c: Contact): SalesforceContact => {
  const out: SalesforceContact = {
    LastName: c.lastName?.trim() || NO_LAST_NAME,
    Email: c.email,
    Lifecycle_Stage__c: stages[c.lifecycle],
    Ops_Id__c: c.id,
  }
  if (c.firstName) out.FirstName = c.firstName.slice(0, 40)
  // a bad phone shouldn't block the rest of the record from syncing
  const phone = toE164(c.phone)
  if (phone) out.Phone = phone
  if (c.company) out.Account = { Name: c.company }
  return out
}

export const fromSalesforce = (raw: SalesforceContact, modifiedAt: string): Contact => {
  const lifecycle = (Object.keys(stages) as Lifecycle[]).find(
    (k) => stages[k] === raw.Lifecycle_Stage__c,
  )
  return {
    id: raw.Ops_Id__c,
    firstName: raw.FirstName,
    lastName: raw.LastName === NO_LAST_NAME ? undefined : raw.LastName,
    email: raw.Email,
    phone: raw.Phone,
    company: raw.Account?.Name,
    lifecycle: lifecycle ?? Lifecycle.Lead,
    updatedAt: modifiedAt,
  }
}
