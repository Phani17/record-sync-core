# Design: outbound record sync

Contents

1. [High-level design](#1-high-level-design)
2. [Assumptions](#2-assumptions)
3. [What's mocked](#3-whats-mocked)

---

## 1. High-level design

```
  system A (ours)                                                  system B (per tenant)
 ┌─────────┐ CDC / outbox ┌────────────────────────┐            ┌─────────────────────┐
 │ App DB  │─────────────►│ Kafka                  │            │ Salesforce          │
 └─────────┘              │ key = tenant:record    │            └──────────▲──────────┘
                          │ partitions owned by    │                       │
                          │ sync workers           │                       │
                          └───────────┬────────────┘                       │
                                      ▼                                    │
          ┌────────────────────── sync worker (this repo) ─────────────────┼─────┐
          │ validate input ─► rules ─► lane per (tenant, crm)              │     │
          │                            ├─ queue: coalesce, order, backoff  │     │
          │                            ├─ token bucket (adaptive)          │     │
          │                            └─ outage breaker                   │     │
          │                    plan: map ─► validate ─► hash (skip no-ops) │     │
          │                    send: upsert / update / delete ─────────────┘     │
          │                    result: link ids, hash, version / retry / dead letter
          └──────────────┬──────────────────────────────────────────────────────┘
                         ▼
          sync state (our id ↔ crm id, last hash, last version)   dead letters   metrics

          inbound (CRM to A): not built
```

**Built:** everything inside the worker box, with sync state and dead letters in memory.

**Stand-ins:**
- `POST /changes` and `POST /changes/batch` take the place of the CDC / Kafka consumer;
- fake Salesforce and HubSpot APIs replace the real ones (section 3).

Code map:

```
src/changes/     input: Change type + schema, POST /changes, POST /changes/batch
src/dispatch/    dispatcher (+ helpers), tenant queue, token bucket, backoff, dead letters, stats
src/crm/         CrmClient, canonical Contact, errors, validation, http helpers
src/crm/salesforce   mapper + schema + client
src/crm/hubspot      mapper + schema + client
src/crm/fake/    MOCK Salesforce and HubSpot APIs
src/rules/       CRUD rules
src/sync-state/  links, hashes, versions (in memory)
scripts/         simulate.ts (behaviour + correctness), bench.ts (throughput)
```

## 2. Assumptions

Each one says what changes if it's wrong.

1. **Multi-tenant, with rate limits per tenant per CRM.** That's how Salesforce (per org) and
   HubSpot (per account) work. *If wrong* (one global limit), lanes collapse into one, which is
   simpler.
2. **Changes arrive at least once and can be out of order**, each with a per-record, monotonically
   increasing version (a row version or WAL position from CDC). *If there's no version*, we'd fall
   back to `updatedAt`, which is weaker because of clock skew.
3. **Only per-record ordering matters.** Two different records can sync in any order. *If
   cross-record ordering mattered* (an account before its contacts), we'd need dependency handling,
   e.g. retrying a contact on "parent not found".
4. **Changes carry a full snapshot**, not a diff. This is what makes coalescing possible. *If we
   only got diffs*, we'd read the current row from our DB at send time, which is possible because
   we own system A.
5. **For the fields we send, our side is the source of truth.** Edits made on the CRM side belong to
   the inbound path, which isn't built.
6. **Record by record** means no bulk APIs on the real-time path. (Bulk is still the right tool for
   a tenant's initial backfill.)
7. **Typical CRM quotas:** Salesforce Enterprise is around 100k calls per 24h plus ~1k per user
   licence; HubSpot is 100-190 calls per 10s. So a typical tenant gets ~100k-1M calls/day.
8. **CRM latency is about 100-300ms per call.** It decides how many calls need to be in flight at once.

## 3. What's mocked

| Real thing | Mock | Where | Faithful to | Not modelled |
|---|---|---|---|---|
| Salesforce REST API | `fakeSalesforce()` | `src/crm/fake/fake-crm.ts` | 403 `REQUEST_LIMIT_EXCEEDED`; upsert on an external id; `003…` ids; 404 on missing; per-org limits | auth; rolling 24h quota (squeezed to a 1s window so the simulation runs in seconds); field-level error bodies; `Sforce-Limit-Info` |
| HubSpot REST API | `fakeHubspot()` | same | 429 + `Retry-After` on a rolling 10s window; upsert on a unique property; numeric ids | auth; the search API's separate limit; webhooks |
| The network | latency, 503s, timeouts, **lost responses** (write lands, then a 504) | same | the failure modes that break idempotency | partial batch failures |
| CDC + Kafka | `POST /changes`, `POST /changes/batch`, the simulation's producer | `src/changes`, `scripts/simulate.ts` | at-least-once, out-of-order, versions | partitions, offset commits, rebalances |
| sync_state table | `SyncState` in memory | `src/sync-state` | the lookups the dispatcher needs | durability across restarts |
| Dead letter store | `DeadLetters`, capped in memory | `src/dispatch/dead-letters.ts` | what gets recorded | replay |
| Tenant settings (rules, limits) | `config.rules`, `config.tenantLimits` | `src/config.ts` | per tenant and per tenant + CRM | editing them at runtime |
| CRM auth (OAuth per tenant) | none: the fakes accept every call | `src/crm/client-helpers.ts` marks where it goes | - | everything |

The fakes are plain classes injected through `CrmModule`. That's the only place real HTTP
clients would be wired in.
