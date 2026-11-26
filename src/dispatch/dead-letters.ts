import { Injectable } from '@nestjs/common'
import { CrmName, OpType } from '../changes/change'

export interface DeadLetter {
  at: string
  tenant: string
  crm: CrmName
  recordId: string
  op: OpType
  version: number
  attempts: number
  reason: string
  details?: unknown
}

// TODO: in-memory and capped. Real version is a table/topic with a replay endpoint, and an
// alert when a tenant's dead letter rate jumps (usually a mapping bug or a new required field).
@Injectable()
export class DeadLetters {
  private items: DeadLetter[] = []

  constructor(private max = 10_000) {}

  add(d: DeadLetter) {
    this.items.push(d)
    if (this.items.length > this.max) this.items.shift()
  }

  list(limit = 100) {
    return this.items.slice(-limit).reverse()
  }

  get count() {
    return this.items.length
  }
}
