import { Change, OpType } from '../changes/change'

export interface Item {
  change: Change
  attempt: number
  notBefore: number
  // when the oldest change folded into this item arrived. Latency is measured from here,
  // otherwise coalescing would make our numbers look better than they are.
  firstSeenAt: number
  lastError?: string
}

export const PushResult = {
  Queued: 'queued',
  Coalesced: 'coalesced',
  Stale: 'stale',
  Full: 'full',
} as const
export type PushResult = (typeof PushResult)[keyof typeof PushResult]

// Fold a newer change for the same record into an older one that is not sent yet.
// We always send the latest snapshot, so the only thing to work out is the op.
// Returns the change to keep:
//   anything → Delete   = Delete (the record is gone, whatever happened before)
//   Create   → Update   = Create with the newer snapshot (the CRM has never seen it)
//   otherwise           = the newer change as is (Update → Update, Delete → Create, ...)
//
// | Scenario                                   | Result                                       |
// |--------------------------------------------|----------------------------------------------|
// | Create v1 waiting, Update v2 arrives       | Create with v2's snapshot (CRM never saw it) |
// | Update v1 waiting, Delete v2 arrives       | Delete                                       |
// | Create v1 waiting, Delete v2 arrives       | Delete → generatePlan: Skip(neverSynced)     |
// | Delete v1 waiting, Create v2 arrives       | Create → linked, so generatePlan: Update     |
export const merge = (older: Change, newer: Change): Change => {
  if (newer.op === OpType.Delete) return newer
  // still never sent, so it's still a create whatever happened in between
  if (older.op === OpType.Create) return { ...newer, op: OpType.Create }
  return newer
}

// Pending work for one tenant + CRM pair.
//
// A record lives in exactly one of these at a time (except `next`, which holds a change that
// arrived while the record was in flight):
//   ready    - waiting its turn, FIFO by first arrival
//   due      - retries / put-backs whose wait is over, served before `ready`
//   delayed  - backing off after a failure
//   inFlight - a call is out for it right now
//   next     - a change that arrived while the record was in flight. Held back so we never
//              have two calls for the same record racing each other.
export class TenantQueue {
  private ready = new Map<string, Item>()
  private due = new Map<string, Item>()
  private delayed = new Map<string, Item>()
  private inFlight = new Map<string, Item>()
  private next = new Map<string, Item>()
  private nextDueAt = Infinity

  constructor(private readonly max: number) {}

  // Distinct records we hold, checked against `max` (next always shadows an inFlight record,
  // so it isn't counted twice).
  get size() {
    return this.ready.size + this.due.size + this.delayed.size + this.inFlight.size
  }

  // Records that still need a call (everything except what's in flight right now).
  get waiting() {
    return this.ready.size + this.due.size + this.delayed.size + this.next.size
  }

  get isEmpty() {
    return this.size === 0
  }

  // Add a change for a record. Checked in this order:
  //   1. already waiting (ready / due / delayed / next): an older or equal version is a
  //      replay → Stale. A newer one replaces the waiting snapshot → Coalesced.
  //      Still ONE item, ONE future call. The item keeps its place in line and any backoff
  //      it's serving, but its attempt count restarts: new data gets a full set of retries.
  //   2. in flight: an older or equal version → Stale. A newer one is parked in `next`,
  //      never sent alongside the call in flight → Queued.
  //   3. new record over `max` → Full (the producer retries later).
  //   4. new record → `ready` → Queued.
  //
  // | Scenario                                          | Result                               |
  // |---------------------------------------------------|--------------------------------------|
  // | New record                                        | Queued (ready)                       |
  // | v2 arrives, v1 still waiting                      | Coalesced (one item, v2's snapshot)  |
  // | v1 arrives again (or v0), v1 still waiting        | Stale (push() reports 'pending')     |
  // | v1 in flight, v2 arrives                          | Queued (parked in next)              |
  // | v1 in flight, v2 in next, v3 arrives              | Coalesced into next (now v3)         |
  // | v1 in flight, v1 arrives again                    | Stale                                |
  // | v1 backing off (attempt 4), v5 arrives            | Coalesced: attempt 0, same wait      |
  // | Queue at max, new record                          | Full                                 |
  // | Queue at max, update for a record already held    | Coalesced (cap counts new records)   |
  push(change: Change): PushResult {
    const id = change.recordId

    for (const map of [this.ready, this.due, this.delayed, this.next]) {
      const item = map.get(id)
      if (!item) continue
      if (change.version <= item.change.version) return PushResult.Stale
      absorb(item, change)
      return PushResult.Coalesced
    }

    const sending = this.inFlight.get(id)
    if (sending) {
      if (change.version <= sending.change.version) return PushResult.Stale
      this.next.set(id, newItem(change))
      return PushResult.Queued
    }

    // Only brand-new records count against the cap. Updates to records we already hold
    // are free because they coalesce.
    if (this.size >= this.max) return PushResult.Full

    this.ready.set(id, newItem(change))
    return PushResult.Queued
  }

  // Next record to send. First moves backed-off records whose wait is over into `due`
  // (promote), then takes from `due` before `ready`, so retries and put-backs aren't starved
  // by new work. Returns the item, now in `inFlight`, or undefined if nothing is ready yet.
  //
  // | Scenario                                       | Result                                |
  // |------------------------------------------------|---------------------------------------|
  // | a in ready, b in ready                         | a (FIFO by first arrival)             |
  // | a backing off until t=500, b in ready, t=100   | b                                     |
  // | a backing off until t=500, c in ready, t=500   | a (promoted to due, served first)     |
  // | only a change parked in next (a in flight)     | undefined (next isn't takeable)       |
  take(now: number): Item | undefined {
    this.promote(now)
    const item = first(this.due) ?? first(this.ready)
    if (!item) return undefined

    const id = item.change.recordId
    this.due.delete(id)
    this.ready.delete(id)
    this.inFlight.set(id, item)
    return item
  }

  // The call (or skip / dead letter) for this record is over. Removes it from `inFlight`; if a
  // newer change arrived meanwhile (`next`), it becomes a normal `ready` item and goes next.
  //
  // | Scenario                                       | Result                                |
  // |------------------------------------------------|---------------------------------------|
  // | v1 call succeeded, nothing in next             | record leaves the queue               |
  // | v1 call succeeded, v2 in next                  | v2 moves to ready, sent next          |
  // | v1 dead lettered, v2 in next                   | v2 moves to ready as a fresh item     |
  done(recordId: string) {
    this.inFlight.delete(recordId)
    const n = this.next.get(recordId)
    if (n) {
      this.next.delete(recordId)
      this.ready.set(recordId, n)
    }
  }

  // The call failed transiently. Folds in any `next` change (release), then parks the item in
  // `delayed` until `notBefore`. nextDueAt tracks the earliest one, so take() and nextDueIn()
  // don't have to scan.
  //
  // | Scenario                                       | Result                                |
  // |------------------------------------------------|---------------------------------------|
  // | v1 failed (503), nothing in next               | delayed, attempt kept                 |
  // | v1 failed, v2 arrived mid-flight (next)        | delayed with v2's snapshot, attempt 0 |
  retry(item: Item, notBefore: number, error: string) {
    this.release(item)
    item.notBefore = notBefore
    item.lastError = error
    this.delayed.set(item.change.recordId, item)
    this.nextDueAt = Math.min(this.nextDueAt, notBefore)
  }

  // Rate limited, outage, or no token after planning: nothing wrong with the record. Folds in
  // any `next` change and puts it in `due`, which take() serves before `ready`. No attempt is
  // counted.
  //
  // | Scenario                                       | Result                                |
  // |------------------------------------------------|---------------------------------------|
  // | quota 403 on v1                                | due (ahead of ready), attempt kept    |
  // | quota 403 on v1, v2 in next                    | due with v2's snapshot, attempt 0     |
  putBack(item: Item) {
    this.release(item)
    this.due.set(item.change.recordId, item)
  }

  // ms until the earliest backed-off record is due, undefined if nothing is backing off
  nextDueIn(now: number): number | undefined {
    if (this.delayed.size === 0) return undefined
    return Math.max(0, this.nextDueAt - now)
  }

  // Take the item out of `inFlight` before it goes back in the queue. If a newer change was
  // parked in `next`, absorb it, so the retry sends the latest snapshot (with a fresh attempt
  // count) and there's still only one item for the record.
  private release(item: Item) {
    const id = item.change.recordId
    this.inFlight.delete(id)
    const n = this.next.get(id)
    if (n) {
      this.next.delete(id)
      absorb(item, n.change)
    }
  }

  // Move every delayed item whose notBefore has passed into `due`, and recompute nextDueAt.
  // Cheap when nothing is due: returns straight away if now < nextDueAt.
  private promote(now: number) {
    if (now < this.nextDueAt) return
    let soonest = Infinity
    for (const [id, item] of this.delayed) {
      if (item.notBefore <= now) {
        this.delayed.delete(id)
        this.due.set(id, item)
      } else {
        soonest = Math.min(soonest, item.notBefore)
      }
    }
    this.nextDueAt = soonest
  }
}

// Fold a newer change into an existing item. The attempt count restarts because the retries
// so far were for an older snapshot: without this, a record that failed 5 times on v1 would
// dead letter v2 (and its data) after a single failure. `notBefore` is left alone on purpose:
// if the CRM is struggling with this record, new data shouldn't let us hit it sooner.
// `lastError` is kept for debugging. The retry budget becomes per version: a record whose
// calls keep failing still dead letters once maxAttempts pass with no newer data.
const absorb = (item: Item, change: Change) => {
  item.change = merge(item.change, change)
  item.attempt = 0
}

// A fresh queue item: no attempts, no backoff, latency clock starts at receivedAt.
const newItem = (change: Change): Item => {
  return { change, attempt: 0, notBefore: 0, firstSeenAt: change.receivedAt }
}

// Oldest entry of a Map (Maps iterate in insertion order), or undefined if empty.
const first = <T>(map: Map<string, T>): T | undefined => {
  return map.values().next().value
}
