import { Lifecycle } from '../src/crm/contact'
import { contact } from './helpers'
import { fromSalesforce, toSalesforce } from '../src/crm/salesforce/salesforce.mapper'
import { SalesforceClient } from '../src/crm/salesforce/salesforce.client'
import { fakeHubspot, fakeSalesforce } from '../src/crm/fake/fake-crm'
import { fromHubspot, toHubspot } from '../src/crm/hubspot/hubspot.mapper'
import { HubspotClient } from '../src/crm/hubspot/hubspot.client'
import { HubspotStage } from '../src/crm/hubspot/hubspot.schema'
import { Rejected } from '../src/crm/errors'
import { toE164 } from '../src/crm/phone'

const at = '2026-11-19T10:00:00.000Z'

describe('Salesforce mapping', () => {
  it('maps our contact to the Salesforce shape', () => {
    expect(toSalesforce(contact('c1'))).toEqual({
      FirstName: 'Ada',
      LastName: 'Lovelace',
      Email: 'c1@example.com',
      Phone: '+14155550100',
      Account: { Name: 'Analytical Engines' },
      Lifecycle_Stage__c: 'Customer - Active',
      Ops_Id__c: 'c1',
    })
  })

  it('fills in LastName because Salesforce requires it', () => {
    const sf = toSalesforce(contact('c1', { lastName: undefined }))
    expect(sf.LastName).toBe('[not provided]')
    expect(fromSalesforce(sf, at).lastName).toBeUndefined()
  })

  it('round trips', () => {
    for (const lifecycle of Object.values(Lifecycle)) {
      const c = contact('c1', { phone: '+14155550100', lifecycle })
      expect(fromSalesforce(toSalesforce(c), c.updatedAt)).toEqual(c)
    }
  })

  it('drops a phone it cannot normalise instead of failing the record', () => {
    expect(toSalesforce(contact('c1', { phone: '12' })).Phone).toBeUndefined()
  })
})

describe('HubSpot mapping', () => {
  it('maps our contact to the HubSpot shape', () => {
    expect(toHubspot(contact('c1', { email: 'Ada@Example.com' }))).toEqual({
      properties: {
        email: 'ada@example.com',
        firstname: 'Ada',
        lastname: 'Lovelace',
        phone: '+14155550100',
        company: 'Analytical Engines',
        lifecyclestage: HubspotStage.Customer,
        ops_id: 'c1',
      },
    })
  })

  it('has no churned stage, so uses other and reads it back as churned', () => {
    const hs = toHubspot(contact('c1', { lifecycle: Lifecycle.Churned }))
    expect(hs.properties.lifecyclestage).toBe(HubspotStage.Other)
    expect(fromHubspot(hs, at).lifecycle).toBe(Lifecycle.Churned)
  })

  it('does not need a last name, unlike Salesforce', () => {
    expect(toHubspot(contact('c1', { lastName: undefined })).properties.lastname).toBeUndefined()
  })

  it('reads stages set by hand in HubSpot as the closest of ours', () => {
    const raw = toHubspot(contact('c1'))
    raw.properties.lifecyclestage = HubspotStage.Evangelist
    expect(fromHubspot(raw, at).lifecycle).toBe(Lifecycle.Customer)
    raw.properties.lifecyclestage = HubspotStage.Opportunity
    expect(fromHubspot(raw, at).lifecycle).toBe(Lifecycle.Lead)
  })

  it('round trips', () => {
    for (const lifecycle of Object.values(Lifecycle)) {
      const c = contact('c1', { phone: '+14155550100', lifecycle })
      expect(fromHubspot(toHubspot(c), c.updatedAt)).toEqual(c)
    }
  })
})

describe('validation after mapping', () => {
  const sf = new SalesforceClient(fakeSalesforce())
  const hs = new HubspotClient(fakeHubspot())

  it('accepts what the mappers produce', () => {
    expect(() => sf.prepare(contact('c1'))).not.toThrow()
    expect(() => hs.prepare(contact('c1'))).not.toThrow()
  })

  it('rejects a payload the provider would refuse', () => {
    // a 41 char first name gets trimmed, but a 300 char company name doesn't fit Account.Name
    expect(() => sf.prepare(contact('c1', { company: 'x'.repeat(300) }))).toThrow(Rejected)
    expect(() => sf.prepare(contact('c1', { email: 'not-an-email' }))).toThrow(Rejected)
    expect(() => hs.prepare(contact('c1', { company: 'x'.repeat(300) }))).toThrow(Rejected)
  })
})

describe('toE164', () => {
  it.each([
    ['(415) 555-0100', '+14155550100'],
    ['1-415-555-0100', '+14155550100'],
    ['+44 20 7946 0958', '+442079460958'],
    ['555', undefined],
    [undefined, undefined],
  ])('%s -> %s', (input, out) => expect(toE164(input)).toBe(out))
})
