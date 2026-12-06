# Reliable Webhook Processor

A TypeScript-based webhook processing service built for the **Surpluss Full Stack Software Engineer assessment**. It accepts webhook deliveries, persists them before acknowledging the sender, and processes them asynchronously through multiple background workers.

The system is designed to remain consistent when senders retry deliveries, processing fails, workers run concurrently, or a worker container crashes mid-event.

> **Project status:** Use this README as the implementation contract while building. Update the status, commands, configuration names and known limitations to match the code that is actually committed. Do not claim a guarantee or a passing test until it has been verified.

## Contents

- [Goals](#goals)
- [Assessment requirements](#assessment-requirements)
- [Technology stack](#technology-stack)
- [Architecture](#architecture)
- [Event lifecycle](#event-lifecycle)
- [Correctness guarantees](#correctness-guarantees)
- [Data model](#data-model)
- [API](#api)
- [Failure simulation](#failure-simulation)
- [Getting started](#getting-started)
- [Demonstration scenarios](#demonstration-scenarios)
- [Testing](#testing)
- [Operations dashboard](#operations-dashboard)
- [Development workflow](#development-workflow)
- [Trade-offs and known limitations](#trade-offs-and-known-limitations)
- [Out of scope](#out-of-scope)
- [Implementation checklist](#implementation-checklist)

## Goals

1. Accept valid webhook events and return `202 Accepted` only after the event has been durably committed to PostgreSQL.
2. Deduplicate deliveries by `eventId`, preserving the first accepted payload.
3. Process events outside the HTTP request lifecycle using at least two independent worker containers.
4. Ensure each successful event produces one row in `processed_orders`.
5. Retry failures using configurable limits and backoff.
6. Recover events left in progress when a worker crashes.
7. Provide a small operations page to inspect event state and processing history.

## Assessment requirements

| Priority | Requirements |
|---|---|
| P0 — Core | Webhook ingestion, durable persistence, first-write-wins deduplication, business-action idempotency, two worker containers, retries, crash recovery, simulation modes, Docker Compose startup and meaningful tests. |
| P1 — Stretch | Attempt history, manual retry with a fresh retry budget, and a Next.js operations page. |
| P2 — Stretch | Submit 500 events in a burst and demonstrate that all eventually reach a terminal state. |

Correctness takes priority over feature count or visual polish.

## Technology stack

The assessment fixes these technologies:

| Layer | Technology | Responsibility |
|---|---|---|
| Language | TypeScript | Backend, worker, frontend and tests |
| Backend API | NestJS | Webhook ingestion and event query/retry endpoints |
| Frontend | Next.js | Operations dashboard |
| Database | PostgreSQL | Durable event store, work coordination, attempt history and business records |
| Local orchestration | Docker Compose | Start the database, API, frontend and at least two workers |

Supporting libraries are implementation choices. A reasonable baseline is Prisma for schema management and normal database access, parameterized SQL for concurrency-sensitive queue claims, DTO validation or Zod for input validation, structured logging, and Jest/Supertest with real PostgreSQL integration tests. Document the exact libraries and versions selected by the repository.

## Architecture

This project uses **PostgreSQL as both the durable event store and the work queue**. A separate queue service such as Redis is not required for the assessment.

```text
Webhook sender
     |
     | POST /webhooks
     v
NestJS API
     |
     | Validate event
     | INSERT ... ON CONFLICT DO NOTHING
     v
PostgreSQL
  - webhook_events
  - processing_attempts
  - processed_orders
     ^                         ^
     | claim / renew / finish  | claim / renew / finish
     |                         |
 Worker A                  Worker B
 (container 1)              (container 2)
     \                         /
      \---- process events ---/
                 |
                 v
       Business processing
                 |
                 v
       PostgreSQL transaction
       - check current claim token
       - insert processed_orders once
       - mark event succeeded
       - finalize attempt

Next.js Operations Dashboard ---> NestJS query/retry endpoints
```

### Ingestion flow

1. The API validates the required event envelope (`eventId`, `type` and `data`).
2. It inserts the event into `webhook_events`, using the unique `event_id` constraint to handle duplicates.
3. The insert uses first-write-wins behavior: a later delivery with the same `eventId` must not overwrite the original payload.
4. The API returns `202 Accepted` after the database commit. A duplicate valid delivery also receives `202`.
5. If the database commit cannot be confirmed, the API must not return `202`.

### Worker coordination

At least two worker containers run the same worker process with distinct worker identifiers. Workers poll PostgreSQL for eligible work and claim one event in a short transaction using `SELECT ... FOR UPDATE SKIP LOCKED`.

An event is eligible when it is:

- `pending`;
- `retry_wait` and its `next_attempt_at` is due; or
- `processing` but its lease has expired.

The claim transaction assigns a worker ID, a new claim/fencing token, and a lease expiry. It also increments the attempt counters and creates an attempt-history row. The transaction commits before the worker performs the potentially slow processing step.

Workers periodically renew their leases while they are actively processing an event. A worker that has lost its lease must not be allowed to finalize the event using a stale claim token.

### Successful processing

The business action and event completion must be coordinated in a PostgreSQL transaction:

1. Verify that the worker still owns the event using its current claim token.
2. Insert the business row into `processed_orders` with `ON CONFLICT (event_id) DO NOTHING`.
3. Mark the event `succeeded` and set `processed_at`.
4. Clear the lease fields.
5. Finalize the corresponding attempt-history row.
6. Commit the transaction.

When a worker is recovering an event, it must check whether the `processed_orders` row already exists before attempting the business insert again. This handles the case where the database transaction committed but the worker died before it observed or logged the result.

## Event lifecycle

| State | Meaning | Next state(s) |
|---|---|---|
| `pending` | Persisted and waiting for a worker | `processing` |
| `processing` | Claimed by a worker under a lease | `succeeded`, `retry_wait`, `permanently_failed`; reclaimable after lease expiry |
| `retry_wait` | A failed attempt is waiting for its retry time | `processing` when due |
| `succeeded` | Business action is durably recorded | Terminal for automatic processing |
| `permanently_failed` | Retry budget for the current retry generation is exhausted | `pending` through manual retry |

```text
pending ----claim----> processing ----success----> succeeded
                           |
                           +----failure, budget left----> retry_wait
                           |                                  |
                           |                                  +----due----> processing
                           |
                           +----failure, budget exhausted----> permanently_failed
                           |                                         |
                           +----lease expires / worker lost          +----manual retry----> pending
                                      |
                                      +----reclaim----> processing
```

All timestamps should be stored in UTC.

## Correctness guarantees

- A webhook is acknowledged only after its event row is committed.
- `webhook_events.event_id` is unique and duplicate delivery preserves the first payload.
- `processed_orders.event_id` is unique, so an event creates at most one business row.
- PostgreSQL row locks and `SKIP LOCKED` allow one active claim per event; lease tokens fence stale workers.
- Retries are bounded per retry generation, while lifetime attempt numbers remain monotonic.
- Expired leases are reclaimable; the unfinished attempt is recorded as `LEASE_EXPIRED`.

## Data model

The Prisma schema and migrations are authoritative. The worker and dashboard use the existing `webhook_events`, `processing_attempts`, and `processed_orders` tables.

### `webhook_events`

Stores the original JSON payload and current event state, including receipt/update timestamps, lifetime and current-cycle attempt counts, retry generation, maximum attempts, next retry time, lease owner/token/expiry, last error, and processed timestamp.

### `processing_attempts`

Stores one row for each worker claim, with a unique `(event_id, attempt_number)`, retry generation, worker ID, claim token, start/finish timestamps, result, and sanitized error message.

### `processed_orders`

Stores the business action with a unique `event_id`, order ID, and processed timestamp.

## API

### `POST /webhooks`

Accepts a validated event envelope containing `eventId`, `type`, and `data`.

```json
{
  "eventId": "evt_123",
  "type": "order.created",
  "data": { "orderId": "ORD-1001", "simulate": "fail_then_succeed:2" }
}
```

A new event returns **`202 Accepted`** with `{"accepted":true,"eventId":"evt_123","duplicate":false}`. A duplicate valid delivery also returns 202, with `duplicate:true`; it never overwrites the first payload. Invalid input returns 400. Persistence failure returns a server error and must not be acknowledged as accepted.

### `GET /events/summary`

Returns global, database-backed lifecycle counts so dashboard summary cards are never derived from just the current page:

```json
{
  "totalEvents": 1428,
  "counts": {
    "PENDING": 14,
    "PROCESSING": 8,
    "RETRY_WAIT": 19,
    "SUCCEEDED": 1382,
    "PERMANENTLY_FAILED": 5
  }
}
```

### `GET /events`

Lists matching event summaries using database filtering and pagination. Results sort by `receivedAt` descending unless `sortDirection=ASC` is supplied. `page` is 1-based (maximum `100000`) and `pageSize` is 1-based (maximum `100`).

Supported query parameters:

| Parameter | Meaning |
|---|---|
| `page` | 1-based page number; default `1`, maximum `100000` |
| `pageSize` | Results per page; default `25`, maximum `100` |
| `status` | Exact lifecycle status: `PENDING`, `PROCESSING`, `RETRY_WAIT`, `SUCCEEDED`, or `PERMANENTLY_FAILED` |
| `eventId` | Case-insensitive substring filter on event ID |
| `orderId` | Case-insensitive substring filter on `payload.data.orderId` |
| `search` | Case-insensitive search across event ID and order ID |
| `sortDirection` | `ASC` or `DESC`; default `DESC` |

Example: `GET /events?status=RETRY_WAIT&search=ORD-1001&page=1&pageSize=25`.

**`200 OK`**

```json
{
  "items": [
    {
      "eventId": "evt_123",
      "type": "order.created",
      "status": "RETRY_WAIT",
      "receivedAt": "2026-12-06T12:00:00.000Z",
      "processedAt": null,
      "totalAttempts": 2,
      "attemptsInCurrentCycle": 2,
      "maxAttempts": 5,
      "lastError": "Simulated failure",
      "nextAttemptAt": "2026-12-06T12:00:05.000Z"
    }
  ],
  "page": 1,
  "pageSize": 25,
  "total": 1
}
```

Invalid query parameters or pagination bounds return **`400 Bad Request`**.

### `GET /events/:eventId`

Returns the original stored payload, current event/retry state, lease owner and expiry while processing, ordered processing-attempt history, and processed-order information when present. Lease tokens are never returned.

**`200 OK`** includes `eventId`, `type`, `payload`, `status`, `receivedAt`, `processedAt`, `totalAttempts`, `attemptsInCurrentCycle`, `retryGeneration`, `maxAttempts`, `lastError`, `nextAttemptAt`, `leaseOwner`, `leaseExpiresAt`, `attempts`, and `processedOrder`. Each attempt includes `attemptNumber`, `retryGeneration`, `workerId`, `startedAt`, `finishedAt`, `result`, and `errorMessage`.

Unknown event IDs return **`404 Not Found`**.

### `POST /events/:eventId/retry`

Only `PERMANENTLY_FAILED` events can be manually retried. The API performs a conditional update in one PostgreSQL transaction; concurrent requests cannot advance the retry generation more than once. A successful retry returns **`202 Accepted`** and makes the event `PENDING`. It resets `attemptsInCurrentCycle`, increments `retryGeneration`, clears prior retry/lease/error state, and preserves `totalAttempts` and all existing attempt rows. The worker creates the next attempt on claim, using the next lifetime attempt number.

```json
{
  "accepted": true,
  "eventId": "evt_123",
  "status": "PENDING",
  "retryGeneration": 2,
  "attemptsInCurrentCycle": 0,
  "totalAttempts": 4
}
```

Unknown IDs return **`404 Not Found`**. Events not currently `PERMANENTLY_FAILED` return **`409 Conflict`**.

## Failure simulation

The processor must inspect `data.simulate`. When the field is absent, the default behavior is `ok`.

| Value | Required behavior |
|---|---|
| `ok` | Process successfully and create one `processed_orders` row. |
| `fail_then_succeed:N` | Fail the first `N` attempts by monotonic attempt number, then succeed. If `N` exceeds the retry cap, the event becomes `permanently_failed` when the budget is exhausted. |
| `always_fail` | Fail every attempt and eventually become `permanently_failed`. |
| `slow:N` | Wait `N` seconds, then succeed. Renew the lease while processing. If the worker is killed, normal lease recovery applies. |

The implementation must handle values longer than the lease timeout and retry counts higher than the configured maximum.

## Getting started

### Prerequisites

- Docker Engine
- Docker Compose plugin (`docker compose`)
- Git

Node.js and a package manager are only required for running commands directly on the host; the intended assessment startup path is Docker Compose.

### 1. Clone the repository

```bash
git clone <repository-url>
cd <repository-directory>
```

### 2. Configure environment variables

```bash
cp .env.example .env
```

Review `.env` and set local values as needed. Do not commit real credentials or secrets.

The following local Compose settings are available in `.env.example`:

| Setting | Suggested local default | Purpose |
|---|---:|---|
| `COMPOSE_POSTGRES_USER` | `postgres` | Local Compose database user |
| `COMPOSE_POSTGRES_PASSWORD` | `rwp_local_dev_only` | Local-only Compose password; change for shared environments |
| `COMPOSE_POSTGRES_DB` | `reliable_webhooks` | Compose application database |
| `API_PORT` | `3001` | Published NestJS API port |
| `WEB_PORT` | `3000` | Published dashboard port |
| `DASHBOARD_POLL_INTERVAL_MS` | `5000` | Dashboard refresh cadence |
| `MAX_ATTEMPTS` | `5` | Maximum attempts per retry generation |
| `BASE_RETRY_DELAY_MS` | `1000` | Initial exponential-backoff delay |
| `MAX_RETRY_DELAY_MS` | `60000` | Backoff delay cap |
| `RETRY_JITTER_FACTOR` | `0.2` | Randomized backoff factor |
| `LEASE_DURATION_MS` | `30000` | Worker claim lease duration |
| `LEASE_HEARTBEAT_INTERVAL_MS` | `10000` | Lease renewal interval |
| `WORKER_POLL_INTERVAL_MS` | `1000` | Delay between empty queue polls |

These values are starting recommendations, not requirements imposed by the assessment. Keep the lease duration comfortably longer than the heartbeat interval.

### 3. Start the complete application

```bash
docker compose up --build
```

Compose starts PostgreSQL 17 on host port `5434`, runs migrations once, then starts the API, two workers, and dashboard. No manual database initialization is required. The API is at <http://localhost:3001>, its health endpoint is <http://localhost:3001/health>, and the dashboard is at <http://localhost:3000>.

Inside Compose, the Next.js server uses `API_INTERNAL_BASE_URL=http://api:3001`. Browser code calls same-origin `/api/*` route handlers and never sees this Docker-only hostname. Outside Compose, route handlers fall back to `http://localhost:3001`.

The migration job waits for healthy PostgreSQL and API/workers wait for successful migration completion. `docker compose ps` shows service state; inspect runtime logs with:

```bash
docker compose ps
docker compose logs -f web api worker-1 worker-2
```

Stop the stack without deleting persistent PostgreSQL data with:

```bash
docker compose stop
```

`docker compose down` also retains the named volume unless `-v` is explicitly supplied. Do not use `-v` when you need to keep application data.

## Demonstration scenarios

These commands assume the API is reachable at `http://localhost:3001`.

### 1. Basic successful event

```bash
curl -i -X POST http://localhost:3001/webhooks \
  -H "Content-Type: application/json" \
  -d '{"eventId":"evt-ok-1","type":"order.created","data":{"orderId":"ORD-1001"}}'
```

Expected: `202 Accepted`, followed by eventual `succeeded` state and exactly one matching row in `processed_orders`.

### 2. Duplicate event

Send the same request more than once, including simultaneously. The API should return `202` for every valid delivery. Only one `webhook_events` row should exist for the ID, and only one `processed_orders` row should be created.

```bash
curl -s -X POST http://localhost:3001/webhooks \
  -H "Content-Type: application/json" \
  -d '{"eventId":"evt-duplicate-1","type":"order.created","data":{"orderId":"ORD-1"}}'

curl -s -X POST http://localhost:3001/webhooks \
  -H "Content-Type: application/json" \
  -d '{"eventId":"evt-duplicate-1","type":"order.created","data":{"orderId":"ORD-DIFFERENT"}}'
```

The stored payload must retain `ORD-1`.

### 3. Temporary failure followed by success

```bash
curl -i -X POST http://localhost:3001/webhooks \
  -H "Content-Type: application/json" \
  -d '{"eventId":"evt-retry-1","type":"order.created","data":{"orderId":"ORD-2","simulate":"fail_then_succeed:2"}}'
```

Expected: the first two attempts fail, a later attempt succeeds (provided the retry budget allows it), and one business row exists.

### 4. Permanent failure

```bash
curl -i -X POST http://localhost:3001/webhooks \
  -H "Content-Type: application/json" \
  -d '{"eventId":"evt-fail-1","type":"order.created","data":{"orderId":"ORD-3","simulate":"always_fail"}}'
```

Expected: attempts stop at the configured limit, the event becomes `permanently_failed`, and no `processed_orders` row exists.

### 5. Parallel processing

Submit several events with `slow:N` using different event IDs. Inspect worker logs and confirm that different workers process different events during overlapping time windows.

```bash
curl -i -X POST http://localhost:3001/webhooks \
  -H "Content-Type: application/json" \
  -d '{"eventId":"evt-slow-1","type":"order.created","data":{"orderId":"ORD-4","simulate":"slow:30"}}'

curl -i -X POST http://localhost:3001/webhooks \
  -H "Content-Type: application/json" \
  -d '{"eventId":"evt-slow-2","type":"order.created","data":{"orderId":"ORD-5","simulate":"slow:30"}}'
```

### 6. Worker crash and recovery

The following crash-recovery scenario was demonstrated against the Compose application database. Worker leases are 30 seconds with a 10-second heartbeat; `slow:N` is measured in seconds.

Submit the event:

```bash
curl -i -X POST http://localhost:3001/webhooks \
  -H "Content-Type: application/json" \
  -d '{"eventId":"evt-compose-crash-recovery-20261206","type":"order.created","data":{"orderId":"ORD-CRASH-RECOVERY-001","simulate":"slow:30"}}'
```

Inspect the event and attempt owner before killing anything. The worker ID in `lease_owner` must match one of `compose-worker-1` (`rwp-worker-1`) or `compose-worker-2` (`rwp-worker-2`):

```sql
SELECT
  e.event_id,
  e.status,
  e.lease_owner,
  e.lease_token,
  e.lease_expires_at,
  a.attempt_number,
  a.worker_id,
  a.result
FROM webhook_events AS e
JOIN processing_attempts AS a ON a.event_id = e.event_id
WHERE e.event_id = 'evt-compose-crash-recovery-20261206'
ORDER BY a.attempt_number;
```

In the recorded run, attempt 1 was `PROCESSING` under `compose-worker-1`, with an active lease and matching event/attempt token. Only after confirming that owner, the exact container was terminated:

```bash
docker kill rwp-worker-1
```

The other worker reclaimed the event after the lease expired. Attempt 1 finished as `LEASE_EXPIRED`; attempt 2 was claimed by `compose-worker-2` with a different lease token and finished `SUCCEEDED`. The event reached `SUCCEEDED`, with two attempt records and one order row. The old token was also passed to the compiled repository completion method; it returned `false` and created no row.

Inspect the complete attempt history and business row with:

```sql
SELECT attempt_number, worker_id, claim_token, started_at, finished_at, result, error_message
FROM processing_attempts
WHERE event_id = 'evt-compose-crash-recovery-20261206'
ORDER BY attempt_number;

SELECT event_id, status, total_attempts, attempts_in_current_cycle, lease_owner, lease_token, processed_at
FROM webhook_events
WHERE event_id = 'evt-compose-crash-recovery-20261206';

SELECT event_id, order_id, processed_at
FROM processed_orders
WHERE event_id = 'evt-compose-crash-recovery-20261206';
```

Observed result on 2026-12-06: attempt 1 (`compose-worker-1`) was `LEASE_EXPIRED`; attempt 2 (`compose-worker-2`) was `SUCCEEDED`; final event status was `SUCCEEDED`; processed-order count was exactly 1. `rwp-worker-1` was started again after recovery so both workers returned to service. The isolated test database container on port 5433 remained running and was not used for this application smoke scenario.

### 7. Burst of 500 events (stretch)

Use a script or test helper to submit 500 unique event IDs concurrently. Record:

- number of accepted responses;
- number of events in terminal states (`succeeded` or `permanently_failed`);
- elapsed time;
- count of duplicate `processed_orders.event_id` values (expected: zero rows from the query below).

Do not infer success from HTTP acceptance alone; wait for and verify terminal processing states.

## Testing

Use real PostgreSQL integration tests for concurrency-sensitive behavior. Unit tests alone or mocked repositories do not prove that row locks and unique constraints behave correctly.

At minimum, tests should cover:

- sequential and simultaneous duplicate webhook delivery;
- different payloads submitted with the same `eventId` (first payload wins);
- a temporary failure that later succeeds;
- permanent failure and retry exhaustion;
- a `fail_then_succeed:N` value greater than the retry cap;
- a `slow:N` duration longer than the lease with heartbeat renewal;
- worker crash and lease-based recovery;
- recovery after the business row has committed;
- manual retry with monotonic attempt numbering;
- independent parallel processing by two workers;
- 500-event burst (stretch).

Run the test, lint and type-check commands defined in the repository's package manifests. Record the exact commands and results here before submission; do not leave placeholder or unverified claims.

Worker unit tests run with `pnpm worker:test`. PostgreSQL worker tests run with `pnpm worker:test:integration` and require `TEST_DATABASE_URL` to point to a dedicated database whose name includes `test`; Supabase hosts and a URL equal to `DATABASE_URL` are refused. Without that URL, the integration suite reports a skip rather than substituting mocked concurrency tests.

### Useful database checks

Run these against the Compose PostgreSQL database using the actual database service and credentials configured in the repository.

```sql
-- Must return zero rows: no event has duplicate business-result rows.
SELECT event_id, COUNT(*)
FROM processed_orders
GROUP BY event_id
HAVING COUNT(*) > 1;

-- Inspect the distribution of event states.
SELECT status, COUNT(*)
FROM webhook_events
GROUP BY status
ORDER BY status;

-- Inspect a particular event's attempt history.
SELECT
  event_id,
  attempt_number,
  worker_id,
  started_at,
  finished_at,
  result,
  error_message
FROM processing_attempts
WHERE event_id = 'evt-retry-1'
ORDER BY attempt_number;
```

## Operations dashboard

The Next.js dashboard follows the Google Stitch exports: a compact light operations shell, six global summary cards, a dense event table, semantic status indicators, a right-side event detail drawer, and a manual-retry confirmation modal. It uses live API data only.

The six summary metrics (total, pending, processing, retry waiting, succeeded, permanently failed) come from database-backed `GET /events/summary`, not from the current page. Event filtering and pagination use `GET /events`; opening a row loads `GET /events/:eventId`; retry confirmation posts to `POST /events/:eventId/retry`.

Browser calls target the same-origin `/api/events` route handlers. The Next.js server forwards to `API_INTERNAL_BASE_URL`, configured as `http://api:3001` in Compose and falling back to `http://localhost:3001` for local development. No Docker service hostname or database URL is sent to browser code.

The dashboard supports event/order ID search, status filtering, server pagination, payload and attempt history inspection, processing result and processed-order details, and retry only for permanently failed events. Retry is not optimistic: success refreshes list and detail state; conflicts and upstream errors produce notifications. Polling defaults to 5000 ms, skips overlapping requests, pauses while the tab is hidden, and refreshes an open drawer. Loading skeletons, first-run empty, filtered-empty, list/detail errors, and retry failure states are distinct and never use mock data.

### UI/UX design process

Use **Google Stitch** to design the Operations page before implementing it in Next.js. Treat the Stitch output as the visual and interaction handoff, not as a reason to expand the scope. The final UI must use real API data and must preserve all required states.

## Development workflow

### Visual Studio Code

Use VS Code as the primary development environment for repository navigation, terminal commands, debugging, tests and Git review.

### GitHub Copilot Agent

Use GitHub Copilot in Agent mode as the coding agent. Work in small, reviewable tasks rather than asking it to implement the entire project in one pass.

Suggested task prompt:

```text
Read README.md, docs/PRD.md and the assessment requirements first.
Inspect the relevant source files and tests before changing anything.

Task: <one bounded implementation task>

Constraints:
- Keep TypeScript, NestJS, Next.js and PostgreSQL.
- Preserve eventId first-write-wins behavior and database-enforced uniqueness.
- Preserve atomic worker claims, lease recovery and monotonic attempt history.
- Do not weaken or bypass existing tests.
- Do not introduce unrelated dependencies or features.

Before editing, summarize the plan and expected files to change.
After editing, run relevant checks and report changed files, commands,
results, assumptions and remaining risks. Do not claim a test passed unless
it was executed.
```

Review every generated diff. Be able to explain the SQL constraints, transaction boundaries, claim protocol, retry rules and crash-recovery behavior without relying on the coding agent.

### Google Stitch

Use Stitch for the event list, summary cards, event detail panel and the loading/empty/error states. Implement the approved design as accessible Next.js components. Avoid adding login, user management, billing, notifications or unrelated dashboard sections.

### Suggested repository structure

```text
apps/
  api/                  # NestJS API and domain services
  web/                  # Next.js operations page
  worker/               # Worker bootstrap and polling loop
packages/
  shared/               # Shared TypeScript types and validation schemas
  config/                # Typed environment configuration
database/ or prisma/     # Schema and migrations
tests/
  integration/          # PostgreSQL concurrency and recovery tests
scripts/
  demo-duplicate.sh
  demo-retries.sh
  demo-crash-recovery.sh
  demo-burst.sh
docker-compose.yml
.env.example
README.md
docs/
  PRD.md
```

Adapt this structure to the actual codebase; keep API, worker, domain processing and persistence responsibilities clearly separated.

## Trade-offs and known limitations

1. **At-least-once execution, one database business row.** A lease cannot prove that a paused or partitioned worker has stopped executing. A stale worker may continue local computation after another worker reclaims the event. Claim-token fencing prevents stale database finalization, while the unique `processed_orders.event_id` constraint protects the assessed business row. This does not make arbitrary external side effects exactly-once.
2. **Lease configuration matters.** A worker pause longer than the lease can trigger a reclaim. Heartbeats reduce this risk but cannot eliminate all process pauses or network partitions. Keep lease and heartbeat settings configurable and document the chosen values.
3. **PostgreSQL polling adds query load.** Polling is simple and durable for this assessment, but frequent empty polls create database traffic. Use a modest interval with jitter; consider a notification mechanism only if the measured load justifies it.
4. **Database availability is required for durable acceptance.** If PostgreSQL is unavailable, the API cannot safely acknowledge a new event. It should return a server error rather than a false `202`.
5. **External side effects need their own idempotency.** If the business action later calls another service, use that service's idempotency key or introduce an outbox/inbox design. The local unique constraint only protects this database's row.
6. **No authentication is included.** This is deliberate for the assessment and is not a production security posture.

Record any implementation-specific limitations here, including failure modes discovered during testing.

## Out of scope

- Authentication, user management and role-based access control;
- cloud infrastructure, Terraform and deployment pipelines;
- notifications or alert delivery;
- complex event schema registry or unrelated business workflows;
- extensive visual polish beyond a clear and usable operations page.

## Implementation checklist

Use this checklist during development and update it as work is completed and verified.

- [ ] Clean-clone `docker compose up` starts PostgreSQL, API, frontend and at least two workers.
- [ ] Valid webhook is persisted before the API returns `202`.
- [ ] Duplicate deliveries return `202` and preserve the first payload.
- [ ] Concurrent duplicate deliveries create one event row.
- [ ] Successful processing creates one `processed_orders` row per event ID.
- [ ] Two workers process independent events concurrently.
- [ ] One event cannot have two simultaneous valid claims.
- [ ] Retry backoff and the configurable retry cap work as expected.
- [ ] `ok`, `fail_then_succeed:N`, `always_fail` and `slow:N` are supported.
- [ ] Lease heartbeat handles slow events longer than the lease duration.
- [ ] Killing a worker allows another worker to recover the event.
- [ ] Crash recovery after business-row commit does not create a duplicate row.
- [ ] Attempt history is complete and attempt numbers remain monotonic.
- [ ] Manual retry gives a fresh retry budget without resetting total attempt numbers.
- [ ] Operations page shows event state, attempts, errors and required UI states.
- [ ] Meaningful PostgreSQL integration tests pass.
- [ ] 500-event burst reaches terminal states (stretch).
- [ ] README commands, library choices, test results and known limitations match the committed implementation.

## Assessment focus

The assessment emphasizes correctness under concurrency, duplicate protection, retry behavior, crash recovery, persistence and data modeling, meaningful tests, and the developer's understanding of engineering trade-offs. Be ready to explain each invariant and demonstrate the failure scenarios from a clean Docker Compose startup.
