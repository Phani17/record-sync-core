import { Change, CrmName, OpType } from '../changes/change'
import { Config } from '../config'
import { Contact } from '../crm/contact'
import { Condition, OnDelete, OnLeave, Rule } from './rule'

export const Decision = {
  Upsert: 'upsert',
  Delete: 'delete',
  Skip: 'skip',
} as const
export type Decision = (typeof Decision)[keyof typeof Decision]

// Returns the rule for this tenant on this CRM. Most specific wins: 'acme:salesforce', then
// 'acme', then 'default'.
export const ruleFor = (config: Config, tenant: string, crm: CrmName): Rule => {
  return config.rules[`${tenant}:${crm}`] ?? config.rules[tenant] ?? config.rules.default
}

// Returns what a change should become in the CRM:
//   delete op           → onDelete: Delete → Decision.Delete, Ignore → Decision.Skip
//   matches `when`      → Decision.Upsert (generatePlan later picks upsert / update / unchanged)
//   doesn't match       → onLeave: Delete → Decision.Delete, Keep → Decision.Skip
// "Doesn't match" + Delete for a record never synced is harmless: generatePlan turns it into
// Skip(neverSynced), so it costs no call.
//
// Examples:
// | Rule                                   | Change                         | decide() returns                     | What happens                                    |
// |----------------------------------------|--------------------------------|--------------------------------------|-------------------------------------------------|
// | default                                | create with an email           | Upsert                               | synced                                          |
// | default                                | update removes the email       | no match, onLeave: Keep → Skip       | Salesforce keeps the old copy, no call          |
// | default                                | delete                         | onDelete: Delete → Delete            | Salesforce copy deleted                         |
// | t3: only customer, onLeave: Delete     | customer → churned             | no match, onLeave: Delete → Delete   | Salesforce copy removed                         |
// | t3                                     | a lead that was never customer | Delete                               | generatePlan: Skip(neverSynced), no call        |
// | onDelete: Ignore                       | delete                         | Skip                                 | Salesforce copy stays (e.g. churned history)    |
export const decide = (rule: Rule, change: Change): Decision => {
  if (change.op === OpType.Delete)
    return rule.onDelete === OnDelete.Delete ? Decision.Delete : Decision.Skip
  if (matches(rule, change.contact!)) return Decision.Upsert
  // Doesn't qualify (any more). If it was synced before, onLeave says what happens to the
  // CRM copy. If it never was, a delete costs nothing - the dispatcher skips it.
  return rule.onLeave === OnLeave.Delete ? Decision.Delete : Decision.Skip
}

// true if the contact meets every condition of the rule (an empty `when` always matches)
export const matches = (rule: Rule, c: Contact): boolean => {
  return rule.when.every((cond) => test(cond, c))
}

// true if the contact meets one condition (see Condition in rule.ts)
const test = (cond: Condition, c: Contact): boolean => {
  const v = c[cond.field]
  const present = v !== undefined && v !== null && v !== ''
  if (cond.exists !== undefined && present !== cond.exists) return false
  if (cond.in && !cond.in.includes(String(v))) return false
  return true
}
