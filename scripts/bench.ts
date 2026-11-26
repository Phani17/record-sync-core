// How much can one process push through the pipeline when the CRM isn't the bottleneck?
// Measures our own cost per change: input validation, rules, queueing/coalescing, mapping,
// output validation, hashing and scheduling. The fake CRMs answer instantly with no limits.
//
//   npm run bench -- --changes 300000 --tenants 5000 --update-ratio 0.3
//
// --update-ratio (0 to 1) is the share of changes that edit a record the tenant already has, instead of adding a new one.
// An edit coalesces only if the earlier change is still waiting;
// otherwise it becomes its own update call. 0 means every change is a new record and a CRM
// call, which is the worst case for us.

import 'reflect-metadata'
import { Change, CrmName, OpType, changeSchema } from '../src/changes/change'
import { Lifecycle } from '../src/crm/contact'
import { loadConfig } from '../src/config'
import { fakeHubspot, fakeSalesforce } from '../src/crm/fake/fake-crm'
import { HubspotClient } from '../src/crm/hubspot/hubspot.client'
import { SalesforceClient } from '../src/crm/salesforce/salesforce.client'
import { validator } from '../src/crm/validate'
import { DeadLetters } from '../src/dispatch/dead-letters'
import { Dispatcher } from '../src/dispatch/dispatcher'
import { Stats } from '../src/dispatch/stats'
import { SyncState } from '../src/sync-state/sync-state'

const arg = (name: string, fallback: number) => {
  const i = process.argv.indexOf(`--${name}`)
  return i > -1 ? Number(process.argv[i + 1]) : fallback
}

const total = arg('changes', 300_000)
const tenantCount = arg('tenants', 5_000)
const updateRatio = arg('update-ratio', 0)

const config = loadConfig()
const unlimited = { capacity: 1e9, perSecond: 1e9 }
config.limits = { [CrmName.Salesforce]: unlimited, [CrmName.Hubspot]: unlimited }
config.tenantConcurrency = 64
config.globalConcurrency = 10_000
config.maxQueuedPerTenant = 1e9

const open = { limit: { max: 1e12, windowMs: 1000 } }
const dispatcher = new Dispatcher(
  config,
  {
    [CrmName.Salesforce]: new SalesforceClient(fakeSalesforce(open)),
    [CrmName.Hubspot]: new HubspotClient(fakeHubspot(open)),
  },
  new SyncState(),
  new DeadLetters(),
  new Stats(),
)
const checkInput = validator<Change>(changeSchema, 'change')

// Returns the changes to push and how many distinct records they touch.
const build = (): { changes: Omit<Change, 'receivedAt'>[]; records: number } => {
  const out: Omit<Change, 'receivedAt'>[] = []
  const versions = new Map<string, number>()
  // records created so far per tenant; ids are per tenant (r0, r1, ...), so a reuse always
  // lands on one of that tenant's own records
  const created = new Array<number>(tenantCount).fill(0)

  for (let i = 0; i < total; i++) {
    const t = i % tenantCount
    // every third tenant is on HubSpot, so both adapters are in the measured path
    const crm: CrmName = t % 3 === 0 ? CrmName.Hubspot : CrmName.Salesforce
    const reuse = created[t] > 0 && Math.random() < updateRatio
    const n = reuse ? Math.floor(Math.random() * created[t]) : created[t]++
    const recordId = `r${n}`
    const key = `t${t}:${recordId}`
    const version = (versions.get(key) ?? 0) + 1
    versions.set(key, version)
    out.push({
      tenant: `t${t}`,
      crm,
      recordId,
      op: version === 1 ? OpType.Create : OpType.Update,
      version,
      contact: {
        id: recordId,
        firstName: `First${i % 97}`,
        lastName: 'Last',
        email: `${recordId}.${t}@example.com`,
        phone: '4155550100',
        company: `Company ${t}`,
        lifecycle: Lifecycle.Customer,
        updatedAt: '2026-11-24T10:00:00.000Z',
      },
    })
  }
  return { changes: out, records: versions.size }
}

const main = async () => {
  const { changes, records } = build()
  const memoryUsage = process.memoryUsage().heapUsed

  const started = process.hrtime.bigint()
  // push in slices so the event loop gets to run sends, like a consumer reading batches
  for (let i = 0; i < changes.length; i += 1_000) {
    for (let j = i; j < Math.min(i + 1_000, changes.length); j++) {
      dispatcher.push({ ...checkInput(changes[j]), receivedAt: Date.now() })
    }
    await new Promise((r) => setImmediate(r))
  }
  await dispatcher.idle()
  const secs = Number(process.hrtime.bigint() - started) / 1e9

  const perSec = Math.round(total / secs)
  const mem = Math.round((process.memoryUsage().heapUsed - memoryUsage) / 1024 / 1024)
  console.log(`changes        ${total} across ${tenantCount} tenants, update ratio ${updateRatio}`)
  console.log(`time           ${secs.toFixed(2)}s`)
  console.log(`throughput     ${perSec.toLocaleString()} changes/s on one process (one core)`)
  console.log(
    `per day        ${((perSec * 86_400) / 1e6).toFixed(0)}M changes/day if we were the only bottleneck`,
  )
  console.log(
    `heap growth    ~${mem} MB (mostly sync state for ${records.toLocaleString()} records)`,
  )
  process.exit(0)
}

main()
