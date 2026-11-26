// The working parts of the dispatcher: lane construction, the pure "what does this change
// need" decision, the CRM call for each kind of plan, timers, and small checks. The
// dispatcher itself (dispatcher.ts) keeps the scheduling decisions.

import { Change, CrmName, OpType } from '../changes/change'
import { Config } from '../config'
import { CrmClient } from '../crm/crm-client'
import { NotFound, Rejected } from '../crm/errors'
import { Entry, hashOf } from '../sync-state/sync-state'
import { DeadLetter } from './dead-letters'
import { Item, PushResult, TenantQueue } from './tenant-queue'
import { TokenBucket } from './token-bucket'

// Everything for one tenant on one CRM. Rate limits are per tenant per CRM, so this is the
// unit we schedule. What that gives:
// - Noisy-neighbour isolation: each tenant has its own queue and token bucket.
// - Rate limits that match the real quota: Salesforce limits per org, we limit per lane.
// - Failures stay contained: a quota 403 pauses this lane, and a Salesforce outage for one org
//   trips this lane's breaker. Every other tenant keeps sending.
// - Per-record ordering and coalescing: a record lives in exactly one lane, and the queue
//   never has two calls for the same record in flight. 10 updates to one record while the
//   lane is throttled become one call with the latest snapshot.
// - Backpressure per tenant: MAX_QUEUED_PER_TENANT is per lane, so only the backed-up tenant
//   gets 429.
// - Memory follows active tenants: lanes are created on first change and dropped when idle
//   (never while paused).
export interface Lane {
  tenant: string
  crm: CrmName
  queue: TenantQueue
  bucket: TokenBucket
  // calls in flight for this lane, capped by TENANT_CONCURRENCY
  sending: number
  // the one pending wake-up for this lane, and when it fires (Infinity = none)
  timer?: NodeJS.Timeout
  timerAt: number
  // last push or call completion; evictIdle drops the lane after LANE_IDLE_MS of nothing
  lastActive: number
  // different records that failed in a row with no success in between (outage breaker)
  failing: Set<string>
  // consecutive outage pauses; drives the outage backoff, reset on any success
  outages: number
}

// What the dispatcher answers for a pushed change: the queue's answers, plus the ones decided
// before the queue. 'pending' = we already hold this version and haven't finished with it.
export const ChangeResult = {
  ...PushResult,
  Pending: 'pending',
  Skipped: 'skipped',
  Draining: 'draining',
} as const
export type ChangeResult = (typeof ChangeResult)[keyof typeof ChangeResult]

export const PlanKind = {
  Skip: 'skip',
  Upsert: 'upsert',
  Update: 'update',
  Delete: 'delete',
} as const

export const SkipReason = {
  Unchanged: 'unchanged',
  NeverSynced: 'neverSynced',
  Stale: 'stale',
} as const
export type SkipReason = (typeof SkipReason)[keyof typeof SkipReason]

export interface SkipPlan {
  kind: typeof PlanKind.Skip
  reason: SkipReason
}

export interface UpsertPlan {
  kind: typeof PlanKind.Upsert
  payload: unknown
  hash: string
}

export interface UpdatePlan {
  kind: typeof PlanKind.Update
  crmId: string
  payload: unknown
  hash: string
}

export interface DeletePlan {
  kind: typeof PlanKind.Delete
  // missing = a create may have landed without us hearing back, look it up first
  crmId?: string
}

// Discriminated union on `kind`: a switch over it narrows each case, and assertNever makes
// the compiler fail if a new kind is added without a handler.
export type CallPlan = UpsertPlan | UpdatePlan | DeletePlan
export type Plan = SkipPlan | CallPlan

// Everything a CRM call needs besides the plan itself.
export interface CallContext {
  client: CrmClient
  entry: Entry
  tenant: string
  recordId: string
  onRecreate: () => void
}

// Map key for a lane, e.g. 'acme|salesforce'
export const laneKey = (tenant: string, crm: CrmName) => `${tenant}|${crm}`

// Returns a fresh, empty lane. The bucket uses the tenant's own limit if configured
// (tenantLimits), otherwise the CRM default (limits), and starts full (a burst is allowed).
export const newLane = (config: Config, tenant: string, crm: CrmName): Lane => {
  const limit = config.tenantLimits[tenant]?.[crm] ?? config.limits[crm]
  return {
    tenant,
    crm,
    queue: new TenantQueue(config.maxQueuedPerTenant),
    bucket: new TokenBucket(limit.capacity, limit.perSecond),
    sending: 0,
    timerAt: Infinity,
    lastActive: Date.now(),
    failing: new Set(),
    outages: 0,
  }
}

// Pure decision, no network. Mapping + validation happen here (prepare() throws Rejected),
// so a bad record is dead lettered without touching the CRM, and a no-op change costs nothing.
// Returns:
//   Skip(stale)        - this version or newer is already finished (any op)
//   from planWrite     - create / update: Upsert | Update | Skip(unchanged)
//   from planDelete    - delete: Delete{crmId} | Delete{} | Skip(neverSynced)
// Throws Rejected if the mapped payload fails the provider's schema.
export const generatePlan = (entry: Entry | undefined, change: Change, client: CrmClient): Plan => {
  // applies to every op: we've already sent this version or a newer one
  if (entry && change.version <= entry.version) return skip(SkipReason.Stale)

  switch (change.op) {
    case OpType.Create:
    case OpType.Update:
      return planWrite(entry, change, client)
    case OpType.Delete:
      return planDelete(entry)
    default:
      return assertNever(change.op)
  }
}

// Create and update plan the same way: what we send depends on whether the CRM already has
// the record, not on which op our side reported.
// Returns:
//   Upsert          - not linked yet (no crmId): first sync, or a create whose response was lost
//   Skip(unchanged) - linked, and the mapped payload hashes the same as the last one sent
//   Update          - linked, and something the CRM gets has changed
const planWrite = (entry: Entry | undefined, change: Change, client: CrmClient): Plan => {
  const payload = client.prepare(change.contact!)
  const hash = hashOf(payload)
  if (!entry?.crmId) return { kind: PlanKind.Upsert, payload, hash }
  // Hash the mapped payload, not our record: a change to a field the CRM doesn't get
  // (updatedAt, internal flags) maps to the same payload and is skipped. This is also
  // what will stop webhook echoes once the inbound side exists.
  if (entry.hash === hash) return skip(SkipReason.Unchanged)
  return { kind: PlanKind.Update, crmId: entry.crmId, payload, hash }
}

// Returns:
//   Delete{crmId}    - linked: delete by CRM id
//   Delete{}         - a create was sent but never confirmed: look up by our id, then delete
//   Skip(neverSynced) - never sent: nothing exists in the CRM, nothing to do
const planDelete = (entry: Entry | undefined): Plan => {
  if (entry?.crmId) return { kind: PlanKind.Delete, crmId: entry.crmId }
  // a create was sent but we never saw the answer; remove() looks it up by our id
  if (entry?.attempted) return { kind: PlanKind.Delete }
  return skip(SkipReason.NeverSynced)
}

const skip = (reason: SkipReason): SkipPlan => ({ kind: PlanKind.Skip, reason })

// Make the CRM call a plan asks for and record the outcome on the sync state entry. Throws
// whatever the client throws (RateLimited / Retryable / Rejected); the dispatcher decides
// what a failure means. Resolves with nothing; the result is written to ctx.entry.
//
// Note: the delete-lookup and the recreate below make two calls on one token. They're rare;
// if they weren't, they'd need to take a second token.
export const callCrm = (ctx: CallContext, plan: CallPlan): Promise<void> => {
  switch (plan.kind) {
    case PlanKind.Upsert:
      return upsert(ctx, plan)
    case PlanKind.Update:
      return update(ctx, plan)
    case PlanKind.Delete:
      return remove(ctx, plan)
    default:
      return assertNever(plan)
  }
}

// Create-or-update keyed on our id. Marks `attempted` BEFORE the call, so if the response is
// lost a later delete knows to look the record up. On success saves crmId and hash.
const upsert = async ({ client, entry, tenant, recordId }: CallContext, plan: UpsertPlan) => {
  entry.attempted = true
  entry.crmId = await client.upsert(tenant, recordId, plan.payload)
  entry.hash = plan.hash
}

// Update by CRM id, then save the hash. A 404 (deleted in the CRM UI) is recreated with an
// upsert, which saves the new crmId; counted via onRecreate.
const update = async (ctx: CallContext, plan: UpdatePlan) => {
  const { client, entry, tenant, recordId } = ctx
  try {
    await client.update(tenant, plan.crmId, plan.payload)
  } catch (err) {
    if (!(err instanceof NotFound)) throw err
    // Someone deleted it on the CRM side. We recreate, since our side owns this record.
    // Whether that's right is a product decision.
    // TODO: make it a rule option (recreate / unlink / dead letter)
    ctx.onRecreate()
    entry.crmId = await client.upsert(tenant, recordId, plan.payload)
  }
  entry.hash = plan.hash
}

// Delete by CRM id (looked up by our id if we never learned it). Already gone counts as done.
// Clears the entry's link so a later re-create starts from scratch.
const remove = async ({ client, entry, tenant, recordId }: CallContext, plan: DeletePlan) => {
  const crmId = plan.crmId ?? (await client.findId(tenant, recordId))
  if (crmId) await client.remove(tenant, crmId)
  entry.crmId = undefined
  entry.hash = undefined
  entry.attempted = false
}

// Compile-time exhaustiveness check for the switches above: `x` is `never` only if every case
// is handled, so a new OpType or PlanKind without a case fails to compile.
// At runtime it's only reachable if the types are lying (e.g. an unvalidated op of 'merge'
// cast to Change); it throws, and the dispatcher dead letters the record.
const assertNever = (x: never): never => {
  throw new Error(`unhandled case: ${JSON.stringify(x)}`)
}

// Returns the dead letter record for a record we've given up on: what, how many attempts,
// why, and the ajv / CRM details for a Rejected.
export const generateDeadLetterInfo = (lane: Lane, item: Item, err: unknown): DeadLetter => {
  return {
    at: new Date().toISOString(),
    tenant: lane.tenant,
    crm: lane.crm,
    recordId: item.change.recordId,
    op: item.change.op,
    version: item.change.version,
    attempts: item.attempt,
    reason: err instanceof Error ? err.message : String(err),
    details: err instanceof Rejected ? err.details : undefined,
  }
}

// Any successful call proves the CRM is up for this tenant: clear the outage breaker.
export const resetFailures = (lane: Lane) => {
  lane.failing.clear()
  lane.outages = 0
}

// One timer per lane: keep whichever wake-up comes first. Call onWake (drain) in `ms`.
// Returns nothing. Several callers may ask for different wake-ups (token refill in 100ms,
// retry due in 2s); an earlier one replaces a later one, a later one is ignored, because
// drain() recomputes everything when it runs and schedules the next wake-up itself.
export const scheduleWake = (lane: Lane, ms: number, onWake: () => void) => {
  const at = Date.now() + ms
  // a timer already fires at or before this: it covers us
  if (lane.timer && lane.timerAt <= at) return
  // ours is earlier: replace the existing one (clearTimeout(undefined) is a no-op)
  clearTimeout(lane.timer)
  lane.timerAt = at
  lane.timer = setTimeout(
    () => {
      // mark "no timer" first, so onWake (drain) can schedule the next one
      lane.timer = undefined
      lane.timerAt = Infinity
      onWake()
    },
    // nextDueIn() returns 0 when a retry is already due; keep a 1ms floor so the wake-up
    // always runs as its own task, after the current drain() has returned
    Math.max(1, ms),
  )
  // don't let a pending wake-up keep the process alive on shutdown. `?.` because unref only
  // exists on Node timers (not in browsers or some fake timers).
  lane.timer.unref?.()
}

// Returns the /stats view of a lane: waiting, sending, current rate (after AIMD), paused.
export const describeLane = (l: Lane) => {
  return {
    tenant: l.tenant,
    crm: l.crm,
    waiting: l.queue.waiting,
    sending: l.sending,
    perSecond: Math.round(l.bucket.perSecond * 100) / 100,
    paused: l.bucket.paused,
  }
}

// Never drop a lane with work, a call out, a pending wake-up, or an active pause: forgetting
// a CRM's "back off" can get the customer's integration throttled harder.
// Returns true only for an empty, quiet lane idle for at least `idleMs`.
export const canEvict = (lane: Lane, now: number, idleMs: number) => {
  if (!lane.queue.isEmpty || lane.sending > 0 || lane.timer || lane.bucket.paused) return false
  return now - lane.lastActive >= idleMs
}

// Returns true when no call is in flight and every lane's queue is empty.
export const allIdle = (lanes: Iterable<Lane>, sending: number) => {
  if (sending > 0) return false
  for (const lane of lanes) if (!lane.queue.isEmpty) return false
  return true
}

// Resolve when `done` resolves or the timeout passes, whichever is first.
export const waitUntil = async (done: Promise<void>, timeoutMs: number) => {
  let timer: NodeJS.Timeout | undefined
  await Promise.race([
    done,
    new Promise<void>((r) => {
      timer = setTimeout(r, timeoutMs)
      timer.unref?.()
    }),
  ])
  clearTimeout(timer)
}
