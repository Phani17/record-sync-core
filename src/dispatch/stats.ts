import { Injectable } from '@nestjs/common'
import { ChangeResult, SkipReason } from './dispatcher-helpers'

// Counters that aren't already a change result or a skip reason
export const Metric = {
  Received: 'received',
  SkippedByRule: 'skippedByRule',
  Sent: 'sent',
  RateLimited: 'rateLimited',
  Retried: 'retried',
  OutagePauses: 'outagePauses',
  Recreated: 'recreated',
  DeadLettered: 'deadLettered',
} as const

const counted = [
  ChangeResult.Queued,
  ChangeResult.Coalesced,
  ChangeResult.Stale,
  ChangeResult.Pending,
  ChangeResult.Full,
  SkipReason.Unchanged,
  SkipReason.NeverSynced,
] as const

const counters = [...Object.values(Metric), ...counted]

export type Counter = (typeof Metric)[keyof typeof Metric] | (typeof counted)[number]

@Injectable()
export class Stats {
  readonly counts = Object.fromEntries(counters.map((c) => [c, 0])) as Record<Counter, number>
  // last N latencies, enough for rough percentiles
  private samples: number[] = []
  private next = 0
  // small per-tenant sample, so we can see whether one tenant is worse off than the rest
  private byTenant = new Map<string, number[]>()

  constructor(private maxSamples = 20_000) {}

  increment(name: Counter, n = 1) {
    this.counts[name] += n
  }

  latency(ms: number, tenant?: string) {
    if (this.samples.length < this.maxSamples) this.samples.push(ms)
    else this.samples[this.next++ % this.maxSamples] = ms

    if (!tenant) return
    const list = this.byTenant.get(tenant) ?? []
    list.push(ms)
    if (list.length > 500) list.shift()
    this.byTenant.set(tenant, list)
  }

  percentile(p: number, tenant?: string) {
    const list = tenant ? (this.byTenant.get(tenant) ?? []) : this.samples
    if (!list.length) return 0
    const sorted = [...list].sort((a, b) => a - b)
    return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))]
  }

  snapshot() {
    return {
      ...this.counts,
      latencyMs: { p50: this.percentile(50), p99: this.percentile(99) },
    }
  }
}
