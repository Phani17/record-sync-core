import { fakeHubspot, fakeSalesforce } from '../src/crm/fake/fake-crm'
import { HubspotClient } from '../src/crm/hubspot/hubspot.client'
import { SalesforceClient } from '../src/crm/salesforce/salesforce.client'
import { RateLimited, Rejected, Retryable } from '../src/crm/errors'
import { HttpError } from '../src/crm/fake/fake-crm'
import { contact } from './helpers'

describe('CRM clients', () => {
  it('turns Salesforce 403 REQUEST_LIMIT_EXCEEDED into a rate limit', async () => {
    const sf = new SalesforceClient(fakeSalesforce({ limit: { max: 1, windowMs: 60_000 } }))
    const p = sf.prepare(contact('c1'))
    await sf.upsert('t1', 'c1', p)
    await expect(sf.upsert('t1', 'c1', p)).rejects.toBeInstanceOf(RateLimited)
  })

  it('reads Retry-After from HubSpot 429s', async () => {
    const hs = new HubspotClient(fakeHubspot({ limit: { max: 1, windowMs: 10_000 } }))
    const p = hs.prepare(contact('c1'))
    await hs.upsert('t1', 'c1', p)
    const err = await hs.upsert('t1', 'c1', p).catch((e) => e)
    expect(err).toBeInstanceOf(RateLimited)
    expect(err.retryAfterMs).toBe(10_000)
  })

  it('falls back to 10s when a 429 has no usable Retry-After', async () => {
    const api = fakeHubspot({
      limit: { max: 0, windowMs: 1000 },
      overLimit: () => new HttpError(429, {}, { 'retry-after': 'soon' }),
    })
    const err = await new HubspotClient(api).findId('t1', 'c1').catch((e) => e)
    expect(err).toBeInstanceOf(RateLimited)
    expect(err.retryAfterMs).toBe(10_000)
  })

  it('does not duplicate a HubSpot create retried after a lost response', async () => {
    let roll = 0
    const api = fakeHubspot({ lostResponseRate: 0.5, random: () => roll })
    const hs = new HubspotClient(api)
    const p = hs.prepare(contact('c1'))
    await expect(hs.upsert('t1', 'c1', p)).rejects.toBeInstanceOf(Retryable)
    roll = 0.9
    expect(await hs.upsert('t1', 'c1', p)).toMatch(/^\d+$/)
    expect(api.count('t1')).toBe(1)
  })

  it('treats 5xx as retryable and 400 as rejected', async () => {
    const flaky = new SalesforceClient(fakeSalesforce({ failureRate: 1 }))
    await expect(flaky.upsert('t1', 'c1', flaky.prepare(contact('c1')))).rejects.toBeInstanceOf(
      Retryable,
    )

    const picky = new SalesforceClient(fakeSalesforce({ reject: () => 'DUPLICATE_VALUE' }))
    await expect(picky.upsert('t1', 'c1', picky.prepare(contact('c1')))).rejects.toBeInstanceOf(
      Rejected,
    )
  })

  it('times out slow calls as retryable', async () => {
    const slow = new SalesforceClient(fakeSalesforce({ latencyMs: [200, 200] }), 20)
    await expect(slow.upsert('t1', 'c1', slow.prepare(contact('c1')))).rejects.toBeInstanceOf(
      Retryable,
    )
  })

  it('does not duplicate when a create is retried after a lost response', async () => {
    let roll = 0 // below lostResponseRate -> the write lands but the response is lost
    const api = fakeSalesforce({ lostResponseRate: 0.5, random: () => roll })
    const sf = new SalesforceClient(api)
    const p = sf.prepare(contact('c1'))

    await expect(sf.upsert('t1', 'c1', p)).rejects.toBeInstanceOf(Retryable)
    expect(api.count('t1')).toBe(1)

    roll = 0.9
    expect(await sf.upsert('t1', 'c1', p)).toMatch(/^003/)
    expect(api.count('t1')).toBe(1)
  })

  it('treats deleting something already gone as done', async () => {
    const sf = new SalesforceClient(fakeSalesforce())
    await expect(sf.remove('t1', '003nope')).resolves.toBeUndefined()
  })

  it('treats a write response without an id as retryable', async () => {
    const api = fakeSalesforce()
    api.upsert = async () => ({}) as any
    const sf = new SalesforceClient(api)
    await expect(sf.upsert('t1', 'c1', sf.prepare(contact('c1')))).rejects.toBeInstanceOf(Retryable)
  })
})
