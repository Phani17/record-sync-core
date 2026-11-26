// What the dispatcher needs to know about a failed call. Each provider client turns its own
// flavour of HTTP errors into one of these.

// Over quota. Nothing wrong with the record; wait and send it again.
export class RateLimited extends Error {
  constructor(
    readonly retryAfterMs: number,
    message = 'rate limited',
  ) {
    super(message)
  }
}

// 5xx, timeouts, connection resets. Might work next time.
export class Retryable extends Error {}

// The CRM (or our own validation) said no. Retrying the same payload won't change that.
export class Rejected extends Error {
  constructor(
    message: string,
    readonly details?: unknown,
  ) {
    super(message)
  }
}

export class NotFound extends Error {}
