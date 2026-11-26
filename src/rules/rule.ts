import { Contact } from '../crm/contact'

// Pre-configured per tenant (and optionally per CRM). Decides whether a change becomes a
// CRM create/update/delete or is skipped entirely before it ever costs us an API call.
// What to do in the CRM when the record is deleted in OUR system:
//   Delete - delete the CRM copy too
//   Ignore - leave the CRM copy alone (e.g. sales wants to keep history of churned contacts)
export const OnDelete = {
  Delete: 'delete',
  Ignore: 'ignore',
} as const
export type OnDelete = (typeof OnDelete)[keyof typeof OnDelete]

// What to do in the CRM when a record still exists on our side but no longer matches `when`
// (e.g. a rule of "only customers" and the contact goes customer → churned):
//   Delete - remove the CRM copy, it's out of scope now
//   Keep   - leave the last synced copy in the CRM and stop updating it
// A record that never matched was never sent, so either way nothing is sent for it.
export const OnLeave = {
  Delete: 'delete',
  Keep: 'keep',
} as const
export type OnLeave = (typeof OnLeave)[keyof typeof OnLeave]

// One check on the contact. `exists`: the field is present and not '' (or absent, if false).
// `in`: the field's value is one of these. Both given = both must hold.
export interface Condition {
  field: keyof Contact
  in?: string[]
  exists?: boolean
}

export interface Rule {
  // all conditions must match for the record to be synced (empty = sync everything)
  when: Condition[]
  // record deleted on our side
  onDelete: OnDelete
  // record used to match `when` and no longer does (e.g. lead -> churned)
  onLeave: OnLeave
}
