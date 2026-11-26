import { ChangeResult } from '../src/dispatch/dispatcher-helpers'
import { Lifecycle } from '../src/crm/contact'
import { OnDelete, OnLeave } from '../src/rules/rule'
import { OpType, CrmName } from '../src/changes/change'
import { Dispatcher } from '../src/dispatch/dispatcher'
import { DeadLetters } from '../src/dispatch/dead-letters'
import { Stats } from '../src/dispatch/stats'
import { Config, loadConfig } from '../src/config'
import { FakeCrmOptions, HttpError, fakeHubspot, fakeSalesforce } from '../src/crm/fake/fake-crm'
import { HubspotClient } from '../src/crm/hubspot/hubspot.client'
import { SalesforceClient } from '../src/crm/salesforce/salesforce.client'
import { SyncState } from '../src/sync-state/sync-state'
import { change } from './helpers'

const roomy = { limit: { max: 100_000, windowMs: 1000 } }

const setup = (
  opts: {
    sf?: Partial<FakeCrmOptions>
    hs?: Partial<FakeCrmOptions>
    config?: (c: Config) => void
  } = {},
) => {
  const config = loadConfig()
  config.retry = { baseMs: 100, capMs: 1000, maxAttempts: 4 }
  opts.config?.(config)

  const sfApi = fakeSalesforce({ ...roomy, ...opts.sf })
  const hsApi = fakeHubspot({ ...roomy, ...opts.hs })
  const state = new SyncState()
  const deadLetters = new DeadLetters()
  const stats = new Stats()
  const d = new Dispatcher(
    config,
    {
      [CrmName.Salesforce]: new SalesforceClient(sfApi),
      [CrmName.Hubspot]: new HubspotClient(hsApi),
    },
    state,
    deadLetters,
    stats,
  )
  return { d, sfApi, hsApi, state, deadLetters, stats }
}

const tick = (ms: number) => jest.advanceTimersByTimeAsync(ms)
const slow =
  (perSecond: number, capacity = 1) =>
  (c: Config) => {
    c.limits.salesforce = { capacity, perSecond }
  }

beforeEach(() => jest.useFakeTimers({ now: 0 }))
afterEach(() => jest.useRealTimers())

describe('Dispatcher', () => {
  it('creates the record and remembers the CRM id', async () => {
    const { d, sfApi, state } = setup()
    d.push(change('a', 1, OpType.Create))
    await tick(10)

    expect(sfApi.peek('t1', 'a')).toMatchObject({ Ops_Id__c: 'a', Email: 'a@example.com' })
    expect(state.get('t1', CrmName.Salesforce, 'a')?.crmId).toMatch(/^003/)
  })

  it('then updates by CRM id instead of creating again', async () => {
    const { d, sfApi } = setup()
    d.push(change('a', 1, OpType.Create))
    await tick(10)
    d.push(change('a', 2, OpType.Update, { contact: { firstName: 'Grace' } }))
    await tick(10)

    expect(sfApi.count('t1')).toBe(1)
    expect(sfApi.peek('t1', 'a')).toMatchObject({ FirstName: 'Grace' })
  })

  describe('rate limits', () => {
    it('never sends faster than the tenant limit', async () => {
      const { d, sfApi } = setup({ config: slow(5, 5) })
      for (let i = 0; i < 200; i++) d.push(change(`r${i}`, 1, OpType.Create))

      await tick(10_000)
      // 5 burst + 5/s for 10s
      expect(sfApi.calls).toBeLessThanOrEqual(55)
      expect(sfApi.calls).toBeGreaterThanOrEqual(50)
    })

    it('keeps a noisy tenant from starving a quiet one', async () => {
      const { d, sfApi } = setup({ config: slow(10, 10) })
      for (let i = 0; i < 5_000; i++) d.push(change(`n${i}`, 1, OpType.Create, { tenant: 'noisy' }))
      d.push(change('q1', 1, OpType.Create, { tenant: 'quiet' }))

      await tick(5)
      expect(sfApi.peek('quiet', 'q1')).toBeDefined()
      expect(sfApi.callsByTenant.get('noisy')).toBeLessThanOrEqual(10)
    })

    it('treats Salesforce 403 REQUEST_LIMIT_EXCEEDED as a rate limit, slows down, loses nothing', async () => {
      // we think we have 10/s, the org really has 3/s left (other integrations use the rest)
      const { d, sfApi, stats, deadLetters } = setup({
        sf: { limit: { max: 3, windowMs: 1000 } },
        config: slow(10, 10),
      })
      for (let i = 0; i < 30; i++) d.push(change(`r${i}`, 1, OpType.Create))

      await tick(30_000)
      expect(sfApi.count('t1')).toBe(30)
      expect(stats.counts.rateLimited).toBeGreaterThan(0)
      expect(deadLetters.count).toBe(0)
      expect(d.lanesSnapshot()[0].perSecond).toBeLessThan(10)
    })
  })

  describe('multiple CRMs', () => {
    const toBoth = (id: string, v: number, op: OpType = OpType.Create) => [
      change(id, v, op, { crm: CrmName.Salesforce }),
      change(id, v, op, { crm: CrmName.Hubspot }),
    ]

    it('syncs the same record to each CRM in its own shape, with its own id', async () => {
      const { d, sfApi, hsApi, state } = setup()
      toBoth('a', 1).forEach((c) => d.push(c))
      await tick(10)

      expect(sfApi.peek('t1', 'a')).toMatchObject({ Ops_Id__c: 'a', Email: 'a@example.com' })
      expect(hsApi.peek('t1', 'a')).toMatchObject({
        properties: { ops_id: 'a', email: 'a@example.com' },
      })
      expect(state.get('t1', CrmName.Salesforce, 'a')?.crmId).toMatch(/^003/)
      expect(state.get('t1', CrmName.Hubspot, 'a')?.crmId).toMatch(/^\d+$/)
      expect(
        d
          .lanesSnapshot()
          .map((l) => l.crm)
          .sort(),
      ).toEqual([CrmName.Hubspot, CrmName.Salesforce])
    })

    it("deletes from each CRM using that CRM's own id", async () => {
      const { d, sfApi, hsApi } = setup()
      toBoth('a', 1).forEach((c) => d.push(c))
      await tick(10)
      toBoth('a', 2, OpType.Delete).forEach((c) => d.push(c))
      await tick(10)
      expect(sfApi.count('t1')).toBe(0)
      expect(hsApi.count('t1')).toBe(0)
    })

    it('waits out a HubSpot 429 for its Retry-After, without slowing Salesforce', async () => {
      // HubSpot really allows 1 call per 10s here; we think it's much more
      const { d, sfApi, hsApi, stats } = setup({ hs: { limit: { max: 1, windowMs: 10_000 } } })
      for (const id of ['a', 'b']) toBoth(id, 1).forEach((c) => d.push(c))
      await tick(100)

      expect(stats.counts.rateLimited).toBeGreaterThan(0)
      expect(sfApi.count('t1')).toBe(2) // Salesforce lane never noticed
      expect(hsApi.count('t1')).toBe(1)
      const hsLane = d.lanesSnapshot().find((l) => l.crm === CrmName.Hubspot)!
      expect(hsLane.paused).toBe(true)

      const callsWhilePaused = hsApi.calls
      await tick(9_000)
      expect(hsApi.calls).toBe(callsWhilePaused) // honoured Retry-After, no hammering
      await tick(2_000)
      expect(hsApi.count('t1')).toBe(2)
    })

    it('keeps syncing to Salesforce while HubSpot is down for the same tenant', async () => {
      const { d, sfApi, hsApi, deadLetters } = setup({ hs: { failureRate: 1 } })
      for (let i = 0; i < 10; i++) toBoth(`r${i}`, 1).forEach((c) => d.push(c))
      await tick(5_000)

      expect(sfApi.count('t1')).toBe(10)
      expect(hsApi.count('t1')).toBe(0)
      // HubSpot lane is paused as an outage, not dead lettering its records
      expect(deadLetters.count).toBe(0)
    })

    it('dead letters a HubSpot validation failure without touching the Salesforce copy', async () => {
      const { d, sfApi, hsApi, deadLetters } = setup()
      d.push(change('a', 1, OpType.Create, { crm: CrmName.Hubspot, contact: { phone: 'x' } }))
      d.push(change('a', 1, OpType.Create, { crm: CrmName.Salesforce }))
      await tick(10)
      expect(deadLetters.count).toBe(0) // a bad phone is dropped, not fatal, on both
      expect(hsApi.count('t1')).toBe(1)
      expect(sfApi.count('t1')).toBe(1)

      d.push(change('b', 1, OpType.Create, { crm: CrmName.Hubspot, contact: { email: 'nope' } }))
      await tick(10)
      expect(deadLetters.list()[0]).toMatchObject({ crm: CrmName.Hubspot, recordId: 'b' })
      expect(deadLetters.list()[0].reason).toMatch(/HubSpot contact failed validation/)
    })
  })

  describe('coalescing', () => {
    it('sends one call with the latest snapshot for many updates while throttled', async () => {
      const { d, sfApi, stats } = setup({ config: slow(1) })
      d.push(change('other', 1, OpType.Create)) // uses the only token
      for (let v = 1; v <= 10; v++) {
        d.push(change('a', v, OpType.Update, { contact: { firstName: `v${v}` } }))
      }

      await tick(5_000)
      expect(sfApi.calls).toBe(2)
      expect(sfApi.peek('t1', 'a')).toMatchObject({ FirstName: 'v10' })
      expect(stats.counts.coalesced).toBe(9)
    })

    it('makes no calls for a create and delete that cancel out', async () => {
      const { d, sfApi, stats } = setup({ config: slow(1) })
      d.push(change('other', 1, OpType.Create))
      d.push(change('a', 1, OpType.Create))
      d.push(change('a', 2, OpType.Delete))

      await tick(5_000)
      expect(sfApi.calls).toBe(1)
      expect(stats.counts.neverSynced).toBe(1)
    })

    it('skips a change to fields the CRM never sees', async () => {
      const { d, sfApi, stats } = setup()
      d.push(change('a', 1, OpType.Create))
      await tick(10)
      d.push(change('a', 2, OpType.Update, { contact: { updatedAt: '2026-11-19T11:00:00.000Z' } }))
      await tick(10)

      expect(sfApi.calls).toBe(1)
      expect(stats.counts.unchanged).toBe(1)
    })
  })

  describe('ordering', () => {
    it('never has two calls out for the same record and ends on the last version', async () => {
      const { d, sfApi } = setup({ sf: { latencyMs: [5, 60] } })
      const inFlight = new Map<string, number>()
      let worst = 0
      for (const method of ['upsert', 'update'] as const) {
        const real = (sfApi as any)[method].bind(sfApi)
        ;(sfApi as any)[method] = async (tenant: string, id: string, payload: any) => {
          const key = payload.Ops_Id__c
          inFlight.set(key, (inFlight.get(key) ?? 0) + 1)
          worst = Math.max(worst, inFlight.get(key)!)
          try {
            return await real(tenant, id, payload)
          } finally {
            inFlight.set(key, inFlight.get(key)! - 1)
          }
        }
      }

      for (let v = 1; v <= 30; v++) {
        d.push(change('a', v, OpType.Update, { contact: { firstName: `v${v}` } }))
        await tick(7)
      }
      await tick(2_000)

      expect(worst).toBe(1)
      expect(sfApi.peek('t1', 'a')).toMatchObject({ FirstName: 'v30' })
    })

    it('drops a replayed old version after a newer one was synced', async () => {
      const { d, sfApi } = setup()
      d.push(change('a', 5, OpType.Create, { contact: { firstName: 'new' } }))
      await tick(10)
      expect(d.push(change('a', 3, OpType.Update, { contact: { firstName: 'old' } }))).toBe(
        ChangeResult.Stale,
      )
      await tick(10)

      expect(sfApi.calls).toBe(1)
      expect(sfApi.peek('t1', 'a')).toMatchObject({ FirstName: 'new' })
    })
  })

  describe('failures', () => {
    it('retries 5xx with backoff then dead letters', async () => {
      const { d, sfApi, deadLetters, stats } = setup({ sf: { failureRate: 1 } })
      d.push(change('a', 1, OpType.Create))

      await tick(10_000)
      expect(sfApi.calls).toBe(4)
      expect(stats.counts.retried).toBe(3)
      expect(deadLetters.list()[0]).toMatchObject({
        recordId: 'a',
        attempts: 4,
        reason: 'HTTP 503',
      })
    })

    it('gives a newer version a full set of retries before dead lettering it', async () => {
      const { d, sfApi, deadLetters } = setup({ sf: { failureRate: 1 } })
      d.push(change('a', 1, OpType.Create))
      // fail v1 three times; it's now backing off with attempt 3 of 4
      while (sfApi.calls < 3) await tick(10)

      expect(d.push(change('a', 2, OpType.Update))).toBe(ChangeResult.Coalesced)
      await tick(20_000)

      // 3 calls for v1, then 4 fresh attempts for v2 (not 1)
      expect(sfApi.calls).toBe(7)
      expect(deadLetters.count).toBe(1)
      expect(deadLetters.list()[0]).toMatchObject({ recordId: 'a', version: 2, attempts: 4 })
    })

    it('rides out a CRM outage without dead lettering good records', async () => {
      const { d, sfApi, deadLetters, stats } = setup({
        config: (c) => {
          c.retry = { baseMs: 100, capMs: 5_000, maxAttempts: 4 }
        },
      })
      let down = true
      let attempts = 0
      const upsert = sfApi.upsert.bind(sfApi)
      sfApi.upsert = (tenant, id, payload) => {
        attempts++
        return down ? Promise.reject(new HttpError(503)) : upsert(tenant, id, payload)
      }

      for (let i = 0; i < 20; i++) d.push(change(`r${i}`, 1, OpType.Create))
      // a minute of outage; per-record retries alone (4 each) would have dead lettered all 20
      await tick(60_000)
      expect(deadLetters.count).toBe(0)
      expect(stats.counts.outagePauses).toBeGreaterThan(0)
      // probing one call at a time, not 20 records x 4 attempts
      expect(attempts).toBeLessThan(40)

      down = false
      await tick(10_000)
      expect(sfApi.count('t1')).toBe(20)
    })

    it('dead letters a record that fails validation without calling the CRM', async () => {
      const { d, sfApi, deadLetters } = setup()
      d.push(change('a', 1, OpType.Create, { contact: { company: 'x'.repeat(300) } }))
      await tick(10)

      expect(sfApi.calls).toBe(0)
      expect(deadLetters.list()[0].reason).toMatch(/Salesforce contact failed validation/)
    })

    it('dead letters a CRM rejection straight away', async () => {
      const { d, sfApi, deadLetters } = setup({ sf: { reject: () => 'DUPLICATES_DETECTED' } })
      d.push(change('a', 1, OpType.Create))
      await tick(1_000)

      expect(sfApi.calls).toBe(1)
      expect(deadLetters.count).toBe(1)
    })

    it('keeps going for other records while one is backing off', async () => {
      const { d, sfApi } = setup()
      let down = true
      const upsert = sfApi.upsert.bind(sfApi)
      sfApi.upsert = (tenant, id, payload) =>
        down && id === 'bad' ? Promise.reject(new HttpError(503)) : upsert(tenant, id, payload)

      d.push(change('bad', 1, OpType.Create))
      d.push(change('good', 1, OpType.Create))
      await tick(10)
      expect(sfApi.peek('t1', 'good')).toBeDefined()

      down = false
      await tick(1_000)
      expect(sfApi.peek('t1', 'bad')).toBeDefined()
    })

    it('a lost create response does not cause a duplicate, and a later delete still finds it', async () => {
      let roll = 0
      const { d, sfApi } = setup({ sf: { lostResponseRate: 0.5, random: () => roll } })
      d.push(change('a', 1, OpType.Create))
      await tick(1) // write landed, response lost, now backing off
      expect(sfApi.count('t1')).toBe(1)

      roll = 0.9
      d.push(change('a', 2, OpType.Delete))
      await tick(2_000)
      expect(sfApi.count('t1')).toBe(0)
    })

    it('recreates a record someone deleted by hand in the CRM', async () => {
      const { d, sfApi, stats } = setup()
      d.push(change('a', 1, OpType.Create))
      await tick(10)
      sfApi.deleteBehindOurBack('t1', 'a')

      d.push(change('a', 2, OpType.Update, { contact: { firstName: 'Back' } }))
      await tick(10)
      expect(stats.counts.recreated).toBe(1)
      expect(sfApi.peek('t1', 'a')).toMatchObject({ FirstName: 'Back' })
    })
  })

  describe('rules and backpressure', () => {
    it('never queues what the rules filter out', async () => {
      const { d, sfApi, stats } = setup({
        config: (c) => {
          c.rules.t1 = {
            when: [{ field: 'lifecycle', in: [Lifecycle.Customer] }],
            onDelete: OnDelete.Delete,
            onLeave: OnLeave.Delete,
          }
        },
      })
      expect(
        d.push(change('a', 1, OpType.Create, { contact: { lifecycle: Lifecycle.Lead } })),
      ).toBe(ChangeResult.Queued)
      await tick(10)
      expect(sfApi.calls).toBe(0) // became a delete of something never synced
      expect(stats.counts.neverSynced).toBe(1)

      d.push(change('b', 1, OpType.Create))
      await tick(10)
      d.push(change('b', 2, OpType.Update, { contact: { lifecycle: Lifecycle.Churned } }))
      await tick(10)
      expect(sfApi.peek('t1', 'b')).toBeUndefined()
    })

    it('skips deletes when the tenant says to ignore them', async () => {
      const { d } = setup({
        config: (c) => {
          c.rules.t1 = { when: [], onDelete: OnDelete.Ignore, onLeave: OnLeave.Keep }
        },
      })
      expect(d.push(change('a', 1, OpType.Delete))).toBe(ChangeResult.Skipped)
    })

    it('pushes back on new records once a tenant has too much waiting', async () => {
      const { d } = setup({
        config: (c) => {
          slow(1)(c)
          c.maxQueuedPerTenant = 3
        },
      })
      const results = ['a', 'b', 'c', 'd'].map((id) => d.push(change(id, 1, OpType.Create)))
      expect(results).toEqual([
        ChangeResult.Queued,
        ChangeResult.Queued,
        ChangeResult.Queued,
        ChangeResult.Full,
      ])
      expect(d.push(change('b', 2))).toBe(ChangeResult.Coalesced)
    })
  })

  it('reports idle once the last record is sent, even with the bucket empty', async () => {
    const { d } = setup({ config: slow(1, 2) })
    d.push(change('a', 1, OpType.Create))
    d.push(change('b', 1, OpType.Create)) // uses the last token
    let idle = false
    void d.idle().then(() => (idle = true))
    await tick(10)
    expect(idle).toBe(true)
  })

  it('respects the global concurrency cap and still serves everyone', async () => {
    const { d, sfApi } = setup({
      sf: { latencyMs: [50, 50] },
      config: (c) => {
        c.globalConcurrency = 2
        c.limits.salesforce = { capacity: 100, perSecond: 100 }
      },
    })
    for (const t of ['t1', 't2', 't3', 't4']) d.push(change('a', 1, OpType.Create, { tenant: t }))
    await tick(10)
    expect(sfApi.calls).toBe(2)
    await tick(50)
    expect(sfApi.calls).toBe(4)
    await tick(100)
    await expect(d.idle()).resolves.toBeUndefined()
  })

  describe('lifecycle', () => {
    it('drops lanes that have been idle, but never a paused one', async () => {
      const { d } = setup({
        sf: { tenantLimits: { limited: 1 }, limit: { max: 100_000, windowMs: 60_000 } },
        config: (c) => {
          c.laneIdleMs = 1_000
        },
      })
      d.push(change('a', 1, OpType.Create, { tenant: 'quiet' }))
      d.push(change('a', 1, OpType.Create, { tenant: 'limited' }))
      d.push(change('b', 1, OpType.Create, { tenant: 'limited' })) // quota 403, lane paused
      await tick(10)
      expect(d.laneCount).toBe(2)

      await tick(2_000)
      expect(d.evictIdle()).toBe(1)
      expect(d.lanesSnapshot().map((l) => l.tenant)).toEqual(['limited'])
    })

    it('stops taking work on shutdown and finishes what it has', async () => {
      const { d, sfApi } = setup({ sf: { latencyMs: [100, 100] } })
      d.push(change('a', 1, OpType.Create))
      const stopping = d.beforeApplicationShutdown()

      expect(d.draining).toBe(true)
      expect(d.push(change('b', 1, OpType.Create))).toBe(ChangeResult.Draining)
      await tick(150)
      await stopping
      expect(sfApi.peek('t1', 'a')).toBeDefined()
      expect(sfApi.peek('t1', 'b')).toBeUndefined()
    })

    it('does not wait forever on shutdown', async () => {
      const { d } = setup({
        sf: { failureRate: 1 },
        config: (c) => {
          c.shutdownGraceMs = 500
          c.retry = { baseMs: 10_000, capMs: 10_000, maxAttempts: 10 }
        },
      })
      d.push(change('a', 1, OpType.Create))
      const stopping = d.beforeApplicationShutdown()
      await tick(600)
      await expect(stopping).resolves.toBeUndefined()
      d.onApplicationShutdown()
    })
  })
})
