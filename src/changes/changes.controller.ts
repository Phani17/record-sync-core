import { Body, Controller, HttpCode, HttpException, HttpStatus, Post, Res } from '@nestjs/common'
import { Response } from 'express'
import { Dispatcher } from '../dispatch/dispatcher'
import { ChangeResult } from '../dispatch/dispatcher-helpers'
import { Change, changeSchema } from './change'
import { SchemaPipe } from './schema.pipe'

type Incoming = Omit<Change, 'receivedAt'>

const batchSchema = { type: 'array', minItems: 1, maxItems: 500, items: changeSchema }

// The results the producer must act on: the change was NOT accepted and has to be sent again.
// Every other result is a 202. 
interface Rejection {
  status: HttpStatus
  // seconds the producer should wait before resending
  retryAfterSec: number
  message: (change: Incoming) => string
}

// Lookup table, so adding a result is one entry here, not another `if` in the handler.
const REJECTIONS: Partial<Record<ChangeResult, Rejection>> = {
  // SIGTERM received: this instance is draining. Another instance will take it.
  [ChangeResult.Draining]: {
    status: HttpStatus.SERVICE_UNAVAILABLE,
    retryAfterSec: 5,
    message: () => 'shutting down, send it elsewhere',
  },
  // The tenant already has MAX_QUEUED_PER_TENANT distinct records waiting. The producer should
  // slow down for this tenant, not drop the change.
  [ChangeResult.Full]: {
    status: HttpStatus.TOO_MANY_REQUESTS,
    retryAfterSec: 1,
    message: (c) => `too many changes waiting for tenant ${c.tenant}, slow down`,
  },
}

// Stands in for the CDC / outbox consumer. In production this would be a Kafka consumer;
// HTTP makes it easy to implement/check upon.
@Controller('changes')
export class ChangesController {
  constructor(private dispatcher: Dispatcher) {}

  // POST /changes: validate (SchemaPipe → 400), hand to Dispatcher.push, map the result.
  // Returns 202 { result } for queued | coalesced | pending | stale | skipped.
  // Throws 503 (draining) or 429 (full) with Retry-After, from REJECTIONS.
  // A 202 means "accepted"; the CRM call happens later, asynchronously.
  @Post()
  @HttpCode(HttpStatus.ACCEPTED)
  push(
    @Body(new SchemaPipe<Incoming>(changeSchema, 'change')) body: Incoming,
    @Res({ passthrough: true }) res: Response,
  ) {
    const result = this.dispatcher.push({ ...body, receivedAt: Date.now() })
    const rejection = REJECTIONS[result]
    if (rejection) {
      res.setHeader('Retry-After', String(rejection.retryAfterSec))
      throw new HttpException({ result, message: rejection.message(body) }, rejection.status)
    }
    return { result }
  }

  // POST /changes/batch: up to 500 changes. Always 202 with one result per item, in order;
  // a full tenant doesn't fail the rest of the batch, so the producer resends only the
  // items that came back 'full' or 'draining'.
  @Post('batch')
  @HttpCode(HttpStatus.ACCEPTED)
  pushMany(@Body(new SchemaPipe<Incoming[]>(batchSchema, 'batch')) body: Incoming[]) {
    const now = Date.now()
    return { results: body.map((c) => this.dispatcher.push({ ...c, receivedAt: now })) }
  }
}
