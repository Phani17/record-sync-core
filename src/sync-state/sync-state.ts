import { Injectable } from '@nestjs/common'
import { createHash } from 'crypto'
import { CrmName } from '../changes/change'

export interface Entry {
  // the record's id on the CRM side, once we know it
  crmId?: string
  // hash of the last payload the CRM accepted. Same hash again = nothing to send.
  hash?: string
  // highest version we've finished with. Anything at or below is a replay.
  version: number
  // we've sent a create at least once, even if we never saw the answer
  attempted: boolean
}

// What we know about each record on each CRM, kept in memory per lane.
//
// MOCK of a sync_state table. In production this is a cache in front of a table keyed by
// (tenant, crm, our_id): a lane's rows are loaded when the lane is created and changes are
// written back in batches. Tenants are pinned to one worker, so the cache is never stale.
@Injectable()
export class SyncState {
  private lanes = new Map<string, Map<string, Entry>>()

  // Read-only lookup. Returns the record's entry, or undefined if we've never touched it.
  // Used by push() (replay check) and generatePlan() (linked? unchanged?).
  get(tenant: string, crm: CrmName, ourId: string): Entry | undefined {
    return this.lanes.get(laneKey(tenant, crm))?.get(ourId)
  }

  // Get-or-create. Returns the entry, creating `{ version: -1, attempted: false }` if missing.
  // Used where we're about to write: callCrm (crmId, hash) and finish() (version).
  entry(tenant: string, crm: CrmName, ourId: string): Entry {
    const lane = this.lane(tenant, crm)
    let e = lane.get(ourId)
    if (!e) lane.set(ourId, (e = { version: -1, attempted: false }))
    return e
  }

  get size() {
    let n = 0
    for (const lane of this.lanes.values()) n += lane.size
    return n
  }

  // Returns this (tenant, crm)'s map of entries, creating it if missing. Grouped by lane only
  // so a lane's rows could be loaded and written together; this is not the dispatcher's Lane.
  private lane(tenant: string, crm: CrmName) {
    const k = laneKey(tenant, crm)
    let lane = this.lanes.get(k)
    if (!lane) this.lanes.set(k, (lane = new Map()))
    return lane
  }
}

const laneKey = (tenant: string, crm: string) => `${tenant}|${crm}`

// Stable hash: same payload with keys in a different order must hash to the same value.
// Returns a sha1 hex of the mapped CRM payload; generatePlan compares it to entry.hash to
// skip no-op updates.
export const hashOf = (payload: unknown): string => {
  return createHash('sha1').update(stable(payload)).digest('hex')
}

const stable = (v: unknown): string => {
  if (v === null || typeof v !== 'object') return JSON.stringify(v) ?? 'undefined'
  if (Array.isArray(v)) return `[${v.map(stable).join(',')}]`
  const obj = v as Record<string, unknown>
  return `{${Object.keys(obj)
    .filter((k) => obj[k] !== undefined)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${stable(obj[k])}`)
    .join(',')}}`
}
