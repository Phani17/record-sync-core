// MOCK. Stand-in for a real CRM API, so the exercise runs without a Salesforce org.
// Behaves badly on purpose: per-tenant rate limits, latency, random 5xx, and timeouts where
// the write actually went through but we never hear back.
//
// Modelled on the real APIs where it matters to the design: Salesforce answers an exhausted
// quota with 403 REQUEST_LIMIT_EXCEEDED, HubSpot with 429 + Retry-After, and both support
// create-or-update keyed on our id (Salesforce: external id field, HubSpot: unique property).
//
// Not modelled: OAuth / token expiry (401), field-level
// error bodies, Salesforce's rolling 24h quota (squeezed into a 1s window so the simulation
// finishes in seconds), batch endpoints.

export class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly body: unknown = {},
    readonly headers: Record<string, string> = {},
  ) {
    super(`HTTP ${status}`)
  }
}

export interface FakeCrmOptions {
  idPrefix: string
  // sliding window, per tenant
  limit: { max: number; windowMs: number }
  tenantLimits?: Record<string, number>
  // how this CRM says "too many requests" (Salesforce: 403, HubSpot: 429 + Retry-After)
  overLimit: (retryAfterMs: number) => HttpError
  latencyMs?: [number, number]
  failureRate?: number
  // the write lands, then the response is lost
  lostResponseRate?: number
  // optional server-side validation, return a reason to reject
  reject?: (payload: any) => string | undefined
  random?: () => number
  now?: () => number
}

interface Stored {
  ourId: string
  payload: unknown
}

export class FakeCrm {
  calls = 0
  readonly callsByTenant = new Map<string, number>()
  private records = new Map<string, Map<string, Stored>>()
  private byOurId = new Map<string, Map<string, string>>()
  private windows = new Map<string, number[]>()
  private seq = 0
  private random: () => number
  private now: () => number

  constructor(private opts: FakeCrmOptions) {
    this.random = opts.random ?? Math.random
    this.now = opts.now ?? (() => Date.now())
  }

  // create, or update if a record with our id already exists. This is what makes a retried
  // create safe (Salesforce: upsert on an external id field).
  upsert(tenant: string, ourId: string, payload: unknown) {
    return this.call(tenant, payload, () => {
      const existing = this.ids(tenant).get(ourId)
      if (existing) {
        this.store(tenant).set(existing, { ourId, payload })
        return { id: existing, created: false }
      }
      const id = `${this.opts.idPrefix}${String(++this.seq).padStart(9, '0')}`
      this.store(tenant).set(id, { ourId, payload })
      this.ids(tenant).set(ourId, id)
      return { id, created: true }
    })
  }

  update(tenant: string, id: string, payload: unknown) {
    return this.call(tenant, payload, () => {
      const rec = this.store(tenant).get(id)
      if (!rec) throw new HttpError(404, { message: 'not found' })
      rec.payload = payload
    })
  }

  remove(tenant: string, id: string) {
    return this.call(tenant, undefined, () => {
      const rec = this.store(tenant).get(id)
      if (!rec) throw new HttpError(404, { message: 'not found' })
      this.store(tenant).delete(id)
      this.ids(tenant).delete(rec.ourId)
    })
  }

  findByOurId(tenant: string, ourId: string) {
    return this.call(tenant, undefined, () => this.ids(tenant).get(ourId))
  }

  // test / simulation helpers - no limits, no latency
  peek(tenant: string, ourId: string): unknown {
    const id = this.ids(tenant).get(ourId)
    return id ? this.store(tenant).get(id)?.payload : undefined
  }

  count(tenant: string) {
    return this.store(tenant).size
  }

  // simulates someone deleting the record by hand in the CRM UI
  deleteBehindOurBack(tenant: string, ourId: string) {
    const id = this.ids(tenant).get(ourId)
    if (!id) return
    this.store(tenant).delete(id)
    this.ids(tenant).delete(ourId)
  }

  // Every fake API call goes through here, in this order: count it → latency → per-tenant
  // rate limit (overLimit error) → random 503 → optional 400 reject → do the write → maybe
  // "lose" the response (504 AFTER the write landed). Returns fn()'s result.
  private async call<T>(tenant: string, payload: unknown, fn: () => T): Promise<T> {
    this.calls++
    this.callsByTenant.set(tenant, (this.callsByTenant.get(tenant) ?? 0) + 1)

    const [lo, hi] = this.opts.latencyMs ?? [0, 0]
    if (hi > 0) await sleep(lo + this.random() * (hi - lo))
    else await Promise.resolve()

    this.checkLimit(tenant)
    if (this.random() < (this.opts.failureRate ?? 0)) {
      throw new HttpError(503, { message: 'service unavailable' })
    }
    const reason = payload !== undefined ? this.opts.reject?.(payload) : undefined
    if (reason) throw new HttpError(400, { message: reason })

    const result = fn()
    if (this.random() < (this.opts.lostResponseRate ?? 0)) {
      throw new HttpError(504, { message: 'gateway timeout' })
    }
    return result
  }

  private checkLimit(tenant: string) {
    const { windowMs } = this.opts.limit
    const max = this.opts.tenantLimits?.[tenant] ?? this.opts.limit.max
    const now = this.now()
    const hits = this.windows.get(tenant) ?? []
    while (hits.length && hits[0] <= now - windowMs) hits.shift()
    if (hits.length >= max) {
      this.windows.set(tenant, hits)
      throw this.opts.overLimit(hits[0] + windowMs - now)
    }
    hits.push(now)
    this.windows.set(tenant, hits)
  }

  private store(tenant: string) {
    let m = this.records.get(tenant)
    if (!m) this.records.set(tenant, (m = new Map()))
    return m
  }

  private ids(tenant: string) {
    let m = this.byOurId.get(tenant)
    if (!m) this.byOurId.set(tenant, (m = new Map()))
    return m
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

// Defaults that roughly look like the real thing.

export const fakeSalesforce = (opts: Partial<FakeCrmOptions> = {}) => {
  return new FakeCrm({
    idPrefix: '003',
    limit: { max: 10, windowMs: 1000 },
    // Salesforce returns 403 for an exhausted API quota, not 429
    overLimit: () =>
      new HttpError(403, [
        { errorCode: 'REQUEST_LIMIT_EXCEEDED', message: 'TotalRequests Limit exceeded.' },
      ]),
    ...opts,
  })
}

// HubSpot: numeric ids, 100 calls per rolling 10s per account (Free / Starter), answered with
// a 429 and Retry-After when exceeded.
export const fakeHubspot = (opts: Partial<FakeCrmOptions> = {}) => {
  return new FakeCrm({
    idPrefix: '',
    limit: { max: 100, windowMs: 10_000 },
    overLimit: (ms) =>
      new HttpError(
        429,
        { status: 'error', policyName: 'TEN_SECONDLY_ROLLING' },
        { 'retry-after': String(Math.max(1, Math.ceil(ms / 1000))) },
      ),
    ...opts,
  })
}
