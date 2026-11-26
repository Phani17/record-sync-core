import { CrmName } from './changes/change'
import { OnDelete, OnLeave, Rule } from './rules/rule'

export const CONFIG = Symbol('CONFIG')

export interface Limit {
  // burst size
  capacity: number
  // steady rate we allow ourselves per tenant. The CRM's real limit may be lower because
  // customers share their quota with other integrations, so quota errors are still expected.
  perSecond: number
}

export interface Config {
  limits: Record<CrmName, Limit>
  // a tenant can override its plan (e.g. Salesforce Unlimited edition gets more)
  tenantLimits: Record<string, Partial<Record<CrmName, Limit>>>
  // max concurrent CRM calls for one tenant + crm, and across the whole process
  tenantConcurrency: number
  globalConcurrency: number
  // distinct records waiting per tenant before we push back on the producer
  maxQueuedPerTenant: number
  retry: { baseMs: number; capMs: number; maxAttempts: number }
  // this many different records failing in a row = the CRM is down for this tenant, not the
  // records. Pause the lane instead of spending every record's retries.
  outageAfter: number
  callTimeoutMs: number
  // how long we keep sending after SIGTERM before giving up (k8s default grace is 30s)
  shutdownGraceMs: number
  // lanes with nothing to do for this long are dropped to keep memory tied to active tenants
  laneIdleMs: number
  // per-tenant rules; MOCK of a tenant settings table
  rules: Record<string, Rule> & { default: Rule }
}

const num = (name: string, fallback: number) => {
  const v = process.env[name]
  return v ? Number(v) : fallback
}

export const loadConfig = (): Config => {
  return {
    limits: {
      [CrmName.Salesforce]: { capacity: 10, perSecond: num('SF_PER_SECOND', 10) },
      [CrmName.Hubspot]: { capacity: 20, perSecond: num('HS_PER_SECOND', 10) },
    },
    tenantLimits: {},
    tenantConcurrency: num('TENANT_CONCURRENCY', 4),
    globalConcurrency: num('GLOBAL_CONCURRENCY', 500),
    maxQueuedPerTenant: num('MAX_QUEUED_PER_TENANT', 50_000),
    retry: { baseMs: 200, capMs: 30_000, maxAttempts: 6 },
    outageAfter: 5,
    callTimeoutMs: num('CALL_TIMEOUT_MS', 10_000),
    shutdownGraceMs: num('SHUTDOWN_GRACE_MS', 25_000),
    laneIdleMs: num('LANE_IDLE_MS', 10 * 60_000),
    rules: {
      // Used by every tenant without its own rule (see ruleFor):
      //   when     - sync contacts that have an email (Salesforce needs one to be useful)
      //   onDelete - deleted on our side → delete the Salesforce copy too
      //   onLeave  - email removed later → keep the last synced copy, stop updating it
      // Override per tenant ('acme') or per tenant + CRM ('acme:salesforce').
      default: {
        when: [{ field: 'email', exists: true }],
        onDelete: OnDelete.Delete,
        onLeave: OnLeave.Keep,
      },
    },
  }
}
