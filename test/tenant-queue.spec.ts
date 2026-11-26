import { OpType } from '../src/changes/change'
import { TenantQueue, merge, PushResult } from '../src/dispatch/tenant-queue'
import { change } from './helpers'

describe('TenantQueue', () => {
  it('hands records out oldest first', () => {
    const q = new TenantQueue(100)
    q.push(change('a', 1))
    q.push(change('b', 1))
    q.push(change('c', 1))
    expect([q.take(0), q.take(0), q.take(0)].map((i) => i?.change.recordId)).toEqual([
      'a',
      'b',
      'c',
    ])
    expect(q.take(0)).toBeUndefined()
  })

  it('coalesces updates to a waiting record and keeps its place in line', () => {
    const q = new TenantQueue(100)
    q.push(change('a', 1, OpType.Update, { contact: { firstName: 'v1' } }))
    q.push(change('b', 1))
    expect(q.push(change('a', 2, OpType.Update, { contact: { firstName: 'v2' } }))).toBe(
      PushResult.Coalesced,
    )
    expect(q.push(change('a', 3, OpType.Update, { contact: { firstName: 'v3' } }))).toBe(
      PushResult.Coalesced,
    )

    const first = q.take(0)!
    expect(first.change.recordId).toBe('a')
    expect(first.change.contact?.firstName).toBe('v3')
    expect(first.change.version).toBe(3)
    expect(q.size).toBe(2)
  })

  it('remembers when the first of the coalesced changes arrived', () => {
    const q = new TenantQueue(100)
    q.push(change('a', 1, OpType.Update, { at: 100 }))
    q.push(change('a', 2, OpType.Update, { at: 900 }))
    expect(q.take(1000)!.firstSeenAt).toBe(100)
  })

  it('drops replays and out of order versions', () => {
    const q = new TenantQueue(100)
    q.push(change('a', 5))
    expect(q.push(change('a', 5))).toBe(PushResult.Stale)
    expect(q.push(change('a', 3))).toBe(PushResult.Stale)
    expect(q.take(0)!.change.version).toBe(5)
  })

  it('never gives out a record that is already in flight', () => {
    const q = new TenantQueue(100)
    q.push(change('a', 1))
    const sending = q.take(0)!
    expect(q.push(change('a', 2))).toBe(PushResult.Queued)
    expect(q.take(0)).toBeUndefined()

    q.done(sending.change.recordId)
    expect(q.take(0)!.change.version).toBe(2)
  })

  it('drops a stale change for an in flight record', () => {
    const q = new TenantQueue(100)
    q.push(change('a', 4))
    q.take(0)
    expect(q.push(change('a', 3))).toBe(PushResult.Stale)
  })

  it('holds a failed record back until its retry time, then serves it first', () => {
    const q = new TenantQueue(100)
    q.push(change('a', 1))
    q.push(change('b', 1))
    const a = q.take(0)!
    q.retry(a, 500, 'boom')

    expect(q.take(100)!.change.recordId).toBe('b')
    q.push(change('c', 1))
    expect(q.nextDueIn(100)).toBe(400)
    expect(q.take(499)!.change.recordId).toBe('c')
    q.push(change('d', 1))
    expect(q.take(500)!.change.recordId).toBe('a')
  })

  it('folds a change that arrived mid-flight into the retry, with fresh attempts', () => {
    const q = new TenantQueue(100)
    q.push(change('a', 1, OpType.Update, { contact: { firstName: 'old' } }))
    const a = q.take(0)!
    q.push(change('a', 2, OpType.Update, { contact: { firstName: 'new' } }))
    a.attempt = 3 // failed 3 times on v1
    q.retry(a, 10, 'timeout')

    const again = q.take(10)!
    expect(again.change.contact?.firstName).toBe('new')
    expect(again.attempt).toBe(0)
    expect(q.take(10)).toBeUndefined()
  })

  it('keeps the attempt count when a retry has no newer change to fold in', () => {
    const q = new TenantQueue(100)
    q.push(change('a', 1))
    const a = q.take(0)!
    a.attempt = 3
    q.retry(a, 10, 'timeout')
    expect(q.take(10)!.attempt).toBe(3)
  })

  it('coalesces into a record that is backing off: new data, fresh attempts, same wait', () => {
    const q = new TenantQueue(100)
    q.push(change('a', 1))
    const a = q.take(0)!
    a.attempt = 5
    q.retry(a, 1000, '503')

    expect(q.push(change('a', 2))).toBe(PushResult.Coalesced)
    // still backing off: the newer change doesn't let it jump the wait
    expect(q.take(999)).toBeUndefined()
    const again = q.take(1000)!
    expect(again.change.version).toBe(2)
    expect(again.attempt).toBe(0)
    expect(again.lastError).toBe('503')
  })

  it('puts rate limited records back at the front', () => {
    const q = new TenantQueue(100)
    q.push(change('a', 1))
    q.push(change('b', 1))
    q.putBack(q.take(0)!)
    expect(q.take(0)!.change.recordId).toBe('a')
  })

  it('pushes back on new records when full but still accepts updates', () => {
    const q = new TenantQueue(2)
    q.push(change('a', 1))
    q.push(change('b', 1))
    expect(q.push(change('c', 1))).toBe(PushResult.Full)
    expect(q.push(change('a', 2))).toBe(PushResult.Coalesced)
  })
})

describe('merge', () => {
  it('keeps a create as a create', () => {
    const m = merge(change('a', 1, OpType.Create), change('a', 2, OpType.Update))
    expect(m.op).toBe(OpType.Create)
    expect(m.version).toBe(2)
  })

  it('lets a delete win', () => {
    expect(merge(change('a', 1, OpType.Update), change('a', 2, OpType.Delete)).op).toBe(
      OpType.Delete,
    )
    expect(merge(change('a', 1, OpType.Create), change('a', 2, OpType.Delete)).op).toBe(
      OpType.Delete,
    )
  })

  it('treats a recreate after delete as the newer op', () => {
    expect(merge(change('a', 1, OpType.Delete), change('a', 2, OpType.Create)).op).toBe(
      OpType.Create,
    )
  })
})
