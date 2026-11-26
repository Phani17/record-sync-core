import { Lifecycle } from '../src/crm/contact'
import { OpType, CrmName } from '../src/changes/change'
import { decide, ruleFor, Decision } from '../src/rules/rules'
import { Rule, OnDelete, OnLeave } from '../src/rules/rule'
import { loadConfig } from '../src/config'
import { change } from './helpers'

const onlyCustomers: Rule = {
  when: [{ field: 'lifecycle', in: [Lifecycle.Customer] }],
  onDelete: OnDelete.Delete,
  onLeave: OnLeave.Delete,
}

describe('rules', () => {
  it('syncs records that match', () => {
    expect(decide(onlyCustomers, change('a', 1))).toBe(Decision.Upsert)
  })

  it('turns a record that stopped matching into a delete when onLeave says so', () => {
    expect(
      decide(
        onlyCustomers,
        change('a', 2, OpType.Update, { contact: { lifecycle: Lifecycle.Churned } }),
      ),
    ).toBe(Decision.Delete)
    expect(
      decide(
        { ...onlyCustomers, onLeave: OnLeave.Keep },
        change('a', 2, OpType.Update, { contact: { lifecycle: Lifecycle.Lead } }),
      ),
    ).toBe(Decision.Skip)
  })

  it('can ignore deletes from our side', () => {
    expect(
      decide({ ...onlyCustomers, onDelete: OnDelete.Ignore }, change('a', 1, OpType.Delete)),
    ).toBe(Decision.Skip)
  })

  it('checks field presence', () => {
    const needsPhone: Rule = {
      when: [{ field: 'phone', exists: true }],
      onDelete: OnDelete.Delete,
      onLeave: OnLeave.Keep,
    }
    expect(decide(needsPhone, change('a', 1, OpType.Update, { contact: { phone: '' } }))).toBe(
      Decision.Skip,
    )
  })

  it('picks the most specific rule', () => {
    const config = loadConfig()
    config.rules['acme'] = onlyCustomers
    config.rules[`acme:${CrmName.Salesforce}`] = { ...onlyCustomers, onDelete: OnDelete.Ignore }
    expect(ruleFor(config, 'acme', CrmName.Salesforce).onDelete).toBe(OnDelete.Ignore)
    config.rules['beta'] = onlyCustomers
    expect(ruleFor(config, 'beta', CrmName.Salesforce)).toBe(onlyCustomers)
    expect(ruleFor(config, 'other', CrmName.Salesforce)).toBe(config.rules.default)
  })
})
