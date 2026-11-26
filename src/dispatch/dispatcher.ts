// The dispatcher turns a stream of record changes into CRM calls.
//
//   push -> rules -> stale check -> lane queue (coalesce)
//   one lane per (tenant, crm)
//   drain -> token ready? -> oldest ready record -> plan -> send
//     plan: map + validate + hash, no network. Invalid -> dead letter, unchanged -> skip.
//   send ok           -> remember crm id, hash, version
//        quota (403)   -> pause lane, halve rate, record back to the front
//        5xx / timeout -> backoff + retry; many records failing = outage, pause the lane
//        4xx / invalid -> dead letter
//
// Why it's shaped like this:
// - Rate limits belong to the customer's CRM, per tenant. So the unit of scheduling is the tenant: one tenant's backlog can't slow anyone else down.
// - We sync state, not operations. A record waiting for quota goes out once, with its latest snapshot, however many times it changed.
// - One call in flight per record gives per-record ordering without locks.
// - Event driven (push, call finished, timer). No polling loops, no busy waiting.
// - Single threaded per process, no shared state between processes. Scale-out is by pinning
//   tenants to processes (Kafka partition ownership), so there's nothing to coordinate.
//
// This file keeps the scheduling decisions. Lane construction, planning, the CRM call itself,
// timers and small checks live in dispatcher-helpers.ts.

import {
  BeforeApplicationShutdown,
  Inject,
  Injectable,
  Logger,
  OnApplicationShutdown,
  OnModuleInit,
} from '@nestjs/common'
import { Change, CrmName, OpType } from '../changes/change'
import { CONFIG, Config } from '../config'
import { CRM_CLIENTS, CrmClients } from '../crm/crm-client'
import { RateLimited, Rejected, Retryable } from '../crm/errors'
import { decide, Decision, ruleFor } from '../rules/rules'
import { SyncState } from '../sync-state/sync-state'
import { backoff } from './backoff'
import { DeadLetters } from './dead-letters'
import {
  allIdle,
  CallPlan,
  callCrm,
  canEvict,
  ChangeResult,
  generateDeadLetterInfo,
  describeLane,
  Lane,
  laneKey,
  newLane,
  Plan,
  PlanKind,
  generatePlan,
  resetFailures,
  scheduleWake,
  waitUntil,
} from './dispatcher-helpers'
import { Metric, Stats } from './stats'
import { Item } from './tenant-queue'

@Injectable()
export class Dispatcher implements OnModuleInit, BeforeApplicationShutdown, OnApplicationShutdown {
  private readonly log = new Logger(Dispatcher.name)
  // one lane per (tenant, crm), created on first change, dropped by evictIdle
  private lanes = new Map<string, Lane>()
  // CRM calls in flight across ALL lanes, capped by GLOBAL_CONCURRENCY. Each lane also has
  // its own `lane.sending`, capped by TENANT_CONCURRENCY.
  private sending = 0
  // lanes that had work but couldn't send because the process-wide cap was hit
  private starved = new Set<Lane>()
  private idleWaiters: Array<() => void> = []
  private sweeper?: NodeJS.Timeout
  private stopping = false
  private stopped?: Promise<void>

  constructor(
    @Inject(CONFIG) private config: Config,
    @Inject(CRM_CLIENTS) private clients: CrmClients,
    private state: SyncState,
    private deadLetters: DeadLetters,
    private stats: Stats,
  ) {}

  // true once SIGTERM is received; /health answers 503 and push() refuses new work
  get draining() {
    return this.stopping
  }

  get laneCount() {
    return this.lanes.size
  }

  // Entry point for one change (from POST /changes, later a Kafka consumer). Synchronous: it
  // only decides and queues; the CRM call happens later in drain() → send().
  //
  // Steps: draining? → rules (skip / turn into delete) → replay check against sync state →
  // the tenant's lane queue → kick drain().
  //
  // Returns a ChangeResult:
  //   draining  - shutting down, not accepted (HTTP 503)
  //   skipped   - the tenant's rule says don't sync this. Safe to ack.
  //   stale     - this version (or newer) is already finished. Safe to ack.
  //   queued    - accepted, waiting for a token
  //   coalesced - folded into a change for the same record that was already waiting
  //   pending   - we already hold this exact version and haven't finished it. Do NOT ack yet.
  //   full      - the tenant has too many distinct records waiting, not accepted (HTTP 429)
  //
  // | Scenario                                              | Result                          |
  // |-------------------------------------------------------|---------------------------------|
  // | SIGTERM already received                              | draining (HTTP 503)             |
  // | Contact has no email (default rule)                   | skipped                         |
  // | Rule onLeave: delete, contact churns                  | rewritten to a delete, queued   |
  // | Kafka redelivers v1 after v1 finished                 | stale (safe to ack)             |
  // | v1 still in the queue, v1 arrives again               | pending (don't ack yet)         |
  // | First change for the record                           | queued                          |
  // | v2 arrives while v1 waits for a token                 | coalesced                       |
  // | 50,001st distinct record for one tenant               | full (HTTP 429)                 |
  push(change: Change): ChangeResult {
    // Shutting down: refuse new work so it stays in the source (Kafka) and gets picked up by
    // whoever owns this tenant next. Nothing is acked that we haven't finished.
    if (this.stopping) return ChangeResult.Draining
    this.stats.increment(Metric.Received)

    const decision = decide(ruleFor(this.config, change.tenant, change.crm), change)
    if (decision === Decision.Skip) {
      this.stats.increment(Metric.SkippedByRule)
      return ChangeResult.Skipped
    }
    if (decision === Decision.Delete && change.op !== OpType.Delete) {
      change = { ...change, op: OpType.Delete, contact: undefined }
    }

    const currState = this.state.get(change.tenant, change.crm, change.recordId)
    if (currState && change.version <= currState.version) {
      // already done with this version or a newer one (replay after restart, duplicate delivery)
      this.stats.increment(ChangeResult.Stale)
      return ChangeResult.Stale
    }

    const lane = this.lane(change.tenant, change.crm)
    lane.lastActive = Date.now()
    const pushed = lane.queue.push(change)
    // the queue says 'stale' when it already holds this version; that's not done yet
    const result = pushed === ChangeResult.Stale ? ChangeResult.Pending : pushed
    this.stats.increment(result)
    if (result === ChangeResult.Queued || result === ChangeResult.Coalesced) this.drain(lane)
    return result
  }

  // Resolves once nothing is queued or in flight in any lane. Used by tests, the simulation
  // and shutdown. checkIdle() is what resolves it.
  idle(): Promise<void> {
    if (allIdle(this.lanes.values(), this.sending)) return Promise.resolve()
    return new Promise((resolve) => this.idleWaiters.push(resolve))
  }

  // Returns a plain view of every lane (waiting, sending, current rate, paused) for /stats.
  lanesSnapshot() {
    return [...this.lanes.values()].map(describeLane)
  }

  // Drop lanes that have been quiet for a while. A lane holds a queue, a bucket and a timer,
  // so without this, memory grows with every tenant we've seen, not only the ones active now.
  // Never drop a paused lane: forgetting a CRM's "back off" can impact us.
  // Runs every 60s (onModuleInit). Returns how many lanes were dropped.
  evictIdle(now = Date.now()) {
    let dropped = 0
    for (const [key, lane] of this.lanes) {
      if (!canEvict(lane, now, this.config.laneIdleMs)) continue
      this.lanes.delete(key)
      this.starved.delete(lane)
      // sync state for the lane is kept; it's what stops the next change re-creating records
      dropped++
    }
    return dropped
  }

  // Nest lifecycle: start the idle-lane sweeper. unref() so it never keeps the process alive.
  onModuleInit() {
    this.sweeper = setInterval(() => this.evictIdle(), 60_000)
    this.sweeper.unref?.()
  }

  // SIGTERM (deploy, scale-in): stop taking work, give in-flight and queued calls a chance to
  // finish. Whatever is left is still un-acked in the source and will be redelivered; the
  // version check and upserts make that redelivery harmless.
  // Returns the same promise on every call (??=), so calling it twice doesn't drain twice.
  beforeApplicationShutdown() {
    this.stopped ??= this.stop()
    return this.stopped
  }

  // Nest lifecycle, after the drain: clear the sweeper and every lane's wake-up timer.
  onApplicationShutdown() {
    if (this.sweeper) clearInterval(this.sweeper)
    for (const lane of this.lanes.values()) clearTimeout(lane.timer)
  }

  // Flip to draining, log what's left, then wait for idle() or SHUTDOWN_GRACE_MS, whichever
  // comes first. Resolves either way; leftovers are redelivered by the source.
  private async stop() {
    this.stopping = true
    const waiting = this.lanesSnapshot().reduce((n, l) => n + l.waiting + l.sending, 0)
    if (waiting) this.log.log(`draining ${waiting} records before shutdown`)

    // done when everything is sent, or when the grace period runs out
    await waitUntil(this.idle(), this.config.shutdownGraceMs)
  }

  // Returns the lane for (tenant, crm), creating it with newLane() on first use.
  private lane(tenant: string, crm: CrmName): Lane {
    const key = laneKey(tenant, crm)
    let lane = this.lanes.get(key)
    if (!lane) {
      lane = newLane(this.config, tenant, crm)
      this.lanes.set(key, lane)
    }
    return lane
  }

  // Send as much as this lane's tokens and concurrency allow, then go quiet until something
  // changes: a push, a call finishing, the bucket refilling or a retry coming due.
  //
  // Each loop turn: process cap hit? → park in `starved`. Nothing waiting? → stop. No token
  // yet? → wake() later. Otherwise take() a record, generatePlan(), and either finish it (skip),
  // fail it (invalid), or spend a token and start send() without awaiting it.
  // Returns nothing; its effect is calls started and/or one wake-up scheduled.
  //
  // | Scenario                                              | Result                          |
  // |-------------------------------------------------------|---------------------------------|
  // | 4 calls already in flight for this lane               | loop doesn't run; next send's   |
  // |                                                       | finally re-drains               |
  // | 500 calls in flight across the process                | lane parked in starved          |
  // | Bucket empty (10/s, 10 sent this second)              | wake(~100ms), return            |
  // | Only `next` has work (record's call in flight)        | take() → undefined, break       |
  // | Company name 300 chars                                | Rejected → dead letter, no token|
  // | Mapped payload unchanged                              | Skip(unchanged) → finish, no    |
  // |                                                       | token                           |
  // | Token available, real plan                            | send() started, not awaited     |
  // | A record is backing off                               | wake when nextDueIn() is due    |
  private drain(lane: Lane) {
    while (lane.sending < this.config.tenantConcurrency) {
      if (this.sending >= this.config.globalConcurrency) {
        this.starved.add(lane)
        return
      }

      // nothing waiting: fall through to the idle check below. (Returning here when the
      // bucket happened to be empty left idle() hanging after the last send.)
      if (lane.queue.waiting === 0) break

      const wait = lane.bucket.waitMs()
      if (wait > 0) {
        this.wake(lane, wait)
        return
      }

      const item = lane.queue.take(Date.now())
      if (!item) break

      let plan: Plan
      try {
        plan = generatePlan(
          this.state.get(lane.tenant, lane.crm, item.change.recordId),
          item.change,
          this.clients[lane.crm],
        )
      } catch (err) {
        this.fail(lane, item, err)
        continue
      }

      if (plan.kind === PlanKind.Skip) {
        this.stats.increment(plan.reason)
        this.finish(lane, item)
        continue
      }

      // only real calls spend a token
      if (!lane.bucket.take()) {
        lane.queue.putBack(item)
        this.wake(lane, lane.bucket.waitMs())
        return
      }
      void this.send(lane, item, plan)
    }

    const due = lane.queue.nextDueIn(Date.now())
    if (due !== undefined) this.wake(lane, due)
    this.checkIdle()
  }

  // One CRM call for one record. Counts it against both caps (lane and process), runs
  // callCrm(), then: success → speedUp, reset the outage counter, stats, finish(). Error →
  // fail(). Always (finally) → release the caps and drain() again, then feed starved lanes.
  // Never throws: every outcome ends in finish() or fail().
  private async send(lane: Lane, item: Item, plan: CallPlan) {
    lane.sending++
    this.sending++
    const { tenant, crm } = lane

    try {
      const recordId = item.change.recordId
      await callCrm(
        {
          client: this.clients[crm],
          entry: this.state.entry(tenant, crm, recordId),
          tenant,
          recordId,
          onRecreate: () => this.stats.increment(Metric.Recreated),
        },
        plan,
      )

      lane.bucket.speedUp()
      resetFailures(lane)
      this.stats.increment(Metric.Sent)
      this.stats.latency(Date.now() - item.firstSeenAt, tenant)
      this.finish(lane, item)
    } catch (err) {
      this.fail(lane, item, err)
    } finally {
      lane.sending--
      this.sending--
      lane.lastActive = Date.now()
      this.drain(lane)
      this.feedStarved()
    }
  }

  // The record is done for this version (sent, or skipped as unchanged / never synced).
  // Saves the version in sync state, so a redelivery comes back 'stale', and calls
  // queue.done(), which releases a change that arrived for this record meanwhile.
  //
  // | Scenario                                              | Result                          |
  // |-------------------------------------------------------|---------------------------------|
  // | v1 upserted                                           | version 1 saved, record done    |
  // | v3 sent while v2's entry says version 2               | version 3 saved                 |
  // | v2 arrived while v1 was in flight                     | v1 saved, v2 moves to ready     |
  private finish(lane: Lane, item: Item) {
    const { recordId, version } = item.change
    const e = this.state.entry(lane.tenant, lane.crm, recordId)
    e.version = Math.max(e.version, version)
    // TODO: this is where the source gets acked (Kafka offset / outbox row), once there is one
    lane.queue.done(recordId)
  }

  // Decide what a failed plan or call means. Returns nothing; the record ends up in one of:
  //   RateLimited          → pause the lane, halve the rate, record to the front (putBack)
  //   Retryable, 5+ records → outage: pause the whole lane with backoff, record to the front
  //   Retryable            → attempt++, back off (queue.retry), dead letter after maxAttempts
  //   Rejected / unknown   → dead letter, record leaves the queue (queue.done)
  //
  // | Scenario                                              | Result                          |
  // |-------------------------------------------------------|---------------------------------|
  // | Salesforce 403 REQUEST_LIMIT_EXCEEDED                 | rate halved (once per pause),   |
  // |                                                       | lane paused 1s, putBack, no     |
  // |                                                       | attempt counted                 |
  // | 5th different record failing in a row (org down)      | outage: lane paused with        |
  // |                                                       | growing backoff, putBack        |
  // | One 504 / timeout                                     | attempt++, retry after backoff  |
  // | 6th failed attempt on the same version                | dead letter                     |
  // | Salesforce 400 DUPLICATE_VALUE / schema Rejected      | dead letter right away          |
  // | Unexpected error (a bug)                              | warning logged, dead letter     |
  private fail(lane: Lane, item: Item, err: unknown) {
    if (err instanceof RateLimited) {
      this.stats.increment(Metric.RateLimited)
      // several calls can be in flight when the limit hits; only slow down once per pause
      if (!lane.bucket.paused) lane.bucket.slowDown()
      lane.bucket.pauseUntil(Date.now() + err.retryAfterMs)
      lane.queue.putBack(item)
      return
    }

    if (err instanceof Retryable) {
      const { baseMs, capMs, maxAttempts } = this.config.retry

      // Lots of different records failing = the CRM (or our network to it) is down for this
      // tenant. Pause the whole lane and probe with one call at a time, backing off between
      // probes, so a long outage doesn't dead letter every good record. A single bad record
      // never trips this; it just runs out of retries on its own.
      lane.failing.add(item.change.recordId)
      if (lane.failing.size >= this.config.outageAfter) {
        lane.outages++
        this.stats.increment(Metric.OutagePauses)
        lane.bucket.pauseUntil(Date.now() + backoff(lane.outages, baseMs, capMs))
        lane.queue.putBack(item)
        if (lane.outages === 1 || lane.outages % 20 === 0) {
          this.log.warn(`${lane.tenant}/${lane.crm} looks down (${err.message}), pausing`)
        }
        return
      }

      item.attempt++
      if (item.attempt < maxAttempts) {
        this.stats.increment(Metric.Retried)
        lane.queue.retry(item, Date.now() + backoff(item.attempt, baseMs, capMs), err.message)
        return
      }
    }

    // Rejected, out of retries, or something we didn't expect
    if (!(err instanceof Retryable)) item.attempt++ // retryable already counted above
    if (!(err instanceof Rejected) && !(err instanceof Retryable)) {
      this.log.warn(
        `unexpected error for ${lane.tenant}/${item.change.recordId}: ${err instanceof Error ? err.message : err}`,
      )
    }
    this.stats.increment(Metric.DeadLettered)
    const letter = generateDeadLetterInfo(lane, item, err)
    this.deadLetters.add(letter)
    lane.queue.done(item.change.recordId)
  }

  // Run drain(lane) again in `ms`. One timer per lane; an earlier wake-up wins.
  private wake(lane: Lane, ms: number) {
    scheduleWake(lane, ms, () => this.drain(lane))
  }

  // A call just finished, so process capacity freed up: re-drain lanes that were parked
  // because GLOBAL_CONCURRENCY was hit, until the cap is reached again.
  private feedStarved() {
    for (const lane of [...this.starved]) {
      if (this.sending >= this.config.globalConcurrency) return
      this.starved.delete(lane)
      this.drain(lane)
    }
  }

  // If nothing is queued or in flight anywhere, resolve everyone waiting on idle().
  private checkIdle() {
    if (!this.idleWaiters.length || !allIdle(this.lanes.values(), this.sending)) return
    const waiters = this.idleWaiters
    this.idleWaiters = []
    waiters.forEach((w) => w())
  }
}
