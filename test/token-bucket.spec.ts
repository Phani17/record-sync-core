import { TokenBucket } from '../src/dispatch/token-bucket'

describe('TokenBucket', () => {
  let t = 0
  const now = () => t
  beforeEach(() => (t = 0))

  it('allows a burst up to capacity, then nothing', () => {
    const b = new TokenBucket(5, 1, now)
    for (let i = 0; i < 5; i++) expect(b.take()).toBe(true)
    expect(b.take()).toBe(false)
  })

  it('refills at the configured rate and never above capacity', () => {
    const b = new TokenBucket(5, 10, now)
    for (let i = 0; i < 5; i++) b.take()

    t = 100 // 10/s -> one token per 100ms
    expect(b.take()).toBe(true)
    expect(b.take()).toBe(false)

    t = 60_000
    let n = 0
    while (b.take()) n++
    expect(n).toBe(5)
  })

  it('never lets more than capacity + rate * seconds through', () => {
    const b = new TokenBucket(10, 10, now)
    let sent = 0
    for (t = 0; t <= 10_000; t += 7) while (b.take()) sent++
    expect(sent).toBeLessThanOrEqual(10 + 10 * 10)
    expect(sent).toBeGreaterThanOrEqual(10 * 10)
  })

  it('reports how long until the next token', () => {
    const b = new TokenBucket(1, 4, now)
    b.take()
    expect(b.waitMs()).toBe(250)
    t = 100
    expect(b.waitMs()).toBe(150)
  })

  it('blocks everything while paused and does not burst afterwards', () => {
    const b = new TokenBucket(10, 10, now)
    b.pauseUntil(5_000)
    t = 4_999
    expect(b.take()).toBe(false)
    expect(b.waitMs()).toBe(1)

    t = 5_000
    expect(b.take()).toBe(false) // saved tokens were dropped
    t = 5_100
    expect(b.take()).toBe(true)
    expect(b.take()).toBe(false)
  })

  it('halves the rate on slowDown and recovers gradually', () => {
    const b = new TokenBucket(1, 10, now)
    b.slowDown()
    expect(b.perSecond).toBe(5)
    b.slowDown()
    expect(b.perSecond).toBe(2.5)

    for (let i = 0; i < 100; i++) b.speedUp()
    expect(b.perSecond).toBe(10)
  })

  it('does not slow down to zero', () => {
    const b = new TokenBucket(1, 10, now)
    for (let i = 0; i < 50; i++) b.slowDown()
    expect(b.perSecond).toBeGreaterThan(0)
  })
})
