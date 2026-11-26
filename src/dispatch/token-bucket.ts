// Classic token bucket, plus a small AIMD tweak: when the CRM says we are over quota we halve
// our rate, and increment on every success. Our configured limit is a guess; the CRM's
// actual remaining quota is shared with whatever else the customer has plugged into it.
export class TokenBucket {
  private tokens: number
  private last: number
  private pausedUntil = 0
  private rate: number

  constructor(
    readonly capacity: number,
    readonly maxPerSecond: number,
    private now: () => number = () => Date.now(),
  ) {
    this.tokens = capacity
    this.rate = maxPerSecond
    this.last = now()
  }

  // the rate we're currently allowing ourselves (≤ maxPerSecond after AIMD)
  get perSecond() {
    return this.rate
  }

  // true while the CRM's "back off" (quota 403 or outage pause) is in effect
  get paused() {
    return this.now() < this.pausedUntil
  }

  // Spend one token for one CRM call. Returns false while paused or when the bucket is empty;
  // otherwise refills by elapsed time, takes 1 and returns true.
  take(): boolean {
    if (this.now() < this.pausedUntil) return false
    this.refill()
    if (this.tokens < 1) return false
    this.tokens -= 1
    return true
  }

  // ms until take() could succeed: the rest of a pause, 0 if a token is available, otherwise
  // the time to refill the missing fraction of one token at the current rate.
  waitMs(): number {
    const t = this.now()
    if (t < this.pausedUntil) return this.pausedUntil - t
    this.refill()
    if (this.tokens >= 1) return 0
    return Math.ceil(((1 - this.tokens) * 1000) / this.rate)
  }

  // The CRM told us to back off. Drop whatever we had saved up so we don't burst right
  // after the pause, and don't refill during it. A shorter pause never cuts a longer one.
  pauseUntil(ts: number) {
    if (ts <= this.pausedUntil) return
    this.pausedUntil = ts
    this.tokens = 0
    this.last = Math.max(this.last, ts)
  }

  // Multiplicative decrease, on a quota error: halve the rate, never below 5% of the max.
  slowDown() {
    this.refill()
    this.rate = Math.max(this.maxPerSecond * 0.05, this.rate / 2)
  }

  // Additive increase, on every successful call: add 2% of the max back, up to the max.
  // Without it, one quota squeeze would leave the tenant slow forever. Small steps, so we
  // up to the CRM's real limit instead of hitting into it again (10/s halved to 5/s is
  // back to 10/s after ~25 successes).
  speedUp() {
    if (this.rate >= this.maxPerSecond) return
    this.refill()
    this.rate = Math.min(this.maxPerSecond, this.rate + this.maxPerSecond * 0.02)
  }

  // Add tokens for the time since the last refill at the current rate, capped at capacity.
  // Called before any read or rate change, so tokens earned at the old rate are kept.
  private refill() {
    const t = this.now()
    const elapsed = t - this.last
    if (elapsed <= 0) return
    this.tokens = Math.min(this.capacity, this.tokens + (elapsed * this.rate) / 1000)
    this.last = t
  }
}
