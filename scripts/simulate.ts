// Load simulation: lots of tenants, one very noisy, a CRM that pushes back, flaky network.
// Prints what happened and then checks every CRM record against our source of truth.
//
//   npm run simulate -- --seconds 20 --tenants 50

import 'reflect-metadata'
import { Change, CrmName, OpType } from '../src/changes/change'
import { loadConfig } from '../src/config'
import { Contact, Lifecycle } from '../src/crm/contact'
import { CrmClients } from '../src/crm/crm-client'
import { FakeCrm, fakeHubspot, fakeSalesforce } from '../src/crm/fake/fake-crm'
import { HubspotClient } from '../src/crm/hubspot/hubspot.client'
import { SalesforceClient } from '../src/crm/salesforce/salesforce.client'
import { DeadLetters } from '../src/dispatch/dead-letters'
import { Dispatcher } from '../src/dispatch/dispatcher'
import { Stats } from '../src/dispatch/stats'
import { OnDelete, OnLeave } from '../src/rules/rule'
import { decide, Decision, ruleFor } from '../src/rules/rules'
import { SyncState } from '../src/sync-state/sync-state'

const arg = (name: string, fallback: number) => {
  const i = process.argv.indexOf(`--${name}`)
  return i > -1 ? Number(process.argv[i + 1]) : fallback
}

const seconds = arg('seconds', 20)
const tenantCount = arg('tenants', 50)
const recordsPerTenant = arg('records', 2_000)
const quietRate = arg('rate', 6) // changes/s per normal tenant, under its CRM quota
const noisyRate = arg('noisy', 300) // changes/s for the noisy one
const drainSeconds = arg('drain', 30)

const config = loadConfig()
// a couple of tenants only sync customers, and remove the CRM copy when someone churns
config.rules['t3'] = {
  when: [{ field: 'lifecycle', in: [Lifecycle.Customer] }],
  onDelete: OnDelete.Delete,
  onLeave: OnLeave.Delete,
}
config.rules[`t4:${CrmName.Salesforce}`] = {
  when: [],
  onDelete: OnDelete.Ignore,
  onLeave: OnLeave.Keep,
}

// The CRMs' real limits. Most tenants match what we assume; t1, t2, t5 share their Salesforce
// quota with other apps and really only have ~6/s, so they'll see 403s and we adapt. t4 does
// the same on HubSpot (60 per 10s instead of 100), so it sees 429s with Retry-After.
const sfApi = fakeSalesforce({
  limit: { max: 10, windowMs: 1000 },
  tenantLimits: { t1: 6, t2: 6, t5: 6 },
  latencyMs: [20, 100], // min - max range
  failureRate: 0.01,
  lostResponseRate: 0.002,
})

const hsApi = fakeHubspot({
  limit: { max: 100, windowMs: 10_000 },
  tenantLimits: { t4: 60 },
  latencyMs: [50, 150], // min - max range
  failureRate: 0.01,
  lostResponseRate: 0.002,
})
const apis: Record<CrmName, FakeCrm> = { [CrmName.Salesforce]: sfApi, [CrmName.Hubspot]: hsApi }

const clients: CrmClients = {
  [CrmName.Salesforce]: new SalesforceClient(sfApi, config.callTimeoutMs),
  [CrmName.Hubspot]: new HubspotClient(hsApi, config.callTimeoutMs),
}

const state = new SyncState()
const deadLetters = new DeadLetters()
const stats = new Stats()
const dispatcher = new Dispatcher(config, clients, state, deadLetters, stats)

// Which CRMs each tenant has connected: a third Salesforce only, a third HubSpot only, a
// third both. The noisy tenant is on Salesforce. A record of a tenant with both CRMs is
// pushed once per CRM, and each copy goes through its own lane.
const crmsMappedTo = (i: number): CrmName[] =>
  i === 0 || i % 3 === 2
    ? [CrmName.Salesforce]
    : i % 3 === 0
      ? [CrmName.Hubspot]
      : [CrmName.Salesforce, CrmName.Hubspot]

const tenants = Array.from({ length: tenantCount }, (_, i) => ({
  id: i === 0 ? 'noisy' : `t${i}`,
  crms: crmsMappedTo(i),
  rate: i === 0 ? noisyRate : quietRate,
  pushed: 0,
}))

// our side: latest version + snapshot per record, null once deleted
const truth = new Map<string, Map<string, { version: number; contact: Contact | null }>>()
const badRecords = new Set<string>()
const lifecycles: Lifecycle[] = [
  Lifecycle.Lead,
  Lifecycle.Customer,
  Lifecycle.Customer,
  Lifecycle.Churned,
]

type SourceChange = Omit<Change, 'crm'>

const nextChange = (t: (typeof tenants)[number]): SourceChange => {
  const records = truth.get(t.id) ?? new Map()
  truth.set(t.id, records)

  // to mimic like real usage: a handful of records get most of the edits.
  // power-law distribution so index 0 gets hit most

  const n = Math.floor(recordsPerTenant * Math.random() ** 3)
  const recordId = `${t.id}-c${n}`
  const prev = records.get(recordId)
  const version = (prev?.version ?? 0) + 1

  const roll = Math.random()
  if (prev?.contact && roll < 0.04) {
    records.set(recordId, { version, contact: null })
    return {
      tenant: t.id,
      recordId,
      op: OpType.Delete,
      version,
      receivedAt: Date.now(),
    }
  }

  const contact: Contact = {
    id: recordId,
    firstName: pick(['Ada', 'Grace', 'Linus', 'Barbara', 'Ken']),
    lastName: Math.random() < 0.1 ? undefined : pick(['Lovelace', 'Hopper', 'Torvalds', 'Liskov']),
    email: `${recordId}@example.com`,
    phone: Math.random() < 0.8 ? `415555${String(n).padStart(4, '0')}` : undefined,
    company: `Company ${n % 50}`,
    lifecycle: pick(lifecycles),
    updatedAt: new Date().toISOString(),
  }
  // a few records our mapping can't send (company over 255 chars, too long for either CRM)
  if (Math.random() < 0.001) {
    contact.company = 'x'.repeat(300)
    badRecords.add(recordId)
  }
  records.set(recordId, { version, contact })
  return {
    tenant: t.id,
    recordId,
    op: prev?.contact ? OpType.Update : OpType.Create,
    contact,
    version,
    receivedAt: Date.now(),
  }
}

const pick = <T>(xs: T[]): T => {
  return xs[Math.floor(Math.random() * xs.length)]
}

// what the CRM should hold for this record once everything has settled
const expected = (tenant: string, crm: CrmName, contact: Contact | null) => {
  const rule = ruleFor(config, tenant, crm)
  // deleted on our side: gone from the CRM, unless the rule keeps the CRM copy (whatever was
  // last synced, if anything)
  if (!contact) return rule.onDelete === OnDelete.Ignore ? 'any' : undefined
  const decision = decide(rule, {
    tenant,
    crm,
    recordId: contact.id,
    op: OpType.Update,
    contact,
    version: 0,
    receivedAt: 0,
  })
  if (decision !== Decision.Upsert) return decision === Decision.Skip ? 'any' : undefined
  return clients[crm].prepare(contact)
}

const main = async () => {
  console.log(
    `simulating ${tenantCount} tenants for ${seconds}s ` +
      `(${quietRate}/s each, noisy tenant ${noisyRate}/s, ${recordsPerTenant} records per tenant)\n`,
  )

  const started = Date.now()
  const tickMs = 50
  const producer = setInterval(() => {
    for (const t of tenants) {
      const n = Math.random() < ((t.rate * tickMs) / 1000) % 1 ? 1 : 0
      const count = Math.floor((t.rate * tickMs) / 1000) + n
      for (let i = 0; i < count; i++) {
        const c = nextChange(t)
        for (const crm of t.crms) dispatcher.push({ ...c, crm })
        t.pushed++
      }
    }
  }, tickMs)

  const progress = setInterval(() => {
    const s = stats.counts
    const waiting = dispatcher.lanesSnapshot().reduce((a, l) => a + l.waiting, 0)
    console.log(
      `  ${String(Math.round((Date.now() - started) / 1000)).padStart(3)}s  ` +
        `received ${s.received}  sent ${s.sent}  coalesced ${s.coalesced}  ` +
        `rate limited ${s.rateLimited}  waiting ${waiting}`,
    )
  }, 5_000)

  await sleep(seconds * 1000)
  clearInterval(producer)

  // let the quiet tenants finish; the noisy one will still have a backlog, that's expected
  const drainUntil = Date.now() + drainSeconds * 1000
  while (Date.now() < drainUntil) {
    const lanes = dispatcher.lanesSnapshot()
    if (lanes.filter((l) => l.tenant !== 'noisy').every((l) => l.waiting === 0 && l.sending === 0))
      break
    await sleep(250)
  }
  clearInterval(progress)

  report()
  process.exit(0)
}

const report = () => {
  const s = stats.counts
  const calls = sfApi.calls + hsApi.calls
  // calls we never had to make, compared to a naive "one call per change" sync
  const avoided = s.coalesced + s.unchanged + s.neverSynced + s.skippedByRule + s.stale

  console.log('\n=== totals ===')
  table([
    {
      changes: s.received,
      'crm calls': `${calls} (sf ${sfApi.calls}, hs ${hsApi.calls})`,
      'calls avoided': `${avoided} (${pct(avoided / Math.max(1, s.received))})`,
      coalesced: s.coalesced,
      'no-op skipped': s.unchanged + s.neverSynced,
      'rule skipped': s.skippedByRule,
      'rate limited': s.rateLimited,
      retried: s.retried,
      'dead letters': deadLetters.count,
      'p50 / p99 ms': `${stats.percentile(50)} / ${stats.percentile(99)}`,
    },
  ])

  const lanes = new Map(dispatcher.lanesSnapshot().map((l) => [`${l.tenant}|${l.crm}`, l]))
  const show = tenants.filter((t) => ['noisy', 't1', 't2', 't3', 't4', 't8'].includes(t.id))
  console.log('\n=== selected tenants ===')
  table(
    show
      .flatMap((t) => t.crms.map((crm) => ({ t, crm })))
      .map(({ t, crm }) => {
        const l = lanes.get(`${t.id}|${crm}`)
        return {
          tenant: t.id,
          crm,
          changes: t.pushed,
          'crm calls': apis[crm].callsByTenant.get(t.id) ?? 0,
          'still waiting': l?.waiting ?? 0,
          'rate now /s': l?.perSecond ?? '-',
          'p50 / p99 ms': `${stats.percentile(50, t.id)} / ${stats.percentile(99, t.id)}`,
        }
      }),
  )

  // Correctness: for every tenant that has drained, the CRM must hold exactly the mapped
  // version of our latest snapshot (or nothing, if deleted / filtered out by rules).
  let checked = 0
  let wrong = 0
  const examples: string[] = []
  for (const t of tenants)
    for (const crm of t.crms) {
      const l = lanes.get(`${t.id}|${crm}`)
      if (!l || l.waiting > 0 || l.sending > 0) continue
      const api = apis[crm]
      for (const [id, rec] of truth.get(t.id) ?? []) {
        if (badRecords.has(id)) continue
        const expectedResult = expected(t.id, crm, rec.contact)
        if (expectedResult === 'any') continue
        checked++
        const currResult = api.peek(t.id, id)
        if (JSON.stringify(sortKeys(currResult)) !== JSON.stringify(sortKeys(expectedResult))) {
          wrong++
          if (examples.length < 5)
            examples.push(
              `${t.id}/${crm}/${id}: want ${JSON.stringify(expectedResult)} got ${JSON.stringify(currResult)}`,
            )
        }
      }
    }
  console.log(`\n=== convergence ===`)
  console.log(
    `checked ${checked} records on drained tenants: ${wrong === 0 ? 'all match' : `${wrong} WRONG`}`,
  )
  examples.forEach((e) => console.log('  ' + e))

  const reasons = new Map<string, number>()
  for (const d of deadLetters.list(10_000))
    reasons.set(d.reason.slice(0, 60), (reasons.get(d.reason.slice(0, 60)) ?? 0) + 1)
  if (reasons.size) {
    console.log('\n=== dead letters by reason ===')
    for (const [r, n] of reasons) console.log(`  ${n}  ${r}`)
  }
}

const table = (rows: Record<string, unknown>[]) => {
  const cols = Object.keys(rows[0])
  const width = cols.map((c) => Math.max(c.length, ...rows.map((r) => String(r[c]).length)))
  const line = (vals: string[]) => vals.map((v, i) => v.padEnd(width[i])).join('  ')
  console.log(line(cols))
  rows.forEach((r) => console.log(line(cols.map((c) => String(r[c])))))
}

const pct = (x: number) => `${Math.round(x * 100)}%`
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

const sortKeys = (v: any): any => {
  if (!v || typeof v !== 'object') return v
  return Object.fromEntries(
    Object.keys(v)
      .sort()
      .map((k) => [k, sortKeys(v[k])]),
  )
}

main()
