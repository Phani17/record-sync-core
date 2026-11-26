# record-sync-core

The outbound half of a record-by-record CRM sync: changes from our system go out to each
customer's org without blowing through their respective API limits, without losing or
reordering anything, and without wasting calls.

Two pieces are built for real:

1. **Dispatcher** (`src/dispatch`): per-tenant rate limiting, coalescing, per-record ordering,
   retries with backoff, outage circuit breaker, dead letters, backpressure, graceful drain.
2. **CRM adapters + rules** (`src/crm`, `src/rules`): canonical contact ↔ External CRM contact
   mapping, JSON Schema validation on the way in, after mapping and on the CRM's response,
   idempotent create/update/delete, and per-tenant rules that decide which CRUD operation (if
   any) a change becomes.

Around them, only what's needed to run it: a thin HTTP API standing in for the change stream
(`src/changes`), in-memory sync state (`src/sync-state`), and a fake Salesforce API that misbehaves
the way the real one does (`src/crm/fake`).

Deliberately **not** built: per-tenant OAuth, durable storage and change capture (Postgres
outbox), inbound sync and conflict resolution.

Two CRMs are built, Salesforce and HubSpot (both MOCKED in `src/crm/fake`), to show the
multi-CRM path: each (tenant, CRM) pair is its own lane, so a HubSpot 429 or outage never slows
the same tenant's Salesforce sync. A third CRM is a mapper + schema + client in `src/crm/<name>/`
and an entry in `CrmName`; the compiler then points at every place that needs it.

[DESIGN.md](DESIGN.md) covers:
- high-level design: section 1;
- assumptions: section 2;
- what's mocked: section 3.

## Running it

Node 18+.

```bash
npm install
npm test               # 94 tests, a few seconds
npm run start:dev      # API on :3000
npm run simulate       # behaviour + correctness under load, ~1 minute
npm run bench          # single-process throughput, a few seconds
```

## API

```bash
# one change (this is what the CDC consumer would hand us)
curl -X POST localhost:3000/changes -H 'content-type: application/json' -d '{
  "tenant": "acme", "crm": "salesforce", "recordId": "c-1", "op": "create", "version": 1,
  "contact": { "id": "c-1", "email": "ada@acme.io", "firstName": "Ada",
               "lifecycle": "customer", "updatedAt": "2026-11-19T10:00:00Z" }
}'
# -> 202 {"result":"queued"}       also: coalesced | stale | pending | skipped
# -> 400 with ajv errors            bad input never reaches the queue
# -> 429 + Retry-After              tenant has too much waiting, producer should slow down
# -> 503 + Retry-After              shutting down

curl -X POST localhost:3000/changes/batch -d '[...]'   # up to 500, results per item
curl localhost:3000/stats                               # counters, latency, busiest tenants
curl localhost:3000/dead-letters?limit=20
curl localhost:3000/health                              # 503 while draining on shutdown
```

On SIGTERM the service goes unready, refuses new changes with 503, and gives queued and
in-flight calls up to `SHUTDOWN_GRACE_MS` to finish.

## Config

Defaults are in `src/config.ts`. Env overrides:

| var | default | |
|---|---|---|
| `SF_PER_SECOND` | 10 | our assumed Salesforce rate per tenant |
| `HS_PER_SECOND` | 9 | our assumed HubSpot rate per tenant |
| `TENANT_CONCURRENCY` | 4 | calls in flight per tenant + CRM |
| `GLOBAL_CONCURRENCY` | 500 | calls in flight for the process; at ~200ms per Salesforce call that is ~2.5k calls/s |
| `MAX_QUEUED_PER_TENANT` | 50000 | distinct records waiting before we answer 429 |
| `CALL_TIMEOUT_MS` | 10000 | |
| `SHUTDOWN_GRACE_MS` | 25000 | how long to keep draining after SIGTERM |
| `LANE_IDLE_MS` | 600000 | idle lanes are dropped after this (never while paused) |
| `FAKE_FAILURE_RATE` | 0 | random 503s from the fake Salesforce API when running the API |

Rules (which changes become creates, updates, deletes or nothing) are per tenant, or per
tenant + CRM, in `config.rules`. See `src/rules/rule.ts`.

## Simulation

`npm run simulate -- --seconds 15 --tenants 50 --rate 6 --noisy 300`

Runs for 15 seconds with 50 tenants. A third are on Salesforce only, a third on HubSpot only and a
third on both; a record of a tenant with both is sent to each CRM through its own lane.

- `--rate 6`: each normal tenant produces 6 changes/s, a few hot records getting most of the edits.
- `--noisy 300`: one tenant (say, on Salesforce) produces 300/s, 50x a normal tenant and 30x its
  10/s Salesforce quota.
- Real quotas lower than we assume (shared with other apps): t1, t2 and t5 get 6/s on
  Salesforce (403 REQUEST_LIMIT_EXCEEDED), t4 gets 60 per 10s on HubSpot (429 + Retry-After).
- Both fake CRMs: 1% random 503s, 0.2% lost responses (the write lands, the reply doesn't).
- About 0.1% of records can't be mapped (company over 255 chars) and are dead lettered.
- Rules: t3 only syncs customers and removes the CRM copy on churn; t4 syncs everything to
  Salesforce and ignores deletes there.

Then it waits up to 30s (`--drain`) for every lane except the noisy tenant's to empty, and
checks that every record on every drained tenant + CRM matches our latest snapshot after mapping
and rules. Other flags: `--records` (records per tenant, default 2000).

What to look for:
- Quiet tenants stay around 50ms even though the noisy one is 30x over its quota. The noisy
  tenant only hurts itself.
- The noisy tenant's changes collapse into far fewer calls. Coalescing costs nothing when a
  tenant is under quota and saves the most exactly when quota is tight.
- t2's real quota is 6/s, not the 10/s. It gets 403s, backs off and still converges.
- t4 on HubSpot gets 429s with Retry-After, waits exactly that long, and its Salesforce lane
  isn't affected.
- t3 only syncs customers (a rule), so about half its changes never cost a call.
- The convergence check ends with `all match`.

## Benchmark

`npm run bench -- --changes 300000 --tenants 5000` pushes changes through the whole pipeline
(validation, rules, queue, mapping, hashing, scheduling) against an instant, unlimited CRM, to
measure our own cost per change. Expect roughly 100k+ changes/s on one core.

300M/day at a 10x peak is 35k/s, so CPU isn't the constraint. Calls in flight and the
customers' CRM quotas are main points to consider.

## Layout

```
src/
  changes/      POST /changes, input schema, Change type
  dispatch/     dispatcher (+ helpers), tenant queue, token bucket, backoff, dead letters, stats
  crm/          CrmClient, contact model, errors, validation, http helpers
  crm/salesforce   mapper + schema + client
  crm/fake/     MOCK Salesforce API
  rules/        per-tenant sync rules
  sync-state/   links (our id ↔ crm id), last pushed hash, last version
test/           unit tests per piece + HTTP tests
scripts/        simulate.ts (behaviour + convergence), bench.ts (throughput)
```

## Mocks

The Salesforce API is a fake (`src/crm/fake`, marked `MOCK`). It reproduces the behaviour that
matters to the design:
- quota errors (403 `REQUEST_LIMIT_EXCEEDED`, not a 429);
- upsert on our id;
- latency, random 5xx, and writes whose response is lost.

`POST /changes` stands in for the CDC/Kafka consumer. Sync state, dead letters and tenant
settings are in memory. DESIGN.md section 3 lists exactly what is and isn't modelled.
