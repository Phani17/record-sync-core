import { HttpError } from './fake/fake-crm'
import { NotFound, RateLimited, Rejected, Retryable } from './errors'

// Returns p's result, or rejects with Retryable if it takes longer than `ms`. The underlying
// call isn't cancelled; it may still land, which is why writes are upserts on our id.
export const withTimeout = async <T>(p: Promise<T>, ms: number): Promise<T> => {
  let timer: NodeJS.Timeout | undefined
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Retryable(`timed out after ${ms}ms`)), ms)
  })
  try {
    return await Promise.race([p, timeout])
  } finally {
    clearTimeout(timer)
  }
}

// Default mapping from HTTP status to what the dispatcher should do. Providers handle their
// own quirks before falling back to this. Returns one of our errors:
//   429 → RateLimited for Retry-After seconds (10s if missing), 404 → NotFound,
//   408 / 5xx → Retryable, other 4xx → Rejected (with the CRM's body).
//   Not an HTTP error: our own errors pass through; a TypeError or a non-Error (network
//   failure, bad JSON) becomes Retryable.
export const classify = (err: unknown): Error => {
  if (!(err instanceof HttpError)) {
    return err instanceof Error && !(err instanceof TypeError) ? err : new Retryable(String(err))
  }
  const s = err.status
  if (s === 429) {
    const secs = Number(err.headers['retry-after'])
    return new RateLimited(Number.isFinite(secs) && secs > 0 ? secs * 1000 : 10_000, 'HTTP 429')
  }
  if (s === 404) return new NotFound('not found')
  if (s === 408 || s >= 500) return new Retryable(`HTTP ${s}`)
  return new Rejected(`HTTP ${s}`, err.body)
}

// The brief asks for output validation both ways. The only thing we read back from a write is
// the record id; if it's missing we can't link the record. The upsert is idempotent, so
// treating it as retryable is safe even if the write actually landed.
export const requireId = (res: { id?: unknown } | undefined): string => {
  if (!res || typeof res.id !== 'string' || !res.id)
    throw new Retryable('CRM response had no record id')
  return res.id
}
