// What every provider client does around a call, so the clients only say *which* call to make
// and how that provider's errors read.

import { NotFound } from './errors'
import { withTimeout } from './http'

export type Caller = <T>(call: () => Promise<T>) => Promise<T>

// Returns a function that runs a CRM call with a timeout and turns any failure into one of
// our errors via the provider's `translate`. So a client method is one line: which call.
// Auth is out of scope here: in production this is also where the tenant's OAuth access token
// gets attached (and refreshed once on a 401).
export const caller = (timeoutMs: number, translate: (err: unknown) => Error): Caller => {
  return async (call) => {
    try {
      return await withTimeout(call(), timeoutMs)
    } catch (err) {
      throw translate(err)
    }
  }
}

// Deleting something that's already gone is what we wanted anyway: resolves on success or
// NotFound, rethrows anything else.
export const ignoreNotFound = async (p: Promise<unknown>): Promise<void> => {
  try {
    await p
  } catch (err) {
    if (!(err instanceof NotFound)) throw err
  }
}
