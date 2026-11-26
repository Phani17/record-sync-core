import { hashOf } from '../src/sync-state/sync-state'

describe('hashOf', () => {
  it('ignores key order and undefined fields', () => {
    expect(hashOf({ a: 1, b: { c: 2, d: 3 } })).toBe(
      hashOf({ b: { d: 3, c: 2 }, a: 1, e: undefined }),
    )
  })

  it('changes when a value changes', () => {
    expect(hashOf({ a: 1 })).not.toBe(hashOf({ a: 2 }))
  })
})
